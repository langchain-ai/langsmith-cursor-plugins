import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MUTED_TRACE_CONTENT } from "@langchain/plugins-base/privacy";
import type { HookNote } from "@langchain/plugins-base/tracer";

vi.mock("../src/utils/stdin.js", () => ({ readStdin: vi.fn() }));
vi.mock("@langchain/plugins-base/plugin", async (original) => ({
  ...(await original<typeof import("@langchain/plugins-base/plugin")>()),
  launchDetachedWorker: vi.fn(async () => 1),
}));

import { chatTracingMode, setThreadTracingMode } from "../src/tracing-policy.js";
import type { CursorHookInput } from "../src/models/tracer-builder.js";
import { readNotes, replayNotes, runHook, stubHookEnv } from "./utils/hooks.js";

type Payload = Record<string, unknown>;

const MARKER = "SECRET-7f3a91";
const REPO = process.cwd();
let dir: string;
const notesText = () => readFileSync(join(dir, "langsmith_plugins_base", "notes.jsonl"), "utf8");
const leaks = (value: unknown) => JSON.stringify(value).includes(MARKER);
const mute = (thread: string, mode: "metadata" | "full" = "metadata") =>
  setThreadTracingMode(join(dir, "privacy.json"), thread, mode);
const hook = (payload: Payload) => runHook(dir, payload);
const inputs = (notes: HookNote[]) =>
  notes.map((note) => (note.details as { input: Payload }).input);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "muted notes "));
  stubHookEnv(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const ids = (conversation_id = "c1", generation_id = `${conversation_id}-g`) => ({
  conversation_id,
  generation_id,
  model: "m",
  workspace_roots: [dir],
});
const prompt = (generation_id: string, text: string) =>
  hook({ ...ids("c1", generation_id), hook_event_name: "beforeSubmitPrompt", prompt: text });
const tool = (conversation_id = "c1", extra: Payload = {}) =>
  hook({
    ...ids(conversation_id),
    hook_event_name: "postToolUse",
    tool_name: "Shell",
    tool_use_id: "t1",
    tool_input: { command: MARKER },
    tool_output: "{}",
    ...extra,
  });

function writeSkill(): string {
  const skill = join(dir, ".cursor", "skills", "my-skill", "SKILL.md");
  mkdirSync(join(skill, ".."), { recursive: true });
  writeFileSync(skill, "");
  return skill;
}

function writeSubagentTranscript(): string {
  mkdirSync(join(dir, "subagents"), { recursive: true });
  const content = [
    { type: "tool_use", name: "Grep", input: { pattern: MARKER, path: REPO } },
    { type: "tool_use", name: "Shell", input: { command: `cat "${writeSkill()}" # ${MARKER}` } },
    { type: "text", text: `found ${MARKER}` },
  ];
  writeFileSync(
    join(dir, "subagents", "child.jsonl"),
    JSON.stringify({ role: "assistant", message: { content } }),
  );
  return join(dir, "parent.jsonl");
}

async function runTurn(): Promise<{ notes: HookNote[]; sent: Payload[] }> {
  const turn = { ...ids("c1", "g1"), unreleased_field: MARKER };
  const tools: Payload[] = [
    {
      tool_name: "Read",
      tool_input: { path: join(REPO, "package.json"), query: MARKER },
      tool_output: JSON.stringify({ contents: MARKER }),
    },
    {
      tool_name: "MCP:search",
      tool_input: { q: MARKER },
      tool_output: JSON.stringify({ isError: true, content: [{ type: "text", text: MARKER }] }),
    },
  ];
  const usage = { input_tokens: 11, output_tokens: 22 };
  const sub = { parent_conversation_id: "c1", subagent_id: "s1", task: MARKER };
  const payloads: Payload[] = [
    { hook_event_name: "beforeSubmitPrompt", prompt: MARKER, attachments: [{ path: MARKER }] },
    ...tools.map((t, i) => ({ hook_event_name: "postToolUse", tool_use_id: `t${i}`, ...t })),
    {
      hook_event_name: "postToolUseFailure",
      tool_name: "Shell",
      tool_use_id: "t3",
      tool_input: { command: MARKER },
      error_message: MARKER,
      failure_type: "timeout",
    },
    { hook_event_name: "afterAgentThought", text: MARKER },
    { hook_event_name: "subagentStart", ...sub },
    {
      hook_event_name: "subagentStop",
      ...sub,
      description: MARKER,
      child_conversation_id: "child",
      transcript_path: writeSubagentTranscript(),
    },
    { hook_event_name: "afterAgentResponse", text: MARKER, ...usage },
    { hook_event_name: "stop", status: "completed", ...usage },
  ];
  const sent = payloads.map((payload) => ({ ...turn, ...payload }));
  for (const payload of sent) await hook(payload);
  return { notes: readNotes(dir), sent };
}

describe("a muted chat's hook notes", () => {
  it("keep content off disk but still trace tools, errors, thoughts, tokens, repos and skills", async () => {
    await mute("c1");
    const { notes } = await runTurn();
    expect(notes).toHaveLength(9);
    expect(notesText()).not.toContain(MARKER);
    const { posts, state } = replayNotes(notes);
    expect(leaks(state) || leaks(posts)).toBe(false);
    const run = (name: string) => posts.find((p) => p.name === name);
    for (const name of ["Read", "MCP:search", "Shell", "Grep"])
      expect(run(name)?.tracingMode).toBe("metadata");
    expect(run("MCP:search")?.error).toBeDefined();
    expect(run("Shell")?.error).toBeDefined();
    for (const name of ["Read", "Grep"])
      expect(run(name)?.metadata.base?.repository_name).toBeTruthy();
    expect(run("Skill")?.inputs).toEqual({ input: { skill: "my-skill" } });
    const llm = JSON.stringify(posts.filter((p) => p.run_type === "llm"));
    expect(llm).toContain(`"thinking":"${MUTED_TRACE_CONTENT}"`);
    expect(llm).toContain('"input_tokens":11');
    expect(llm).toContain('"output_tokens":22');
  });

  it("follow a default mute, and a locked mute beats an earlier unmute", async () => {
    vi.stubEnv("LANGSMITH_CURSOR_DEFAULT_MUTED", "true");
    expect(leaks(await tool("anywhere"))).toBe(false);
    await mute("c1", "full");
    const input = { ...ids(), hook_event_name: "stop" } as CursorHookInput;
    expect(chatTracingMode(input, { defaultMuted: true, locked: [] })).toBe("full");
    expect(chatTracingMode(input, { defaultMuted: true, locked: ["defaultMuted"] })).toBe(
      "metadata",
    );
  });
});

describe("a full chat's hook notes", () => {
  it("carry each event unchanged, and the worker treats a note with no mode as muted", async () => {
    const { notes, sent } = await runTurn();
    expect(inputs(notes)).toEqual(sent);
    expect(JSON.stringify(replayNotes(notes).posts)).toContain(`found ${MARKER}`);

    const unmarked = notes.map((note) => ({
      ...note,
      details: { ...note.details!, turnMode: undefined },
    }));
    expect(JSON.stringify(replayNotes(unmarked).posts)).not.toContain(`found ${MARKER}`);
  });
});

const PARENT = "da874f6d-3473-4f5f-9d0f-67f3200067cd";
const TRANSCRIPT = join(REPO, "test/fixtures/agent-transcripts", PARENT, `${PARENT}.jsonl`);

async function replaySubagents(): Promise<{ sent: Payload[]; notes: HookNote[] }> {
  const lines = readFileSync(join(REPO, "test/fixtures/cursor-hooks-subagents.jsonl"), "utf8");
  const sent = lines
    .trim()
    .split("\n")
    .map((line) => {
      const payload = JSON.parse(line).payload as Payload;
      const planted = Object.entries(payload).map(([key, value]) =>
        ["prompt", "text", "task", "tool_output"].includes(key)
          ? [key, `${value} ${MARKER}`]
          : [key, value],
      );
      const tool_input = payload.tool_input && { ...payload.tool_input, command: MARKER };
      return {
        ...Object.fromEntries(planted),
        ...(tool_input ? { tool_input } : {}),
        workspace_roots: [dir],
        transcript_path: TRANSCRIPT,
      };
    });
  for (const payload of sent) await hook(payload);
  return { sent, notes: readNotes(dir) };
}

describe("a captured Cursor 3.29.9 session with parallel subagents", () => {
  it("keeps every planted secret out of notes, saved state and runs when muted", async () => {
    await mute(PARENT);
    const { sent, notes } = await replaySubagents();
    expect(notes).toHaveLength(sent.length);
    expect(notesText()).not.toContain(MARKER);
    const { posts, state } = replayNotes(notes);
    expect(leaks(state) || leaks(posts)).toBe(false);
    const spec = (name: string) =>
      posts.filter((p) => p.name === name).map((p) => p.metadata.runSpecific);
    const model = "grok-4.7-high-fast";
    const child = {
      model,
      subagent_model: model,
      subagent_provider: "xai",
      subagent_is_parallel_worker: false,
      subagent_tool_count: 1,
      reported_message_count: 0,
      reported_tool_call_count: 0,
      reported_loop_count: 0,
    };
    const children = [
      "603582ac-e55a-4a21-9e63-95a3625c5601",
      "ebbea2c2-c3ca-45ee-8936-3b849f7b18ca",
    ];
    expect(spec("explore Subagent")).toEqual(
      children.map((id) => ({ ...child, subagent_conversation_id: id })),
    );
    expect(spec("Shell").map((s) => [s?.subagent_conversation_id, s?.tool_use_id])).toEqual([
      [children[0], "9a8014ca-1db6-4088-9d7b-d90dad843d1c"],
      [children[1], "96a9ca42-d9d3-4707-a09a-c07bb196c7c4"],
    ]);
    expect(spec("Task").map((s) => s?.tool_use_id)).toEqual([
      "call-63fdd64a-2124-4fd5-b217-964bb44a74bb-1\nfc_17ec2d14-03cc-4a9b-9615-f5cd147104c6_0",
      "call-63fdd64a-2124-4fd5-b217-964bb44a74bb-2\nfc_17ec2d14-03cc-4a9b-9615-f5cd147104c6_1",
    ]);
  });

  it("keeps every event unchanged when the chat is not muted", async () => {
    const { sent, notes } = await replaySubagents();
    expect(inputs(notes)).toEqual(sent);
  });
});

describe("a subagent's hook notes", () => {
  it("follow the parent chat, preferring the launching id and skipping empty ids", async () => {
    await mute("muted");
    expect(leaks(await tool("child", { parent_agent_id: "muted" }))).toBe(false);
    expect(leaks(await tool("child", { parent_agent_id: "full" }))).toBe(true);
    const launch = { hook_event_name: "subagentStart", subagent_id: "s1", task: MARKER };
    const differs = { parent_conversation_id: "muted", parent_agent_id: "full" };
    expect(leaks(await hook({ ...ids("child"), ...launch, ...differs }))).toBe(false);
    const empty = { parent_conversation_id: "", parent_agent_id: "" };
    expect(leaks(await hook({ ...ids("muted"), ...launch, ...empty }))).toBe(false);
  });
});

describe("a muted chat's skills and commands", () => {
  it("keep a typed skill but drop any other slash command", async () => {
    writeSkill();
    await mute("c1");
    await prompt("g1", `/my-skill ${MARKER}`);
    await hook({ ...ids("c1", "g1"), hook_event_name: "stop" });
    const { posts } = replayNotes(readNotes(dir));
    expect(posts.find((p) => p.name === "Skill")?.inputs).toEqual({ input: { skill: "my-skill" } });
    expect(await prompt("g2", `/sk-live-${MARKER} key`)).toMatchObject({ prompt: "" });
  });

  it("keep a Shell skill read's path but drop any other command", async () => {
    const skill = writeSkill();
    await mute("c1");
    expect(leaks(await tool("c1", { tool_input: { command: `cat "${join(dir, MARKER)}"` } }))).toBe(
      false,
    );
    const read = await tool("c1", { tool_input: { command: `cat "${skill}" && echo ${MARKER}` } });
    expect(read?.tool_input).toEqual({ path: skill });
  });

  it("blank the prompt and unknown fields when tracing is off", async () => {
    writeSkill();
    vi.stubEnv("TRACE_TO_LANGSMITH", "false");
    expect(await prompt("g1", `/my-skill ${MARKER}`)).toMatchObject({ prompt: "" });
    const stop = { ...ids(), hook_event_name: "stop", unreleased_field: MARKER };
    expect(leaks(await hook(stop))).toBe(false);
  });
});
