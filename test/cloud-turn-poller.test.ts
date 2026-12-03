import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/constants.js", async (original) => ({
  ...(await original<typeof import("../src/constants.js")>()),
  CLOUD_POLL_MS: 20,
  CLOUD_TURN_GRACE_MS: 100,
  CLOUD_METADATA_TIMEOUT_MS: 50,
}));

import { readCloudMetadata } from "../src/cloud-agent.js";
import { CLOUD_METADATA_PATHS } from "../src/constants.js";
import { startCloudTurnPoller } from "../src/cloud-turn-poller.js";
import type { OpenCloudTurn, StopInput, TurnBuffer } from "../src/models/types.js";
import { fakeCloudAgent } from "./utils/cloud-agent.js";
import { until } from "./utils/engine.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function openTurn(fields: Partial<TurnBuffer> = {}): OpenCloudTurn {
  return {
    workspace: "/repo-b",
    conversationId: "c1",
    buffer: {
      generation_id: "run-1",
      startMs: 0,
      tools: [],
      thoughts: [],
      subagents: [],
      ...fields,
    },
  };
}

function startPoller(open: OpenCloudTurn[]) {
  const sent: StopInput[] = [];
  const stop = startCloudTurnPoller(
    () => open.filter((turn) => !sent.some((s) => s.generation_id === turn.buffer.generation_id)),
    async (input) => {
      sent.push(input);
    },
  );
  return { sent, stop };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("cloud turn poller", () => {
  it.each([500, 429])(
    "closes an ended turn after a grace period, but not while the metadata API answers %i",
    async (failStatus) => {
      const agent = await fakeCloudAgent({
        "agent/id": "bc-1",
        "turn/id": "run-1",
      });
      agent.failStatus = failStatus;
      vi.stubEnv("CURSOR_AGENT_SOCKET", agent.socketPath);
      vi.stubEnv("LANGSMITH_CURSOR_CLOUD_API_KEY", "");
      const { sent, stop } = startPoller([openTurn({ model: "m" })]);
      let endedAfter = 0;

      await wait(100);
      agent.failing = true;
      await wait(300);
      expect(sent).toEqual([]);

      agent.failing = false;
      agent.metadata["turn/id"] = undefined;
      endedAfter = Date.now();
      await wait(40);
      expect(sent).toEqual([]);
      expect(await until(() => sent.length > 0, 1000)).toBe(true);
      stop();
      await agent.close();
      expect(sent).toEqual([
        expect.objectContaining({
          hook_event_name: "stop",
          conversation_id: "c1",
          generation_id: "run-1",
          model: "m",
          workspace_roots: ["/repo-b"],
        }),
      ]);
      expect(sent[0].cloud_turn_ended_ms).toBeLessThan(endedAfter + 100);
    },
  );

  it("leaves the metadata API alone while no cloud turn is open", async () => {
    const agent = await fakeCloudAgent({ "turn/id": "run-1" });
    vi.stubEnv("CURSOR_AGENT_SOCKET", agent.socketPath);
    const { stop } = startPoller([]);

    await wait(200);
    stop();
    await agent.close();
    expect(agent.requests).toBe(0);
  });

  it("closes a turn that ended before the poller ever saw it running", async () => {
    const agent = await fakeCloudAgent({ "turn/id": "run-2" });
    vi.stubEnv("CURSOR_AGENT_SOCKET", agent.socketPath);
    vi.stubEnv("LANGSMITH_CURSOR_CLOUD_API_KEY", "");
    const { sent, stop } = startPoller([openTurn({ usage: { input_tokens: 42 } })]);

    expect(await until(() => sent.length > 0, 1000)).toBe(true);
    stop();
    await agent.close();
    expect(sent).toEqual([expect.objectContaining({ generation_id: "run-1", input_tokens: 42 })]);
  });

  it("waits for Cursor's API to report a turn's usage before closing it", async () => {
    const agent = await fakeCloudAgent({ "agent/id": "bc-1" });
    vi.stubEnv("CURSOR_AGENT_SOCKET", agent.socketPath);
    vi.stubEnv("LANGSMITH_CURSOR_CLOUD_API_KEY", "key");
    const usage: {
      runs: Array<{ id: string; usage: { inputTokens: number } }>;
    } = { runs: [] };
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname;
      const body = path.endsWith("/runs")
        ? { items: [{ id: "run-1", createdAt: "2026-11-20T00:00:00Z" }] }
        : path.endsWith("/usage")
          ? usage
          : { messages: [] };
      return new Response(JSON.stringify(body));
    });
    const { sent, stop } = startPoller([openTurn()]);

    await wait(300);
    expect(sent).toEqual([]);

    usage.runs = [{ id: "run-1", usage: { inputTokens: 42 } }];
    expect(await until(() => sent.length > 0, 1000)).toBe(true);
    stop();
    await agent.close();
    expect(sent).toEqual([expect.objectContaining({ generation_id: "run-1", input_tokens: 42 })]);
  });

  it("closes a turn with tracing off without asking Cursor's API for its prompt", async () => {
    const agent = await fakeCloudAgent({ "agent/id": "bc-1" });
    vi.stubEnv("CURSOR_AGENT_SOCKET", agent.socketPath);
    vi.stubEnv("LANGSMITH_CURSOR_CLOUD_API_KEY", "key");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { sent, stop } = startPoller([openTurn({ tracingMode: "off" })]);

    expect(await until(() => sent.length > 0, 1000)).toBe(true);
    stop();
    await agent.close();
    expect(fetch).not.toHaveBeenCalled();
    expect(sent[0]).not.toHaveProperty("cloud_prompt");
  });

  it("gives up on a metadata read that stalls after its headers", async () => {
    const agent = await fakeCloudAgent({ "turn/id": "run-1" });
    vi.stubEnv("CURSOR_AGENT_SOCKET", agent.socketPath);
    agent.stalling = true;
    const timedOut = wait(1000).then(() => "hung");

    expect(
      await Promise.race([readCloudMetadata(CLOUD_METADATA_PATHS.turnId), timedOut]),
    ).toBeUndefined();
    agent.stalling = false;
    await agent.close();
  });
});
