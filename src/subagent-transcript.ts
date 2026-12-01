/**
 * Read the subagent's own `subagents/<child id>.jsonl` to recover its tool calls
 * and final answer. Best-effort; never throws.
 */

import { dirname, join } from "node:path";
import { CONVERSATION_ID } from "./constants.js";
import { parseSubagentTranscript } from "./normalize.js";
import { readLines } from "./utils/files.js";
import type { ResolvedSubagentTranscript } from "./models/subagent-transcript.js";

function* readJsonl(path: string): Generator<unknown> {
  for (const line of readLines(path)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      yield JSON.parse(trimmed);
    } catch {
      /* skip malformed line */
    }
  }
}

/** Parse the transcript Cursor wrote for the named child conversation, if any. */
export function resolveSubagentTranscript(
  parentTranscriptPath: string | null | undefined,
  childConversationId: string | undefined,
): ResolvedSubagentTranscript | undefined {
  if (!parentTranscriptPath || !childConversationId) return undefined;
  if (!CONVERSATION_ID.test(childConversationId)) return undefined;
  try {
    const dir = join(dirname(parentTranscriptPath), "subagents");
    const rows = [...readJsonl(join(dir, `${childConversationId}.jsonl`))];
    const { toolCalls, resultText } = parseSubagentTranscript(rows);
    return { childConversationId, toolCalls, resultText };
  } catch {
    return undefined;
  }
}
