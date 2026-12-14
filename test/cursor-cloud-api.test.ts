import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudTurnDetails } from "../src/cursor-cloud-api.js";

afterEach(() => vi.unstubAllGlobals());

describe("Cursor cloud agent API", () => {
  it("reads a run's prompt, reply and usage, adding cache to input since the API reports it apart", async () => {
    const responses: Record<string, unknown> = {
      "/v1/agents/bc-1/runs": {
        items: [
          { id: "run-b", createdAt: "2026-11-20T10:05:00Z", status: "CANCELLED" },
          { id: "run-a", createdAt: "2026-11-20T10:00:00Z" },
        ],
      },
      "/v0/agents/bc-1/conversation": {
        messages: [
          { type: "user_message", text: "first" },
          { type: "assistant_message", text: "working" },
          { type: "assistant_message", text: "first done" },
          { type: "user_message", text: "second" },
          { type: "assistant_message", text: "on it" },
          { type: "assistant_message", text: "second done" },
        ],
      },
      "/v1/agents/bc-1/usage": {
        runs: [
          {
            id: "run-b",
            usage: {
              inputTokens: 265,
              outputTokens: 259,
              cacheReadTokens: 60_160,
              cacheWriteTokens: 1_000,
            },
          },
        ],
      },
    };
    vi.stubGlobal("fetch", async (url: string) => {
      const body = responses[new URL(url).pathname];
      return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
    });

    expect(await cloudTurnDetails("bc-1", "run-b", "key")).toEqual({
      prompt: "second",
      reply: "second done",
      status: "aborted",
      usage: {
        input_tokens: 61_425,
        output_tokens: 259,
        cache_read_tokens: 60_160,
        cache_write_tokens: 1_000,
      },
    });
  });
});
