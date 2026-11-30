import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MUTED_TRACE_CONTENT } from "@langchain/plugins-base/privacy";
import type { HookNote, RunPost } from "@langchain/plugins-base/tracer";

vi.mock("../src/utils/stdin.js", () => ({ readStdin: vi.fn() }));
vi.mock("@langchain/plugins-base/plugin", async (original) => ({
  ...(await original<typeof import("@langchain/plugins-base/plugin")>()),
  launchDetachedWorker: vi.fn(async () => 1),
}));

import { NOTE_RUNNERS } from "../src/tracer-hooks.js";
import { createTranscriptBuilder } from "../src/tracer-builder.js";
import { setThreadTracingMode } from "../src/tracing-policy.js";
import { readStdin } from "../src/utils/stdin.js";

const MARKER = "SECRET-7f3a91";
let dir: string;
let repo: string;
const notesFile = () => join(dir, "langsmith_plugins_base", "notes.jsonl");

function gitRepo(): string {
  const cwd = join(dir, "gadget");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", "trunk");
  git("config", "user.name", "Repo Author");
  git("config", "user.email", "author@example.com");
  git("remote", "add", "origin", "git@github.com:acme/gadget.git");
  git("commit", "-q", "--allow-empty", "-m", "c");
  return cwd;
}

function writeSubagentTranscript(): string {
  const parent = join(dir, "parent.jsonl");
  mkdirSync(join(dir, "subagents"), { recursive: true });
  const rows = [
    { role: "user", message: { content: [{ type: "text", text: `task ${MARKER}` }] } },
    {
      role: "assistant",
      message: {
        content: [
          { type: "tool_use", name: "Grep", input: { pattern: MARKER, path: repo } },
          { type: "text", text: `found ${MARKER}` },
        ],
      },
    },
  ];
  writeFileSync(
    join(dir, "subagents", "child.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n"),
  );
  return parent;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "muted notes "));
  repo = gitRepo();
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.stubEnv("HOME", dir);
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

function turnPayloads(): [string, Record<string, unknown>][] {
  const ids = { conversation_id: "c1", generation_id: "g1", model: "m", workspace_roots: [dir] };
  const usage = { input_tokens: 11, output_tokens: 22 };
  const mcpOutput = { isError: true, content: [{ type: "text", text: MARKER }] };
  return [
    ["before-submit-prompt", { ...ids, hook_event_name: "beforeSubmitPrompt", prompt: MARKER }],
    [
      "post-tool-use",
      {
        ...ids,
        hook_event_name: "postToolUse",
        tool_name: "Read",
        tool_use_id: "t1",
        tool_input: { path: join(repo, "a.ts"), query: MARKER },
        tool_output: JSON.stringify({ contents: MARKER }),
      },
    ],
    [
      "post-tool-use",
      {
        ...ids,
        hook_event_name: "postToolUse",
        tool_name: "MCP:search",
        tool_use_id: "t2",
        tool_input: { q: MARKER },
        tool_output: JSON.stringify(mcpOutput),
      },
    ],
    [
      "post-tool-use-failure",
      {
        ...ids,
        hook_event_name: "postToolUseFailure",
        tool_name: "Shell",
        tool_use_id: "t3",
        tool_input: { command: MARKER },
        error_message: MARKER,
        failure_type: "timeout",
      },
    ],
    ["after-agent-thought", { ...ids, hook_event_name: "afterAgentThought", text: MARKER }],
    [
      "subagent-start",
      {
        ...ids,
        hook_event_name: "subagentStart",
        subagent_id: "s1",
        subagent_type: "explore",
        task: MARKER,
        parent_conversation_id: "c1",
      },
    ],
    [
      "subagent-stop",
      {
        ...ids,
        hook_event_name: "subagentStop",
        subagent_id: "s1",
        subagent_type: "explore",
        task: MARKER,
        description: MARKER,
        parent_conversation_id: "c1",
        child_conversation_id: "child",
        transcript_path: writeSubagentTranscript(),
      },
    ],
    [
      "after-agent-response",
      { ...ids, hook_event_name: "afterAgentResponse", text: MARKER, ...usage },
    ],
    ["stop", { ...ids, hook_event_name: "stop", status: "completed", ...usage }],
  ];
}

async function runTurn(): Promise<HookNote[]> {
  for (const [name, payload] of turnPayloads()) {
    vi.mocked(readStdin).mockResolvedValue(payload);
    await NOTE_RUNNERS[name]();
  }
  return readFileSync(notesFile(), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as HookNote);
}

function replay(notes: HookNote[]) {
  const posts: RunPost[] = [];
  const sink = { post: (run: RunPost) => posts.push(run), patch: () => undefined };
  const builder = createTranscriptBuilder({ sessionId: dir, savedState: undefined, sink });
  for (const note of notes) builder.receiveNote(note);
  return { posts, state: JSON.stringify(builder.state()) };
}

describe("a muted chat's hook notes", () => {
  it("never write its content to the notes file or the worker's saved state", async () => {
    await setThreadTracingMode(join(dir, "privacy.json"), "c1", "metadata");
    const notes = await runTurn();
    expect(notes).toHaveLength(9);
    expect(readFileSync(notesFile(), "utf8")).not.toContain(MARKER);
    const { posts, state } = replay(notes);
    expect(state).not.toContain(MARKER);
    expect(JSON.stringify(posts)).not.toContain(MARKER);
  });

  it("still trace tool names, errors, thoughts, tokens and repos", async () => {
    await setThreadTracingMode(join(dir, "privacy.json"), "c1", "metadata");
    const { posts } = replay(await runTurn());
    const run = (name: string) => posts.find((p) => p.name === name);
    expect(["Read", "MCP:search", "Shell", "Grep"].map((name) => run(name)?.tracingMode)).toEqual([
      "metadata",
      "metadata",
      "metadata",
      "metadata",
    ]);
    expect(run("MCP:search")?.error).toBeDefined();
    expect(run("Shell")?.error).toBeDefined();
    expect(run("Read")?.metadata.base).toMatchObject({ repository_name: "acme/gadget" });
    expect(run("Grep")?.metadata.base).toMatchObject({ repository_name: "acme/gadget" });
    const llm = JSON.stringify(posts.filter((p) => p.run_type === "llm"));
    expect(llm).toContain(`"thinking":"${MUTED_TRACE_CONTENT}"`);
    expect(llm).toContain('"input_tokens":11');
    expect(llm).toContain('"output_tokens":22');
  });
});

describe("a full chat's hook notes", () => {
  it("carry each Cursor event unchanged", async () => {
    const notes = await runTurn();
    const inputs = notes.map((note) => (note.details as { input: unknown }).input);
    expect(inputs).toEqual(turnPayloads().map(([, payload]) => payload));
  });
});
