import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";

const launches = vi.hoisted(() => [] as string[][]);

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: () => {
    const child = new EventEmitter();
    setImmediate(() => child.emit("error", new Error("worker launch is mocked")));
    return child;
  },
}));
vi.mock("@langchain/plugins-base/plugin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@langchain/plugins-base/plugin")>()),
  launchDetachedWorker: async (args: string[]) => {
    launches.push(args);
    throw new Error("worker launch is mocked");
  },
}));
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  reduceAfterAgentResponse,
  reducePostToolUse,
  reducePostToolUseFailure,
  reduceStop,
  reduceSubagentStop,
  reduceSweep,
  reduceSavedForUpload,
} from "../src/reducer.js";
import { DEFAULT_SWEEP_IDLE_MINUTES, MAX_UPLOAD_ATTEMPTS } from "../src/constants.js";
import * as logger from "../src/logger.js";
import { runSweep, type SweepOptions } from "../src/sweep.js";
import { runEngineWorker } from "../src/tracing-engine.js";
import type { Config } from "../src/models/config.js";
import { MUTED_TRACE_CONTENT } from "@langchain/plugins-base/privacy";
import { sendTurn } from "./utils/engine.js";
import { replayHookLog } from "./utils/replay.js";
import { mockClient } from "./utils/mock_client.js";
import { getAssumedTreeFromCalls } from "./utils/tree.js";
import {
  HOUR,
  MINUTE,
  T0,
  conversation,
  loadState,
  saveState,
  testConfig,
  tool,
  turn,
} from "./utils/state.js";
import type {
  AfterAgentResponseInput,
  ConversationState,
  HookInputBase,
  PostToolUseFailureInput,
  PostToolUseInput,
  SubagentStopInput,
  TracingState,
  TurnBuffer,
} from "../src/models/types.js";

const THRESHOLD = HOUR;
const CALLER = "caller-conversation";
const CALLER_INPUT = {
  hook_event_name: "postToolUse",
  conversation_id: CALLER,
  generation_id: "gcaller",
  model: "default",
} satisfies HookInputBase;

const HEADLESS = join(process.cwd(), "test/fixtures/cursor-headless.jsonl");
const HEADLESS_CONV = "9f2c1d04-7a55-4b1e-9d3c-2e8b6f41ac07";
const HEADLESS_GEN = "b7e41c92-3f08-4a6d-8c15-5d90a2f7be31";
const HEADLESS_LAST_MS = Date.parse("2026-08-14T09:12:11.264Z");
const HEADLESS_TOOLS = 3;
const FINAL_SWEEP = {
  finalSweep: {
    nowMs: HEADLESS_LAST_MS + DEFAULT_SWEEP_IDLE_MINUTES * MINUTE + MINUTE,
    callerConversationId: CALLER,
  },
};

function stranded(): TracingState {
  return { c1: conversation([turn("g1", T0)]) };
}

function stopInput(conversationId: string, generationId: string) {
  return {
    hook_event_name: "stop",
    conversation_id: conversationId,
    generation_id: generationId,
    model: "default",
  } as const;
}

function responseInput(generationId: string, text: string): AfterAgentResponseInput {
  return {
    hook_event_name: "afterAgentResponse",
    conversation_id: "c1",
    generation_id: generationId,
    model: "default",
    text,
  };
}

function toolInput(generationId: string, toolUseId: string): PostToolUseInput {
  return {
    hook_event_name: "postToolUse",
    conversation_id: "c1",
    generation_id: generationId,
    model: "default",
    tool_name: "Read",
    tool_input: {},
    tool_output: "{}",
    tool_use_id: toolUseId,
  };
}

function subagentParent(endMs?: number): ConversationState {
  const subagent = { subagent_id: "s1", subagent_type: "explore", task: "go", startMs: T0, endMs };
  return conversation([turn("gp", T0, { tracingMode: "full", subagents: [subagent] })], {
    turn_count: 4,
  });
}

function parentAndChild(endMs?: number): TracingState {
  return {
    parent: subagentParent(endMs),
    child: conversation([turn("gc", T0, { tools: [tool("t1", "Grep", T0)] })], {
      parentToolCallId: "s1",
    }),
  };
}

