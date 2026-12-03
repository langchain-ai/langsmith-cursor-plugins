import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HookNote, RunPatch, RunPost } from "@langchain/plugins-base/tracer";
import { openCloudTurns } from "../src/cloud-turn-poller.js";
import { resolveTurnSteps } from "../src/conversation-steps.js";
import { loadConfig } from "../src/config.js";
import { buildTurnRuns, toolRunId, turnRunId } from "../src/langsmith.js";
import { readLegacySessions } from "../src/legacy-sessions.js";
import { reduceBeforeSubmitPrompt, reducePostToolUse } from "../src/reducer.js";
import { createTranscriptBuilder } from "../src/tracer-builder.js";
import { setThreadTracingMode } from "../src/tracing-policy.js";
import type {
  BuilderSettings,
  BuilderState,
  CursorHookInput,
} from "../src/models/tracer-builder.js";
import type { BeforeSubmitPromptInput, PostToolUseInput } from "../src/models/types.js";
import { MINUTE, T0 } from "./utils/state.js";
import { replayHookLog } from "./utils/replay.js";

const oldCaptures = vi.hoisted(() => ({ records: [] as unknown[] }));
vi.mock("@langchain/plugins-base/storage/capture", () => ({
  createCaptureStore: () => ({ enumerateTurn: async () => oldCaptures.records }),
}));
vi.mock("../src/attachments.js", () => ({
  resolveTurnAttachments: () => [{ type: "text", text: "ATTACHED" }],
}));
vi.mock("../src/conversation-steps.js", async (original) => ({
  ...(await original<typeof import("../src/conversation-steps.js")>()),
  resolveTurnSteps: vi.fn(() => undefined),
}));

const CAPTURE = join(process.cwd(), "test/fixtures/cursor-hooks-subagents.jsonl");
const PARENT_CONV = "da874f6d-3473-4f5f-9d0f-67f3200067cd";
const SETTINGS: BuilderSettings = {
  attachmentsEnabled: false,
  systemPromptEnabled: false,
  cursorDbPath: join(process.cwd(), "test/fixtures/missing.vscdb"),
  captureHookOutputs: false,
  defaultMuted: false,
  locked: [],
  sweepIdleMinutes: 360,
  stateFilePath: join(process.cwd(), "test/fixtures/missing-state.json"),
  cwd: "/repo",
};

function fakeBuilder(settings = SETTINGS, savedState?: unknown) {
  const posts: RunPost[] = [];
  const patches: RunPatch[] = [];
  const sink = { post: (run: RunPost) => posts.push(run), patch: (p: RunPatch) => patches.push(p) };
  const builder = createTranscriptBuilder({ sessionId: "/repo", savedState, sink });
  const send = (
    input: Partial<CursorHookInput>,
    time: number,
    tracingMode?: HookNote["tracingMode"],
  ) =>
    builder.receiveNote({
      integration: "cursor",
      event: input.hook_event_name!,
      sessionId: "/repo",
      tracingMode,
      details: { input, time, origin: { project: "p" }, settings },
      writer: { destinations: [] },
    } as HookNote);
  return { builder, posts, patches, send };
}

const turnInputs = (generation_id: string, conversation_id = "c1") => ({
  conversation_id,
  generation_id,
  model: "claude-4.6-sonnet",
});
const prompt = (gen: string) =>
  ({ ...turnInputs(gen), hook_event_name: "beforeSubmitPrompt", prompt: "hi" }) as const;
const tool = (gen: string, id: string) =>
  ({
    ...turnInputs(gen),
    hook_event_name: "postToolUse",
    tool_name: "Read",
    tool_input: { path: "/repo/a.ts" },
    tool_output: "{}",
    tool_use_id: id,
  }) as const;
const stop = (gen: string) =>
  ({ ...turnInputs(gen), hook_event_name: "stop", status: "completed" }) as const;

