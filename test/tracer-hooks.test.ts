import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HookNote } from "@langchain/plugins-base/tracer";

vi.mock("../src/utils/stdin.js", () => ({ readStdin: vi.fn() }));
vi.mock("@langchain/plugins-base/plugin", async (original) => ({
  ...(await original<typeof import("@langchain/plugins-base/plugin")>()),
  launchDetachedWorker: vi.fn(async () => 1),
}));

vi.mock("@langchain/plugins-base/tracer", async (original) => ({
  ...(await original<typeof import("@langchain/plugins-base/tracer")>()),
  startTracerWorker: vi.fn(async () => undefined),
}));

vi.mock("../src/tracing-engine.js", async (original) => ({
  ...(await original<typeof import("../src/tracing-engine.js")>()),
  runEngineWorker: vi.fn(async () => undefined),
}));

import { launchDetachedWorker } from "@langchain/plugins-base/plugin";
import { startTracerWorker } from "@langchain/plugins-base/tracer";
import { OFF_NOTES_WORKER_BYTES } from "../src/constants.js";
import { readLegacySessions } from "../src/legacy-sessions.js";
import { loadConfig } from "../src/config.js";
import { NOTE_RUNNERS, runTracerWorker } from "../src/tracer-hooks.js";
import { runEngineWorker } from "../src/tracing-engine.js";
import { setThreadTracingMode } from "../src/tracing-policy.js";
import { readStdin } from "../src/utils/stdin.js";
import { fakeCloudAgent } from "./utils/cloud-agent.js";

let dir: string;
const notesFile = () => join(dir, "langsmith_plugins_base", "notes.jsonl");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tracer hooks "));
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.stubEnv("LANGSMITH_CURSOR_STATE_FILE", join(dir, "langsmith_state.json"));
  vi.stubEnv("LANGSMITH_CURSOR_PRIVACY_FILE", join(dir, "privacy.json"));
  vi.stubEnv("LANGSMITH_CURSOR_LOG_FILE", join(dir, "hook.log"));
  vi.stubEnv("TRACE_TO_LANGSMITH", "true");
  vi.stubEnv("LANGSMITH_CURSOR_API_KEY", "test-key");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function runHook(name: string, payload: Record<string, unknown>): Promise<HookNote[]> {
  vi.mocked(readStdin).mockResolvedValue({ workspace_roots: [dir], model: "m", ...payload });
  await NOTE_RUNNERS[name]();
  if (!existsSync(notesFile())) return [];
  return readFileSync(notesFile(), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as HookNote);
}

describe("Cursor hook notes", () => {
  it("files a subagent's own tool calls under the parent's workspace session", async () => {
    await runHook("before-submit-prompt", {
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: "parent",
      generation_id: "g1",
      prompt: "hi",
    });
    const notes = await runHook("post-tool-use", {
      hook_event_name: "postToolUse",
      conversation_id: "child",
      generation_id: "g2",
      tool_use_id: "t1",
    });
    expect(notes.map((note) => [note.event, note.sessionId])).toEqual([
      ["beforeSubmitPrompt", dir],
      ["postToolUse", dir],
    ]);
  });

  it("carries a muted thread's mode and records an off launch without starting the worker", async () => {
    await setThreadTracingMode(join(dir, "privacy.json"), "c1", "metadata");
    const prompt = { hook_event_name: "beforeSubmitPrompt", conversation_id: "c1", prompt: "hi" };
    const [muted] = await runHook("before-submit-prompt", { ...prompt, generation_id: "g1" });
    expect(muted.tracingMode).toBe("metadata");
    expect(launchDetachedWorker).toHaveBeenCalledTimes(1);

    vi.stubEnv("TRACE_TO_LANGSMITH", "false");
    const [, off] = await runHook("before-submit-prompt", { ...prompt, generation_id: "g2" });
    const stop = { hook_event_name: "stop", conversation_id: "c1", generation_id: "g2" };
    const [, , offStop] = await runHook("stop", stop);
    expect([off.tracingMode, offStop.tracingMode]).toEqual(["off", "off"]);
    expect(JSON.stringify(off)).not.toContain('"hi"');
    expect(launchDetachedWorker).toHaveBeenCalledTimes(1);
  });

  it("hands the worker the plugin's key and keeps it out of the notes", async () => {
    const notes = await runHook("before-submit-prompt", {
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: "c1",
      generation_id: "g1",
      prompt: "hi",
    });
    expect(notes).toHaveLength(1);
    expect(readFileSync(notesFile(), "utf8")).not.toContain("test-key");
    await runTracerWorker(dir);
    expect(vi.mocked(startTracerWorker).mock.calls[0][0].credentials.destinations).toEqual([
      expect.objectContaining({ apiKey: "test-key" }),
    ]);
  });

  it("starts the worker for off launches once their notes are due to rotate", async () => {
    vi.stubEnv("TRACE_TO_LANGSMITH", "false");
    const stop = { hook_event_name: "stop", conversation_id: "c1", generation_id: "g1" };
    await runHook("stop", stop);
    expect(launchDetachedWorker).not.toHaveBeenCalled();
    appendFileSync(
      notesFile(),
      `${JSON.stringify({ padding: "x".repeat(OFF_NOTES_WORKER_BYTES) })}\n`,
    );
    await runHook("stop", stop);
    expect(launchDetachedWorker).toHaveBeenCalledTimes(1);
    await runTracerWorker(dir);
    expect(startTracerWorker).toHaveBeenCalledTimes(1);
  });
});