function stopSubagent(state: TracingState, childConversationId?: string): TracingState {
  const input: SubagentStopInput = {
    hook_event_name: "subagentStop",
    conversation_id: "parent",
    generation_id: "gp",
    model: "default",
    subagent_id: "s1",
    subagent_type: "explore",
    child_conversation_id: childConversationId,
  };
  return reduceSubagentStop(state, input, T0 + MINUTE);
}

describe("reduceSweep abandonment threshold", () => {
  it("claims a turn once it has been idle for the whole threshold", () => {
    expect(reduceSweep(stranded(), CALLER, T0 + THRESHOLD - 1, THRESHOLD).claims).toEqual([]);

    const result = reduceSweep(stranded(), CALLER, T0 + THRESHOLD, THRESHOLD);
    expect(result.claims.map((c) => c.generationId)).toEqual(["g1"]);
    expect(result.claims[0].turnNum).toBe(1);
    expect(result.state.c1.turns).toEqual({});
    expect(result.state.c1.turn_count).toBe(1);
  });

  it("measures idleness from the turn's own events, not conversation churn", () => {
    const state: TracingState = {
      c1: conversation([turn("g1", T0, { tools: [tool("t1", "Read", T0 + 30 * MINUTE)] })], {
        updated: new Date(T0 + 3 * HOUR).toISOString(),
      }),
    };
    expect(reduceSweep(state, CALLER, T0 + 80 * MINUTE, THRESHOLD).claims).toEqual([]);
    expect(reduceSweep(state, CALLER, T0 + 95 * MINUTE, THRESHOLD).claims.length).toBe(1);
  });

  it("counts the arrival of the final response as activity", () => {
    const text = "streamed after 70 minutes of thinking";
    const state = reduceAfterAgentResponse(stranded(), responseInput("g1", text), T0 + 70 * MINUTE);
    expect(state.c1.turns.g1.finalTextArrivedMs).toBe(T0 + 70 * MINUTE);
    expect(reduceSweep(state, CALLER, T0 + 2 * HOUR, THRESHOLD).claims).toEqual([]);
    expect(reduceSweep(state, CALLER, T0 + 3 * HOUR, THRESHOLD).claims.length).toBe(1);
  });

  it("drops a muted-off turn without claiming it", () => {
    const state: TracingState = { c1: conversation([turn("g1", T0, { tracingMode: "off" })]) };
    const result = reduceSweep(state, CALLER, T0 + 2 * HOUR, THRESHOLD);
    expect(result.claims).toEqual([]);
    expect(result.state.c1.turns).toEqual({});
    expect(result.state.c1.completedOffGenerations).toEqual(["g1"]);
    expect(result.state.c1.pending).toBeUndefined();
  });
});

describe("reduceSweep exclusions", () => {
  it("never sweeps the conversation whose hook is running", () => {
    const result = reduceSweep(stranded(), "c1", T0 + 5 * HOUR, THRESHOLD);
    expect(result.claims).toEqual([]);
    expect(Object.keys(result.state.c1.turns)).toEqual(["g1"]);
  });

  it("shields a subagent's own thread until the subagent finishes", () => {
    const threads = (endMs?: number): TracingState => ({
      ...parentAndChild(endMs),
      headless: conversation([turn("gh", T0, { tools: [tool("t2", "Bash", T0)] })]),
    });

    const open = reduceSweep(threads(), CALLER, T0 + 5 * HOUR, THRESHOLD);
    expect(open.claims.map((c) => c.conversationId)).toEqual(["headless"]);
    expect(Object.keys(open.state.child.turns)).toEqual(["gc"]);

    const done = reduceSweep(threads(T0 + MINUTE), CALLER, T0 + 5 * HOUR, THRESHOLD);
    expect(done.claims.map((c) => c.conversationId).sort()).toEqual([
      "child",
      "headless",
      "parent",
    ]);
    expect(done.claims.find((c) => c.conversationId === "parent")!.turnNum).toBe(5);
  });

  it("still shields the child once the parent's turn is pending", () => {
    const stopped = reduceStop(parentAndChild(), stopInput("parent", "gp"), T0 + MINUTE).state;
    expect(stopped.parent.turns).toEqual({});
    expect(stopped.parent.pending!.gp.buffer.subagents[0].endMs).toBeUndefined();

    const result = reduceSweep(stopped, CALLER, T0 + 5 * HOUR, THRESHOLD);
    expect(result.claims.map((c) => c.conversationId)).toEqual(["parent"]);
    expect(Object.keys(result.state.child.turns)).toEqual(["gc"]);
  });
});

