/**
 * subagentStop hook — finalizes a buffered subagent with status + duration.
 */

import { readStdin } from "../utils/stdin.js";
import { initHook } from "../utils/hook-init.js";
import { atomicUpdateState } from "../state.js";
import { reduceSubagentStop } from "../reducer.js";
import { resolveSubagentTranscript } from "../subagent-transcript.js";
import { debug } from "../logger.js";
import type { SubagentStopInput } from "../models/types.js";

export async function run(): Promise<void> {
  const input = await readStdin<SubagentStopInput>();
  const config = initHook(input.workspace_roots?.[0]);
  if (!config) return;

  debug(`subagentStop ${input.subagent_type} (${input.subagent_id})`);

  // Best-effort: recover the subagent's tool calls and final answer from its own transcript.
  const resolved = resolveSubagentTranscript(input.transcript_path, input.child_conversation_id);
  if (resolved) {
    debug(
      `resolved subagent transcript: child=${resolved.childConversationId}, ${resolved.toolCalls.length} tool call(s)`,
    );
  }

  await atomicUpdateState(config.stateFilePath, (s) =>
    reduceSubagentStop(s, input, Date.now(), resolved),
  );
}
