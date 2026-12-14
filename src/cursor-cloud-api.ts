import {
  CURSOR_API_PATHS,
  CURSOR_API_TIMEOUT_MS,
  CURSOR_API_URL,
  CURSOR_MESSAGE_TYPES,
  CURSOR_RUN_STOP_STATUSES,
} from "./constants.js";
import type { CloudTurnDetails, UsageFields } from "./models/types.js";
import type {
  CursorAgentMessage,
  CursorConversationResponse,
  CursorRunsResponse,
  CursorRunUsage,
  CursorUsageResponse,
} from "./models/cursor-cloud-api.js";

async function getJson<T>(path: string, apiKey: string): Promise<T> {
  const res = await fetch(`${CURSOR_API_URL}${path}`, {
    headers: { authorization: `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}` },
    signal: AbortSignal.timeout(CURSOR_API_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Cursor API returned ${res.status} for ${path}`);
  return (await res.json()) as T;
}

function toUsage(usage: CursorRunUsage): UsageFields {
  const cache_read_tokens = usage.cacheReadTokens ?? 0;
  const cache_write_tokens = usage.cacheWriteTokens ?? 0;
  return {
    input_tokens: (usage.inputTokens ?? 0) + cache_read_tokens + cache_write_tokens,
    output_tokens: usage.outputTokens ?? 0,
    cache_read_tokens,
    cache_write_tokens,
  };
}

function exchange(messages: CursorAgentMessage[], turnIndex: number): CloudTurnDetails {
  const starts = messages.flatMap((m, i) => (m.type === CURSOR_MESSAGE_TYPES.user ? [i] : []));
  const start = starts[turnIndex];
  if (start === undefined) return {};
  const replies = messages
    .slice(start + 1, starts[turnIndex + 1])
    .filter((m) => m.type === CURSOR_MESSAGE_TYPES.assistant);
  return { prompt: messages[start].text, reply: replies.at(-1)?.text };
}

export async function cloudTurnDetails(
  agentId: string,
  runId: string,
  apiKey: string,
): Promise<CloudTurnDetails> {
  const id = encodeURIComponent(agentId);
  const [runs, conversation, usage] = await Promise.all([
    getJson<CursorRunsResponse>(CURSOR_API_PATHS.runs(id), apiKey),
    getJson<CursorConversationResponse>(CURSOR_API_PATHS.conversation(id), apiKey),
    getJson<CursorUsageResponse>(CURSOR_API_PATHS.usage(id), apiKey),
  ]);
  const ordered = [...(runs.items ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const turnIndex = ordered.findIndex((run) => run.id === runId);
  const runUsage = usage.runs?.find((run) => run.id === runId)?.usage;
  const status = CURSOR_RUN_STOP_STATUSES[ordered[turnIndex]?.status?.toUpperCase() ?? ""];
  return {
    ...(turnIndex < 0 ? {} : exchange(conversation.messages ?? [], turnIndex)),
    ...(runUsage === undefined ? {} : { usage: toUsage(runUsage) }),
    ...(status === undefined ? {} : { status }),
  };
}