function childTool<E extends "postToolUse" | "postToolUseFailure">(event: E) {
  return {
    hook_event_name: event,
    conversation_id: "child",
    generation_id: "gc",
    model: "default",
    tool_name: "Grep",
    tool_input: {},
    tool_output: "{}",
    error_message: "failed",
    tool_use_id: "t1",
    parent_tool_call_id: "s1",
  } as PostToolUseInput & PostToolUseFailureInput & { hook_event_name: E };
}

describe("reduceSubagentStop absorbing the child conversation", () => {
  it("keeps the child's pending upload instead of deleting it", () => {
    const next = stopSubagent(
      {
        parent: subagentParent(),
        child: conversation([], {
          turn_count: 1,
          pending: { gc: { buffer: turn("gc", T0), turnNum: 1, claimedAt: T0, attempts: 1 } },
        }),
      },
      "child",
    );
    expect(next.parent.turns.gp.subagents[0].childConversationId).toBe("child");
    expect(next.child.pending!.gc.turnNum).toBe(1);
    expect(next.child.turns).toEqual({});
  });

  it("links the one thread whose hooks name this launch", () => {
    const next = stopSubagent(parentAndChild());
    expect(next.parent.turns.gp.subagents[0].childConversationId).toBe("child");
    expect(next.child).toBeUndefined();
  });

  it.each([
    ["finished", (s: TracingState) => reducePostToolUse(s, childTool("postToolUse"), T0)],
    [
      "failed",
      (s: TracingState) => reducePostToolUseFailure(s, childTool("postToolUseFailure"), T0),
    ],
  ])("links the thread whose %s tool call names this launch", (_, record) => {
    const next = stopSubagent(record({ parent: subagentParent() }));
    expect(next.parent.turns.gp.subagents[0].childConversationId).toBe("child");
  });

  it("keeps a headless run in the window when the subagent is linked", () => {
    const headless = conversation([turn("gh", T0, { tools: [tool("t2", "Bash", T0)] })]);
    const stopped = stopSubagent({ ...parentAndChild(), headless }, "child");
    const result = reduceSweep(stopped, CALLER, T0 + 5 * HOUR, THRESHOLD);
    expect(result.claims.map((c) => c.conversationId).sort()).toEqual(["headless", "parent"]);
  });

  it("keeps the child id Cursor names even when the child made no tool calls", () => {
    const next = stopSubagent({ parent: subagentParent() }, "child");
    expect(next.parent.turns.gp.subagents[0].childConversationId).toBe("child");
  });

  it("links nothing when two threads claim the same launch", () => {
    const { child } = parentAndChild();
    const next = stopSubagent({ parent: subagentParent(), child, twin: child });
    expect(next.parent.turns.gp.subagents[0].tools).toBeUndefined();
    expect(Object.keys(next).sort()).toEqual(["child", "parent", "twin"]);
  });

  it("still recovers a headless run outside an unlinked subagent's window", () => {
    const { child } = parentAndChild();
    const headless = conversation([turn("gh", T0, { tools: [tool("t2", "Bash", T0 + HOUR)] })]);
    const state = { parent: subagentParent(), inWindow: { ...child, parentToolCallId: undefined } };
    const stopped = stopSubagent({ ...state, headless });
    const result = reduceSweep(stopped, CALLER, T0 + 5 * HOUR, THRESHOLD);
    expect(result.claims.map((c) => c.conversationId).sort()).toEqual(["headless", "parent"]);
  });

  it("never links an unrelated zero-turn chat that ran in the subagent's window", () => {
    const { child, ...rest } = parentAndChild();
    const next = stopSubagent({ ...rest, other: { ...child, parentToolCallId: undefined } });
    expect(next.parent.turns.gp.subagents[0].tools).toBeUndefined();
    expect(Object.keys(next.other.turns)).toEqual(["gc"]);
  });

  it("never consumes the parent's own thread when the child id points back at it", () => {
    const next = stopSubagent({ parent: subagentParent() }, "parent");
    expect(Object.keys(next.parent.turns)).toEqual(["gp"]);
    expect(next.parent.turns.gp.subagents[0].childConversationId).toBeUndefined();
  });
});