describe("Cursor cloud agent hook notes", () => {
  it("tags every note but stop with its turn's run id and start time", async () => {
    const agent = await fakeCloudAgent({ "turn/id": "run-9", "turn/started-at": "1700000000" });
    vi.stubEnv("CURSOR_AGENT_SOCKET", agent.socketPath);
    vi.stubEnv("LANGSMITH_CURSOR_CLOUD_AGENT", "true");
    const base = { conversation_id: "c1", generation_id: "g1" };
    await runHook("post-tool-use", { ...base, hook_event_name: "postToolUse", tool_use_id: "t1" });
    const notes = await runHook("stop", {
      ...base,
      hook_event_name: "stop",
      generation_id: "run-9",
    });
    await agent.close();

    const inputs = notes.map((note) => (note.details as { input: Record<string, unknown> }).input);
    expect(inputs[0]).toMatchObject({
      cloud_run_id: "run-9",
      cloud_turn_started_ms: 1_700_000_000_000,
    });
    expect(inputs[1]).not.toHaveProperty("cloud_run_id");
  });

  it("leaves notes untagged unless cloud agent tracing is turned on", async () => {
    const agent = await fakeCloudAgent({ "turn/id": "run-9" });
    vi.stubEnv("CURSOR_AGENT_SOCKET", agent.socketPath);
    const notes = await runHook("post-tool-use", {
      conversation_id: "c1",
      generation_id: "g1",
      hook_event_name: "postToolUse",
      tool_use_id: "t1",
    });
    await agent.close();

    expect((notes[0].details as { input: object }).input).not.toHaveProperty("cloud_run_id");
  });
});

describe("old state upgrade", () => {
  it("hands back each old conversation with the writer and sender its saved turns used", async () => {
    vi.stubEnv("HOME", dir);
    vi.stubEnv("LANGSMITH_CURSOR_PROJECT", "workspace-project");
    const stateFile = join(dir, "langsmith_state.json");
    const origin = { project: "old-project", customMetadata: { cwd: "/Users/me/my_repo" } };
    const queued = { kind: "stop", conversationId: "c1", turnNum: 1, origin };
    const updated = "2026-11-14T12:00:00.000Z";
    writeFileSync(
      stateFile,
      JSON.stringify({
        c1: { turns: {}, turn_count: 1, updated, queued: { g1: queued } },
        c2: { turns: {}, turn_count: 0, updated },
      }),
    );

    const sessions = await readLegacySessions(loadConfig({ cwd: dir }));
    expect(sessions.map((s) => [s.sessionId, s.writer?.destinations[0].projectName])).toEqual([
      ["c1", "old-project"],
      ["c2", "workspace-project"],
    ]);
    expect(sessions[0]).toMatchObject({
      updatedAt: Date.parse(updated),
      transcriptPath: join(dir, ".cursor/projects/Users-me-my-repo/agent-transcripts/c1/c1.jsonl"),
    });
    await sessions[0].recover?.();
    expect(runEngineWorker).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/Users/me/my_repo" }),
      "c1",
      "old-project",
    );
  });
});