describe("Cursor transcript builder", () => {
  it("posts each run of a captured session once with today's ids", () => {
    const { posts, send } = fakeBuilder();
    const lines = readFileSync(CAPTURE, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      const { ts, payload } = JSON.parse(line) as { ts: string; payload: CursorHookInput };
      send(
        payload,
        Date.parse(ts),
        payload.hook_event_name === "beforeSubmitPrompt" ? "full" : undefined,
      );
    }

    const today = replayHookLog(CAPTURE).finalized.flatMap((turn) =>
      buildTurnRuns({ ...turn, buffer: { ...turn.buffer, tracingMode: "full" }, project: "p" }),
    );
    const ids = posts.map((run) => run.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(today.map(({ run }) => run.id).sort());
    expect(ids.length).toBe(13);
    const subagents = posts.filter((run) => run.name === "explore Subagent");
    const nestedTools = subagents.map(
      (sub) =>
        posts.filter((run) => run.parent_run_id === sub.id && run.run_type === "tool").length,
    );
    expect(nestedTools).toEqual([1, 1]);
    const trace = turnRunId(PARENT_CONV, "9ffe2f80-a02f-438c-889f-b4311755a2f5");
    expect(subagents.map((sub) => sub.trace_id)).toEqual([trace, trace]);
  });

  it("posts a tool when it finishes and closes the root with one patch after a restart", () => {
    const first = fakeBuilder();
    first.send(prompt("g1"), T0, "full");
    first.send(tool("g1", "t1"), T0 + 1_000);
    expect(first.posts.map((run) => [run.run_type, run.end_time === undefined])).toEqual([
      ["chain", true],
      ["tool", false],
    ]);

    const saved = JSON.parse(JSON.stringify(first.builder.state()));
    const second = fakeBuilder(SETTINGS, saved);
    second.send(stop("g1"), T0 + 2_000);
    expect(second.posts.map((run) => run.run_type).sort()).toEqual(["llm", "llm"]);
    expect(second.patches).toHaveLength(1);
    expect(second.patches[0]).toMatchObject({
      id: turnRunId("c1", "g1"),
      end_time: expect.any(String),
    });
  });

  it("keeps a turn open from its prompt until its stop uploads it", () => {
    const { builder, send } = fakeBuilder();
    send(prompt("g1"), T0, "full");
    send(tool("g1", "t1"), T0 + 1_000);
    expect(builder.turnOpen()).toBe(true);
    send(stop("g1"), T0 + 2_000);
    expect(builder.turnOpen()).toBe(false);
  });

  it("puts the prompt's attachments on the root its first tool posts", () => {
    const { posts, send } = fakeBuilder({ ...SETTINGS, attachmentsEnabled: true });
    send(prompt("g1"), T0, "full");
    send(tool("g1", "t1"), T0 + 1_000);
    send(tool("g1", "t2"), T0 + 2_000);

    expect(posts.map((run) => run.run_type)).toEqual(["chain", "tool", "tool"]);
    expect(JSON.stringify(posts[0].inputs)).toContain("ATTACHED");
  });

  it("waits for stop to post tools when hook outputs are captured", () => {
    const { posts, send } = fakeBuilder({ ...SETTINGS, captureHookOutputs: true });
    send(prompt("g1"), T0, "full");
    send(tool("g1", "t1"), T0 + 1_000);
    expect(posts).toEqual([]);
    send(stop("g1"), T0 + 2_000);
    expect(posts.map((run) => run.run_type).sort()).toEqual(["chain", "llm", "llm", "tool"]);
  });

  it("uploads a turn left without a stop once another conversation passes the idle time", async () => {
    const privacy = join(mkdtempSync(join(tmpdir(), "builder privacy ")), "privacy.json");
    vi.stubEnv("LANGSMITH_CURSOR_PRIVACY_FILE", privacy);
    const { posts, patches, send } = fakeBuilder();
    send(prompt("g1"), T0, "full");
    send(tool("g1", "t1"), T0 + 1_000);
    await setThreadTracingMode(privacy, "c1", "metadata");
    send({ ...prompt("g2"), conversation_id: "c2" }, T0 + 361 * MINUTE, "full");
    vi.unstubAllEnvs();

    expect(posts.map((run) => run.run_type).sort()).toEqual(["chain", "llm", "llm", "tool"]);
    expect(posts.filter((run) => run.run_type === "llm").map((run) => run.tracingMode)).toEqual([
      "metadata",
      "metadata",
    ]);
    expect(patches).toEqual([
      expect.objectContaining({ id: turnRunId("c1", "g1"), error: "incomplete" }),
    ]);
  });

  it("closes a traced turn without uploading it when its stop arrives with tracing off", () => {
    const { posts, patches, send } = fakeBuilder();
    send(prompt("g1"), T0, "full");
    send(tool("g1", "t1"), T0 + 1_000);
    send(stop("g1"), T0 + 2_000, "off");
    send(prompt("g2"), T0 + 3_000, "full");
    send(stop("g2"), T0 + 4_000, "off");
    send({ ...prompt("g3"), conversation_id: "c2" }, T0 + 361 * MINUTE, "full");

    expect(posts.filter((run) => run.trace_id === turnRunId("c1", "g1")).length).toBe(2);
    expect(posts.filter((run) => run.trace_id === turnRunId("c1", "g2"))).toEqual([]);
    expect(patches).toEqual([
      expect.objectContaining({ id: turnRunId("c1", "g1"), end_time: expect.any(String) }),
    ]);
    expect(patches[0]).not.toHaveProperty("outputs");
  });

  it("leaves a root the idle sweep already closed when its stop arrives with tracing off", () => {
    const { patches, send } = fakeBuilder();
    send(prompt("g1"), T0, "full");
    send(tool("g1", "t1"), T0 + 1_000);
    send({ ...prompt("g2"), conversation_id: "c2" }, T0 + 361 * MINUTE, "full");
    send(stop("g1"), T0 + 362 * MINUTE, "off");

    expect(patches.map((patch) => patch.id)).toEqual([turnRunId("c1", "g1")]);
  });

  it("does not patch a closed root again when a late tool reopens its swept turn", () => {
    const { posts, patches, send } = fakeBuilder();
    send(prompt("g1"), T0, "full");
    send({ ...prompt("g2"), conversation_id: "c2" }, T0 + 361 * MINUTE, "full");
    expect(posts.map((run) => [run.run_type, run.end_time !== undefined])).toEqual([
      ["chain", true],
      ["llm", true],
    ]);
    send(tool("g1", "t1"), T0 + 362 * MINUTE);
    send(stop("g1"), T0 + 363 * MINUTE);

    expect(posts.map((run) => run.run_type).sort()).toEqual(["chain", "llm", "llm", "llm", "tool"]);
    expect(patches).toEqual([]);
  });

  it("keeps a conversation's open turn when its notes arrive more than a day late", () => {
    const { posts, send } = fakeBuilder();
    send(prompt("g1"), T0, "full");
    send(prompt("g2"), T0 + 1_000, "full");
    send(stop("g1"), T0 + 2_000);
    send({ ...prompt("g3"), conversation_id: "c2" }, T0 + 3_000, "full");
    send(stop("g2"), T0 + 4_000);

    expect(posts.filter((run) => run.run_type === "chain").map((run) => run.id)).toEqual([
      turnRunId("c1", "g1"),
      turnRunId("c1", "g2"),
    ]);
  });

  it("traces a turn whose prompt ran on the old build in the user's configured mode", () => {
    const privacy = join(mkdtempSync(join(tmpdir(), "builder privacy ")), "privacy.json");
    vi.stubEnv("LANGSMITH_CURSOR_PRIVACY_FILE", privacy);
    const { posts, send } = fakeBuilder();
    send(tool("g1", "t1"), T0);
    send(stop("g1"), T0 + 1_000);
    vi.unstubAllEnvs();

    expect(posts.map((run) => [run.run_type, run.tracingMode]).sort()).toEqual([
      ["chain", "full"],
      ["llm", "full"],
      ["llm", "full"],
      ["tool", "full"],
    ]);
  });

  it("finishes a turn the old build started from the runs it already sent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "builder upgrade "));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("LANGSMITH_CURSOR_STATE_FILE", join(dir, "langsmith_state.json"));
    const origin = { project: "p", customMetadata: { cwd: "/repo" } };
    const begun = prompt("g1") as BeforeSubmitPromptInput;
    let oldState = reduceBeforeSubmitPrompt({}, begun, T0, "full", origin);
    for (const id of ["t1", "t2"])
      oldState = reducePostToolUse(oldState, tool("g1", id) as PostToolUseInput, T0 + 500);
    writeFileSync(join(dir, "langsmith_state.json"), JSON.stringify(oldState));
    const buffer = oldState.c1.turns.g1;
    const [sentTool, queuedTool] = [0, 1].map((index) => toolRunId("c1", buffer, index));
    const delivered = { outcomes: { sent: {} } };
    oldCaptures.records = [
      { record: { eventKind: "run-post", runId: turnRunId("c1", "g1") } },
      { record: { eventKind: "run-post", runId: sentTool, delivery: delivered } },
      { record: { eventKind: "run-post", runId: queuedTool } },
    ];

    const sessions = await readLegacySessions(loadConfig({ cwd: "/repo" }));
    vi.unstubAllEnvs();
    const seed = sessions.find((session) => session.sessionId === "/repo");
    const { posts, patches, send } = fakeBuilder(SETTINGS, seed?.openTurn?.builderState);
    send(tool("g1", "t3"), T0 + 1_000);
    send(stop("g1"), T0 + 2_000);

    expect(posts.map((run) => run.run_type).sort()).toEqual(["llm", "llm", "tool", "tool"]);
    expect(posts.map((run) => run.id)).toContain(queuedTool);
    expect(patches.map((patch) => patch.id).sort()).toEqual(
      [turnRunId("c1", "g1"), sentTool].sort(),
    );
  });

  it("keeps a locked mute and skips a turn that started off", () => {
    vi.mocked(resolveTurnSteps).mockClear();
    const locked = { ...SETTINGS, defaultMuted: true, locked: ["defaultMuted" as const] };
    const { posts, send } = fakeBuilder(locked);
    send(prompt("g1"), T0, "full");
    send(tool("g1", "t1"), T0 + 500);
    send(stop("g1"), T0 + 1_000);
    send(prompt("g2"), T0 + 2_000, "off");
    send(tool("g2", "t2"), T0 + 3_000);
    send(stop("g2"), T0 + 4_000);

    expect(resolveTurnSteps).toHaveBeenCalledTimes(1);
    expect(posts.length).toBe(4);
    expect(posts.every((run) => run.tracingMode === "metadata")).toBe(true);
  });
});