describe("reduceSweep claims are exactly once", () => {
  it("leaves a pending entry alone when a later claim replaced the one being settled", () => {
    const first = reduceSweep(stranded(), CALLER, T0 + 2 * HOUR, THRESHOLD);
    const reclaimed = reduceSweep(first.state, CALLER, T0 + 4 * HOUR, THRESHOLD);

    const stale = reduceSavedForUpload(reclaimed.state, "c1", "g1", T0 + 2 * HOUR);
    expect(stale.c1.pending!.g1).toMatchObject({ attempts: 2, claimedAt: T0 + 4 * HOUR });

    const settled = reduceSavedForUpload(stale, "c1", "g1", T0 + 4 * HOUR);
    expect(settled.c1.pending).toBeUndefined();
  });

  it("restarts the retry clock on each re-claim, then gives up at the attempt cap", () => {
    const spy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const first = reduceSweep(stranded(), CALLER, T0 + 2 * HOUR, THRESHOLD);

    const retried = reduceSweep(first.state, CALLER, T0 + 4 * HOUR, THRESHOLD);
    expect(retried.claims.map((c) => c.generationId)).toEqual(["g1"]);
    expect(retried.state.c1.pending!.g1).toMatchObject({ attempts: 2, claimedAt: T0 + 4 * HOUR });

    const tooSoon = reduceSweep(retried.state, CALLER, T0 + 4 * HOUR + MINUTE, THRESHOLD);
    expect(tooSoon.claims).toEqual([]);
    expect(tooSoon.state.c1.turn_count).toBe(1);

    const last = reduceSweep(tooSoon.state, CALLER, T0 + 6 * HOUR, THRESHOLD);
    expect(last.state.c1.pending!.g1.attempts).toBe(MAX_UPLOAD_ATTEMPTS);

    const dropped = reduceSweep(last.state, CALLER, T0 + 8 * HOUR, THRESHOLD);
    expect(dropped.claims).toEqual([]);
    expect(dropped.state.c1.pending).toBeUndefined();
    expect(dropped.state.c1.turns).toEqual({});
    expect(spy).toHaveBeenCalledWith(
      `Dropping turn 1 of conversation c1 after ${MAX_UPLOAD_ATTEMPTS} failed upload attempts`,
    );
    spy.mockRestore();
  });
});

describe("late hooks for a finalized generation", () => {
  let spy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    spy = vi.spyOn(logger, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it("reopens the turn for a late response, then lets the real stop supersede it", () => {
    const swept = reduceSweep(stranded(), CALLER, T0 + 2 * HOUR, THRESHOLD);
    expect(swept.claims[0]).toMatchObject({ turnNum: 1 });
    expect(swept.claims[0].buffer.status).toBe("incomplete");
    expect(swept.state.c1.sweepFinalizedGenerations).toEqual(["g1"]);

    const answer = responseInput("g1", "the real answer");
    const late = reduceAfterAgentResponse(swept.state, answer, T0 + 3 * HOUR);
    expect(late.c1.turns.g1).toMatchObject({ turnNum: 1, finalText: "the real answer" });
    expect(late.c1.pending).toBeUndefined();
    expect(late.c1.sweepFinalizedGenerations).toEqual(["g1"]);
    expect(spy).toHaveBeenCalledWith(
      "Sweep recovered conversation c1 generation g1 too early; reopening it for a late afterAgentResponse",
    );

    const done = { ...stopInput("c1", "g1"), status: "completed" };
    const stopped = reduceStop(late, done, T0 + 3 * HOUR + MINUTE);
    expect(stopped.turnNum).toBe(1);
    expect(stopped.buffer?.status).toBe("completed");
    expect(stopped.buffer?.finalText).toBe("the real answer");
    expect(stopped.state.c1.pending?.g1).toMatchObject({ turnNum: 1, attempts: 1 });
    expect(stopped.state.c1.stopFinalizedGenerations).toEqual(["g1"]);
    expect(stopped.state.c1.sweepFinalizedGenerations).toBeUndefined();
    expect(stopped.state.c1.turns).toEqual({});
    expect(stopped.state.c1.turn_count).toBe(1);
  });

  it("lets a stop alone supersede the sweep when no other event arrives first", () => {
    const swept = reduceSweep(stranded(), CALLER, T0 + 2 * HOUR, THRESHOLD).state;
    const stopped = reduceStop(
      swept,
      { ...stopInput("c1", "g1"), status: "completed" },
      T0 + 3 * HOUR,
    );

    expect(stopped.turnNum).toBe(1);
    expect(stopped.buffer?.status).toBe("completed");
    expect(stopped.state.c1.sweepFinalizedGenerations).toBeUndefined();
  });

  it("leaves a turn the sweep never touched alone", () => {
    const state: TracingState = { c1: conversation([turn("g1", T0, { turnNum: 1 })]) };
    const stopped = reduceStop(state, stopInput("c1", "g1"), T0 + MINUTE).state;

    const second = reduceStop(stopped, stopInput("c1", "g1"), T0 + 2 * MINUTE);
    expect(second.buffer).toBeUndefined();
    expect(second.turnNum).toBe(0);
    expect(stopped.c1.pending?.g1).toMatchObject({ turnNum: 1 });
  });

  it("drops the event silently after a normal stop", () => {
    const state: TracingState = { c1: conversation([turn("g1", T0, { tracingMode: "full" })]) };
    const stopped = reduceStop(state, stopInput("c1", "g1"), T0 + MINUTE).state;
    expect(stopped.c1.sweepFinalizedGenerations).toBeUndefined();
    expect(stopped.c1.stopFinalizedGenerations).toEqual(["g1"]);

    expect(reducePostToolUse(stopped, toolInput("g1", "late"), T0 + 2 * MINUTE)).toBe(stopped);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("a generation is buffered or pending, never both", () => {
  function whereIsIt(state: TracingState, generationId: string): string[] {
    const conv = state.c1;
    const places: string[] = [];
    if (Object.hasOwn(conv.turns, generationId)) places.push("turns");
    if (conv.pending && Object.hasOwn(conv.pending, generationId)) places.push("pending");
    return places;
  }

  it("holds in one place at every step of a sweep the stop later supersedes", () => {
    const buffered: TracingState = { c1: conversation([turn("g1", T0, { tracingMode: "full" })]) };
    expect(whereIsIt(buffered, "g1")).toEqual(["turns"]);

    const swept = reduceSweep(buffered, CALLER, T0 + 2 * HOUR, THRESHOLD).state;
    expect(whereIsIt(swept, "g1")).toEqual(["pending"]);

    const settled = reduceSavedForUpload(swept, "c1", "g1", T0 + 2 * HOUR);
    expect(whereIsIt(settled, "g1")).toEqual(["turns"]);

    const stopped = reduceStop(settled, stopInput("c1", "g1"), T0 + 3 * HOUR).state;
    expect(whereIsIt(stopped, "g1")).toEqual(["pending"]);

    const done = reduceSavedForUpload(stopped, "c1", "g1", T0 + 3 * HOUR);
    expect(whereIsIt(done, "g1")).toEqual([]);
    expect(done.c1.turn_count).toBe(1);
  });

  it("counts a turn once even when a late event sends it back through the sweep", () => {
    const swept = reduceSweep(stranded(), CALLER, T0 + 2 * HOUR, THRESHOLD).state;
    const settled = reduceSavedForUpload(swept, "c1", "g1", T0 + 2 * HOUR);
    expect(settled.c1.turn_count).toBe(1);

    const late = reducePostToolUse(settled, toolInput("g1", "late"), T0 + 3 * HOUR);
    const reswept = reduceSweep(late, CALLER, T0 + 5 * HOUR, THRESHOLD);

    expect(reswept.claims.map((c) => c.generationId)).toEqual(["g1"]);
    expect(reswept.state.c1.turn_count).toBe(1);
    expect(whereIsIt(reswept.state, "g1")).toEqual(["pending"]);
  });
});

describe("headless cursor-agent run recovered by the sweep", () => {
  it("recovers as turn 1 a turn that no stop ever finalizes", () => {
    const live = replayHookLog(HEADLESS);
    expect(live.finalized).toEqual([]);
    expect(live.swept).toEqual([]);
    expect(live.finalState[HEADLESS_CONV].turns[HEADLESS_GEN].tools.length).toBe(HEADLESS_TOOLS);

    const { swept, finalState } = replayHookLog(HEADLESS, FINAL_SWEEP);
    expect(swept.length).toBe(1);
    expect(swept[0]).toMatchObject({ conversationId: HEADLESS_CONV, turnNum: 1 });
    expect(swept[0].buffer.status).toBe("incomplete");
    expect(finalState[HEADLESS_CONV].turns).toEqual({});
    expect(finalState[HEADLESS_CONV].turn_count).toBe(1);
  });

  it("builds a complete run tree from the recovered turn", async () => {
    const { client, callSpy } = mockClient();
    await sendTurn(callSpy, {
      buffer: recoveredBuffer(),
      conversationId: HEADLESS_CONV,
      turnNum: 1,
      project: "cursor",
    });

    const tree = await getAssumedTreeFromCalls(callSpy.mock.calls, client);
    const names = tree.nodes.map((n) => n.split(":")[0]);
    expect(names).toEqual(expect.arrayContaining(["Cursor Turn 1", "Read", "Grep", "Bash"]));

    const root = Object.entries(tree.data).find(([id]) => id.startsWith("Cursor Turn 1:"))![1];
    expect(root.error).toBe("incomplete");
  });
});

async function sweepAndDeliver(options: SweepOptions) {
  const { client, callSpy } = mockClient();
  const uploaded = await runSweep(options);
  vi.stubGlobal("fetch", callSpy);
  try {
    for (const args of launches.splice(0)) {
      const [sessionId, project] = args.slice(args.indexOf("engine-worker") + 2);
      await runEngineWorker(options.config, sessionId, project);
    }
  } finally {
    vi.unstubAllGlobals();
  }
  return { client, callSpy, uploaded };
}

describe("runSweep against the on-disk state file", { timeout: 60_000 }, () => {
  let dir: string;
  let stateFilePath: string;
  let config: Config;
  const savedPolicy = process.env.LANGSMITH_CURSOR_PRIVACY_FILE;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sweep-state-"));
    stateFilePath = join(dir, "langsmith_state.json");
    process.env.LANGSMITH_CURSOR_PRIVACY_FILE = join(dir, "absent-privacy.json");
    vi.stubEnv("TRACE_TO_LANGSMITH", "true");
    vi.stubEnv("LANGSMITH_CURSOR_API_KEY", "MOCK");
    vi.stubEnv("LANGSMITH_CURSOR_ENDPOINT", "http://127.0.0.1");
    config = testConfig(stateFilePath);
    saveState(stateFilePath, {
      c1: conversation([
        turn("g1", T0, {
          prompt: "recover me",
          tools: [tool("t1", "Read", T0, { path: "a.ts" })],
        }),
      ]),
    });
  });

  afterEach(() => {
    if (savedPolicy === undefined) delete process.env.LANGSMITH_CURSOR_PRIVACY_FILE;
    else process.env.LANGSMITH_CURSOR_PRIVACY_FILE = savedPolicy;
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("uploads a claimed turn once, under the same lock as the calling hook", async () => {
    const { client, callSpy, uploaded } = await sweepAndDeliver({
      config,
      conversationId: CALLER_INPUT.conversation_id,
      nowMs: T0 + 2 * HOUR,
      apply: (state) => ({ ...state, c2: conversation([turn("g2", T0 + 2 * HOUR)]) }),
    });

    expect(uploaded.map((c) => c.generationId)).toEqual(["g1"]);
    const after = loadState(stateFilePath);
    expect(after.c1.turn_count).toBe(1);
    expect(after.c1.pending).toBeUndefined();
    expect(Object.keys(after.c2.turns)).toEqual(["g2"]);

    const tree = await getAssumedTreeFromCalls(callSpy.mock.calls, client);
    const root = Object.entries(tree.data).find(([id]) => id.startsWith("Cursor Turn 1:"))![1];
    expect(JSON.stringify(root.inputs)).toContain("recover me");
    expect(JSON.stringify(root.inputs)).not.toContain(MUTED_TRACE_CONTENT);

    const second = await runSweep({
      config,
      conversationId: CALLER_INPUT.conversation_id,
      nowMs: T0 + 2 * HOUR + MINUTE,
    });
    expect(second).toEqual([]);
  });

  it("uploads a recovered turn to the project its own window was configured for", async () => {
    saveState(stateFilePath, {
      c1: conversation([
        turn("g1", T0, {
          tracingMode: "full",
          origin: { project: "the-turns-project", customMetadata: { cwd: "/repo/the-turn" } },
        }),
      ]),
    });
    const { callSpy } = await sweepAndDeliver({
      config: {
        ...config,
        project: "the-sweepers-project",
        customMetadata: { cwd: "/repo/sweep" },
      },
      conversationId: CALLER_INPUT.conversation_id,
      nowMs: T0 + 2 * HOUR,
    });

    const posted = callSpy.mock.calls
      .map(([, init]) => new TextDecoder().decode((init as RequestInit).body as Uint8Array))
      .filter((body) => body.startsWith("{"))
      .flatMap((body) => {
        const parsed = JSON.parse(body);
        return parsed.post ? [...parsed.post, ...(parsed.patch ?? [])] : [parsed];
      })
      .filter((run) => run.session_name);
    expect(posted.length).toBeGreaterThan(0);
    expect([...new Set(posted.map((run) => run.session_name))]).toEqual(["the-turns-project"]);
    expect([...new Set(posted.map((run) => run.extra.metadata.cwd))]).toEqual(["/repo/the-turn"]);
  });

  async function sweptTurnInputs(): Promise<string> {
    const { client, callSpy } = await sweepAndDeliver({
      config,
      conversationId: CALLER_INPUT.conversation_id,
      nowMs: T0 + 2 * HOUR,
    });
    const tree = await getAssumedTreeFromCalls(callSpy.mock.calls, client);
    const root = Object.entries(tree.data).find(([id]) => id.startsWith("Cursor Turn 1:"))![1];
    return JSON.stringify(root.inputs);
  }

  it("uploads a muted thread's recovered turn without content", async () => {
    writeFileSync(
      process.env.LANGSMITH_CURSOR_PRIVACY_FILE!,
      JSON.stringify({ threads: { c1: "metadata" } }),
    );

    const inputs = await sweptTurnInputs();
    expect(inputs).toContain(MUTED_TRACE_CONTENT);
    expect(inputs).not.toContain("recover me");
  });

  it("keeps a turn muted at launch muted even when the thread is not", async () => {
    saveState(stateFilePath, {
      c1: conversation([turn("g1", T0, { tracingMode: "metadata", prompt: "recover me" })]),
    });

    const inputs = await sweptTurnInputs();
    expect(inputs).toContain(MUTED_TRACE_CONTENT);
    expect(inputs).not.toContain("recover me");
  });
});

function recoveredBuffer(): TurnBuffer {
  const { swept } = replayHookLog(HEADLESS, FINAL_SWEEP);
  return { ...swept[0].buffer, tracingMode: "full" };
}

describe("run ids that survive a re-upload", () => {
  async function postedRunIds(buffer: TurnBuffer, turnNum: number): Promise<string[]> {
    const { client, callSpy } = mockClient();
    await sendTurn(callSpy, { buffer, conversationId: HEADLESS_CONV, turnNum, project: "cursor" });
    const tree = await getAssumedTreeFromCalls(callSpy.mock.calls, client);
    return Object.values(tree.data)
      .map((run) => run.id)
      .sort();
  }

  it("repeats a turn's ids on re-upload and never reuses them for another turn", async () => {
    const buffer = recoveredBuffer();
    const first = await postedRunIds(buffer, 1);

    expect(first.length).toBeGreaterThan(HEADLESS_TOOLS);
    expect(new Set(first).size).toBe(first.length);
    expect(await postedRunIds(buffer, 1)).toEqual(first);
    for (const id of first) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }

    const other = await postedRunIds({ ...buffer, generation_id: "another-generation" }, 2);
    expect(other.some((id) => first.includes(id))).toBe(false);
  });
});