describe("Cursor cloud agent notes", () => {
  const RUN = "run-1";
  const cloud = <T extends object>(input: T, extra: Record<string, unknown> = {}) => ({
    ...input,
    cloud_run_id: RUN,
    ...extra,
  });
  const runPosts = (posts: RunPost[]) =>
    posts.filter((run) => run.trace_id === turnRunId("c1", RUN));

  it("joins a turn whose prompt, thinking, tools and stop carry different ids", () => {
    const { builder, posts, send } = fakeBuilder();
    send(cloud(prompt("prompt-id")), T0, "full");
    send(
      cloud({
        ...turnInputs("6ee5d291-8c0e-4800-80ae-7bbff1398055-0-l7fi"),
        hook_event_name: "afterAgentThought",
        text: "THINKING",
      }),
      T0 + 500,
    );
    send(cloud(tool("6ee5d291-8c0e-4800-80ae-7bbff1398055", "t1")), T0 + 1_000);
    expect(openCloudTurns(new Map([["/repo", builder.state() as BuilderState]]))).toEqual([
      {
        workspace: "/repo",
        conversationId: "c1",
        buffer: expect.objectContaining({ generation_id: RUN }),
      },
    ]);
    send(stop(RUN), T0 + 2_000);

    const runs = runPosts(posts);
    expect(runs.map((run) => run.run_type).sort()).toEqual(["chain", "llm", "llm", "tool"]);
    expect(JSON.stringify(runs)).toContain("THINKING");
    expect(builder.turnOpen()).toBe(false);
  });

  it("files hooks whose run lookup failed under the run their id was seen with", () => {
    const gen = "6ee5d291-8c0e-4800-80ae-7bbff1398055";
    const { posts, send } = fakeBuilder();
    send(cloud(prompt("g1")), T0, "full");
    send(cloud(tool(gen, "t1")), T0 + 500);
    send(tool(gen, "t2"), T0 + 1_000);
    send(
      { ...turnInputs(`${gen}-4-sia3`), hook_event_name: "afterAgentThought", text: "LATE" },
      T0 + 1_500,
    );
    send(stop(RUN), T0 + 2_000);

    const runs = runPosts(posts);
    expect(runs.filter((run) => run.run_type === "tool")).toHaveLength(2);
    expect(JSON.stringify(runs)).toContain("LATE");
  });

  it.each([true, false])(
    "moves tools filed before their id's run was known into that run (prompt first: %s)",
    (promptFirst) => {
      const gen = "6ee5d291-8c0e-4800-80ae-7bbff1398055";
      const { posts, send } = fakeBuilder();
      send(tool(gen, "t1"), T0);
      if (promptFirst) send(cloud(prompt("g1")), T0 + 500, "full");
      send(cloud(tool(gen, "t2")), T0 + 1_000);
      if (!promptFirst) send(cloud(prompt("g1")), T0 + 1_500, "full");
      send(stop(RUN), T0 + 2_000);

      expect(runPosts(posts).filter((run) => run.run_type === "tool")).toHaveLength(2);
    },
  );

  it("keeps the reply and usage filed before their id's run was known", () => {
    const gen = "6ee5d291-8c0e-4800-80ae-7bbff1398055";
    const { builder, posts, send } = fakeBuilder();
    send(cloud(prompt("g1")), T0, "full");
    send(
      {
        ...turnInputs(gen),
        hook_event_name: "afterAgentResponse",
        text: "REPLY",
        input_tokens: 42,
      },
      T0 + 500,
    );
    send(cloud(tool(gen, "t1")), T0 + 1_000);
    expect(builder.state()).toHaveProperty(
      ["tracing", "c1", "turns", RUN, "usage", "input_tokens"],
      42,
    );
    send(stop(RUN), T0 + 2_000);

    expect(JSON.stringify(runPosts(posts))).toContain("REPLY");
  });

  it("starts a prompt-first turn at the time Cursor says it started", () => {
    const { posts, send } = fakeBuilder();
    send(cloud(prompt("g1"), { cloud_turn_started_ms: T0 - 5_000 }), T0, "full");
    send(stop(RUN), T0 + 2_000);

    const root = runPosts(posts).find((run) => run.run_type === "chain")!;
    expect(Date.parse(root.start_time)).toBe(T0 - 5_000);
  });

  it("opens no empty turn for a subagent launch filed under its own conversation", () => {
    const { builder, send } = fakeBuilder();
    send(cloud(prompt("g1")), T0, "full");
    send(
      cloud({
        ...turnInputs("g2", "child"),
        hook_event_name: "subagentStart",
        subagent_id: "s1",
        subagent_type: "explore",
        task: "look",
        parent_conversation_id: "c1",
      }),
      T0 + 500,
    );

    expect(builder.state()).not.toHaveProperty(["tracing", "child", "turns", RUN]);
  });

  it("keeps the prompt and start time when a tool note reaches the worker before the prompt", () => {
    const { posts, send } = fakeBuilder();
    send(cloud(tool("g2", "t1"), { cloud_turn_started_ms: T0 - 5_000 }), T0);
    send(cloud(prompt("g1")), T0 + 100, "full");
    send(stop(RUN), T0 + 2_000);

    const root = runPosts(posts).find((run) => run.run_type === "chain")!;
    expect(JSON.stringify(root.inputs)).toContain('"hi"');
    expect(Date.parse(root.start_time)).toBe(T0 - 5_000);
  });

  it("traces a first turn with no prompt hook in full once the closing note brings its prompt", () => {
    vi.stubEnv(
      "LANGSMITH_CURSOR_PRIVACY_FILE",
      join(mkdtempSync(join(tmpdir(), "cloud ")), "p.json"),
    );
    const { posts, send } = fakeBuilder();
    send(cloud(tool("g1", "t1")), T0);
    expect(posts).toEqual([]);

    send(
      {
        ...stop(RUN),
        cloud_prompt: "CLOUD PROMPT",
        cloud_reply: "CLOUD REPLY",
        cloud_turn_ended_ms: T0 + 3_000,
      },
      T0 + 20_000,
    );
    const root = posts.find((run) => run.run_type === "chain")!;
    expect(JSON.stringify(root.inputs)).toContain("CLOUD PROMPT");
    expect(JSON.stringify(root.outputs)).toContain("CLOUD REPLY");
    expect(root.tracingMode).toBe("full");
    expect(Date.parse(root.end_time!)).toBe(T0 + 3_000);
    vi.unstubAllEnvs();
  });
});
