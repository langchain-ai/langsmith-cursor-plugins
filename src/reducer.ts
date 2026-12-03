/**
 * Pure state reducers — one per hook event, mapping (state, input, timestamp) to
 * next state. The only side effect is a log line, so still fully unit-testable.
 */

import type {
  TracingState,
  TurnMode,
  ConversationState,
  TurnBuffer,
  ToolEvent,
  SubagentEvent,
  BeforeSubmitPromptInput,
  PostToolUseInput,
  PostToolUseFailureInput,
  AfterAgentResponseInput,
  AfterAgentThoughtInput,
  SubagentStartInput,
  SubagentStopInput,
  StopInput,
  SweepClaim,
  TurnOrigin,
} from "./models/types.js";
import {
  deleteOwnEntry,
  getConversationState,
  newTurnBuffer,
  nextTurnNum,
  ownEntry,
  pruneOldConversations,
  setOwnEntry,
} from "./state.js";
import {
  EMPTY_TOOL_ID_PREFIX,
  MAX_UPLOAD_ATTEMPTS,
  SUBAGENT_WINDOW_SLACK_MS,
} from "./constants.js";
import { warn } from "./logger.js";
import { extractMcpError, parseToolOutput, preferModel } from "./normalize.js";
import type { SubagentToolCall } from "./models/normalize.js";
import type {
  ConversationSweep,
  ResolvedSubagent,
  StopResult,
  SweepResult,
} from "./models/reducer.js";

function touch(conv: { updated: string }, nowMs: number = Date.now()): void {
  conv.updated = new Date(nowMs).toISOString();
}

function forgetSweptTurn(conv: ConversationState, generationId: string): void {
  if (!conv.sweepFinalizedGenerations) return;
  const stillSwept = conv.sweepFinalizedGenerations.filter((id) => id !== generationId);
  if (stillSwept.length) conv.sweepFinalizedGenerations = stillSwept;
  else delete conv.sweepFinalizedGenerations;
}

function dropPendingUpload(conv: ConversationState, generationId: string): void {
  if (!conv.pending) return;
  deleteOwnEntry(conv.pending, generationId);
  if (Object.keys(conv.pending).length === 0) delete conv.pending;
}

function reopenSweptTurn(conv: ConversationState, generationId: string): boolean {
  const entry = ownEntry(conv.pending, generationId);
  if (!entry || !conv.sweepFinalizedGenerations?.includes(generationId)) return false;
  setOwnEntry(conv.turns, generationId, entry.buffer);
  dropPendingUpload(conv, generationId);
  return true;
}

function acceptLateEvent(
  conv: ConversationState,
  conversationId: string,
  input: { hook_event_name: string; generation_id: string },
): boolean {
  const gen = input.generation_id;
  if (conv.completedOffGenerations?.includes(gen)) return false;
  if (conv.stopFinalizedGenerations?.includes(gen)) return false;
  if (!conv.sweepFinalizedGenerations?.includes(gen)) return true;
  if (ownEntry(conv.turns, gen)) return true;
  if (!reopenSweptTurn(conv, gen)) return false;
  warn(
    `Sweep recovered conversation ${conversationId} generation ${gen} too early; reopening it for a late ${input.hook_event_name}`,
  );
  return true;
}

function openTurn(conv: ConversationState, generationId: string, nowMs: number): TurnBuffer {
  return (
    ownEntry(conv.turns, generationId) ?? newTurnBuffer(generationId, nowMs, nextTurnNum(conv))
  );
}

function toolUseId(turn: TurnBuffer, input: PostToolUseInput | PostToolUseFailureInput): string {
  return input.tool_use_id || `${EMPTY_TOOL_ID_PREFIX}${turn.generation_id}-${turn.tools.length}`;
}

/** Pick the in-progress turn with the largest startMs (the active turn). */
function latestTurn(turns: Record<string, TurnBuffer>): TurnBuffer | undefined {
  let best: TurnBuffer | undefined;
  for (const candidate of Object.values(turns)) {
    if (!best || candidate.startMs > best.startMs) best = candidate;
  }
  return best;
}

export function reduceBeforeSubmitPrompt(
  state: TracingState,
  input: BeforeSubmitPromptInput,
  nowMs: number,
  mode: TurnMode = "full",
  origin?: TurnOrigin,
): TracingState {
  const conv = getConversationState(state, input.conversation_id);
  if (!acceptLateEvent(conv, input.conversation_id, input)) return state;
  // Duplicate delivery must not change a running generation or its snapshot.
  if (ownEntry(conv.turns, input.generation_id)) return state;
  const turn = newTurnBuffer(input.generation_id, nowMs, nextTurnNum(conv));
  turn.tracingMode = mode;
  turn.origin = origin;
  turn.prompt = mode === "off" ? undefined : input.prompt;
  turn.model = input.model;
  setOwnEntry(conv.turns, input.generation_id, turn);
  touch(conv);
  return pruneOldConversations({ ...state, [input.conversation_id]: conv }, nowMs);
}

export function reducePostToolUse(
  state: TracingState,
  input: PostToolUseInput,
  nowMs: number,
): TracingState {
  const conv = getConversationState(state, input.conversation_id);
  if (!acceptLateEvent(conv, input.conversation_id, input)) return state;
  if (input.parent_tool_call_id) conv.parentToolCallId = input.parent_tool_call_id;
  const turn = openTurn(conv, input.generation_id, nowMs);
  turn.model = preferModel(turn.model, input.model);
  const output = parseToolOutput(input.tool_output);
  turn.tools.push({
    tool_use_id: toolUseId(turn, input),
    name: input.tool_name,
    input: input.tool_input ?? {},
    output,
    // Cursor never fires postToolUseFailure for MCP tools; a failed MCP call
    // arrives here with isError in the output. Flag it so the run is an error.
    error: extractMcpError(input.tool_name, output),
    duration: input.duration,
    endMs: nowMs,
    workspace_root: input.workspace_roots?.[0],
  });
  setOwnEntry(conv.turns, input.generation_id, turn);
  touch(conv);
  return { ...state, [input.conversation_id]: conv };
}

export function reducePostToolUseFailure(
  state: TracingState,
  input: PostToolUseFailureInput,
  nowMs: number,
): TracingState {
  const conv = getConversationState(state, input.conversation_id);
  if (!acceptLateEvent(conv, input.conversation_id, input)) return state;
  if (input.parent_tool_call_id) conv.parentToolCallId = input.parent_tool_call_id;
  const turn = openTurn(conv, input.generation_id, nowMs);
  turn.model = preferModel(turn.model, input.model);
  turn.tools.push({
    tool_use_id: toolUseId(turn, input),
    name: input.tool_name,
    input: input.tool_input ?? {},
    error: input.error_message,
    failure_type: input.failure_type,
    duration: input.duration,
    endMs: nowMs,
    workspace_root: input.workspace_roots?.[0],
  });
  setOwnEntry(conv.turns, input.generation_id, turn);
  touch(conv);
  return { ...state, [input.conversation_id]: conv };
}

export function reduceAfterAgentResponse(
  state: TracingState,
  input: AfterAgentResponseInput,
  nowMs: number,
): TracingState {
  const conv = getConversationState(state, input.conversation_id);
  if (!acceptLateEvent(conv, input.conversation_id, input)) return state;
  const turn = openTurn(conv, input.generation_id, nowMs);
  turn.finalText = input.text;
  turn.finalTextArrivedMs = nowMs;
  turn.model = preferModel(turn.model, input.model);
  turn.usage = {
    input_tokens: input.input_tokens,
    output_tokens: input.output_tokens,
    cache_read_tokens: input.cache_read_tokens,
    cache_write_tokens: input.cache_write_tokens,
  };
  setOwnEntry(conv.turns, input.generation_id, turn);
  touch(conv);
  return { ...state, [input.conversation_id]: conv };
}

export function reduceAfterAgentThought(
  state: TracingState,
  input: AfterAgentThoughtInput,
): TracingState {
  const conv = getConversationState(state, input.conversation_id);
  const turn = ownEntry(conv.turns, input.generation_id);
  if (!turn || !input.text) return state;
  turn.thoughts.push({ text: input.text, duration_ms: input.duration_ms });
  touch(conv);
  return { ...state, [input.conversation_id]: conv };
}

/** Resolve privacy evidence only; never change the existing latest-turn parentage. */
function subagentLaunchMode(
  conv: ConversationState,
  input: SubagentStartInput,
): "full" | "metadata" {
  const candidates = Object.values(conv.turns);
  // Captured Cursor launches often repeat the conversation ID as generation_id.
  // Only a distinct, actually buffered generation is explicit ownership evidence.
  const generation = ![
    input.conversation_id,
    input.parent_conversation_id,
    input.session_id,
  ].includes(input.generation_id)
    ? ownEntry(conv.turns, input.generation_id)
    : undefined;
  const linked = input.tool_call_id
    ? candidates.filter((t) => t.tools.some((tool) => tool.tool_use_id === input.tool_call_id))
    : [];
  const proven = generation ? [generation, ...linked] : linked;
  const possible = proven.length ? proven : candidates;
  return possible.length > 0 && possible.every((t) => t.tracingMode === "full")
    ? "full"
    : "metadata";
}

export function reduceSubagentStart(
  state: TracingState,
  input: SubagentStartInput,
  nowMs: number,
): TracingState {
  const parentConv = input.parent_conversation_id ?? input.conversation_id;
  const conv = getConversationState(state, parentConv);
  if (!acceptLateEvent(conv, parentConv, input)) return state;
  const tracingMode = subagentLaunchMode(conv, input);
  const turn =
    latestTurn(conv.turns) ?? newTurnBuffer(input.generation_id, nowMs, nextTurnNum(conv));
  turn.subagents.push({
    tracingMode,
    subagent_id: input.subagent_id,
    subagent_type: input.subagent_type,
    task: input.task,
    model: input.subagent_model ?? input.model,
    is_parallel_worker: input.is_parallel_worker,
    startMs: nowMs,
  });
  setOwnEntry(conv.turns, turn.generation_id, turn);
  touch(conv);
  return { ...state, [parentConv]: conv };
}

/** Flatten and time-order every buffered tool event across a conversation. */
function collectTools(conv: ConversationState): ToolEvent[] {
  const tools: ToolEvent[] = [];
  for (const turn of Object.values(conv.turns)) tools.push(...turn.tools);
  return tools.sort((a, b) => a.endMs - b.endMs);
}

function childOfLaunch(state: TracingState, subagentId: string): string | undefined {
  const children = Object.keys(state).filter(
    (id) => ownEntry(state, id)?.parentToolCallId === subagentId,
  );
  return children.length === 1 ? children[0] : undefined;
}

function quarantineUnlinkedThreads(
  state: TracingState,
  parentConv: string,
  startMs: number,
  nowMs: number,
): void {
  const from = startMs - SUBAGENT_WINDOW_SLACK_MS;
  const to = nowMs + SUBAGENT_WINDOW_SLACK_MS;
  for (const [convId, conv] of Object.entries(state)) {
    if (convId === parentConv || conv.turn_count !== 0) continue;
    if (Object.values(conv.turns).some((t) => t.tracingMode !== undefined)) continue;
    if (collectTools(conv).some((t) => t.endMs >= from && t.endMs <= to))
      conv.unlinkedSubagent = true;
  }
}

/** Synthetic ToolEvent from a transcript tool call, spread across the window. */
function transcriptToolEvent(
  call: SubagentToolCall,
  index: number,
  count: number,
  startMs: number,
  endMs: number,
): ToolEvent {
  const span = Math.max(0, endMs - startMs);
  const slice = count > 0 ? span / count : 0;
  const end = Math.round(startMs + slice * (index + 1));
  return {
    tool_use_id: `subagent-tool-${index}`,
    name: call.name,
    input: call.input,
    duration: slice,
    endMs: end,
  };
}

export function reduceSubagentStop(
  state: TracingState,
  input: SubagentStopInput,
  nowMs: number,
  resolved?: ResolvedSubagent,
): TracingState {
  const parentConv = input.parent_conversation_id ?? input.conversation_id;
  const conv = getConversationState(state, parentConv);

  let target: SubagentEvent | undefined;
  for (const turn of Object.values(conv.turns)) {
    const sub = turn.subagents.find((s) => s.subagent_id === input.subagent_id && s.endMs == null);
    if (sub) {
      target = sub;
      break;
    }
  }

  if (!target) {
    touch(conv);
    return { ...state, [parentConv]: conv };
  }

  target.status = input.status;
  target.duration_ms = input.duration_ms;
  target.description = input.description;
  target.message_count = input.message_count;
  target.tool_call_count = input.tool_call_count;
  target.loop_count = input.loop_count;
  target.endMs = nowMs;
  if (resolved?.resultText) target.resultText = resolved.resultText;

  let next: TracingState = { ...state, [parentConv]: conv };

  // Prefer the child conversation's rich (input+output+duration) buffered tools.
  const resolvedChild = input.child_conversation_id ?? childOfLaunch(next, input.subagent_id);
  const childConv = resolvedChild === parentConv ? undefined : resolvedChild;
  if (childConv) target.childConversationId = childConv;
  if (!resolvedChild) quarantineUnlinkedThreads(next, parentConv, target.startMs, nowMs);
  const child = childConv ? ownEntry(next, childConv) : undefined;
  if (childConv && child) {
    target.tools = collectTools(child);
    if (Object.keys({ ...child.pending, ...child.queued }).length > 0) {
      next = { ...next, [childConv]: { ...child, turns: {} } };
    } else {
      const { [childConv]: _consumed, ...rest } = next;
      next = rest;
    }
  } else if (resolved?.toolCalls?.length) {
    // Fallback: transcript tool calls (inputs only, synthesized timing).
    const calls = resolved.toolCalls;
    target.tools = calls.map((c, i) =>
      transcriptToolEvent(c, i, calls.length, target.startMs, nowMs),
    );
  }

  touch(conv);
  return next;
}

export function reduceStop(state: TracingState, input: StopInput, nowMs: number): StopResult {
  const conv = getConversationState(state, input.conversation_id);
  if (!ownEntry(conv.turns, input.generation_id)) reopenSweptTurn(conv, input.generation_id);
  const turn = ownEntry(conv.turns, input.generation_id);
  if (!turn) {
    return { state, turnNum: 0 };
  }
  const alreadyCountedBySweep =
    conv.sweepFinalizedGenerations?.includes(input.generation_id) ?? false;

  // stop carries the authoritative final usage + status.
  turn.usage = {
    input_tokens: input.input_tokens,
    output_tokens: input.output_tokens,
    cache_read_tokens: input.cache_read_tokens,
    cache_write_tokens: input.cache_write_tokens,
  };
  turn.status = input.status;
  turn.model = preferModel(turn.model, input.model);

  turn.turnNum ??= nextTurnNum(conv);
  const turnNum = turn.turnNum;
  if (turn.tracingMode === "off") {
    (conv.completedOffGenerations ??= []).push(input.generation_id);
  } else {
    (conv.stopFinalizedGenerations ??= []).push(input.generation_id);
    const pending = (conv.pending ??= {});
    setOwnEntry(pending, input.generation_id, {
      buffer: turn,
      turnNum,
      claimedAt: nowMs,
      attempts: 1,
    });
  }
  forgetSweptTurn(conv, input.generation_id);
  delete turn.sweptAtMs;
  deleteOwnEntry(conv.turns, input.generation_id);
  if (!alreadyCountedBySweep) conv.turn_count += 1;
  touch(conv, nowMs);

  const nextState = pruneOldConversations({ ...state, [input.conversation_id]: conv }, nowMs);
  return { state: nextState, buffer: turn, turnNum };
}

export function reduceSavedForUpload(
  state: TracingState,
  conversationId: string,
  generationId: string,
  claimedAt: number,
): TracingState {
  const conv = ownEntry(state, conversationId);
  const entry = ownEntry(conv?.pending, generationId);
  if (!conv || !entry || entry.claimedAt !== claimedAt) return state;
  dropPendingUpload(conv, generationId);
  if (conv.sweepFinalizedGenerations?.includes(generationId)) {
    entry.buffer.sweptAtMs = entry.claimedAt;
    setOwnEntry(conv.turns, generationId, entry.buffer);
  }
  return { ...state, [conversationId]: conv };
}

function lastActivityMs(turn: TurnBuffer): number {
  return Math.max(
    turn.startMs,
    turn.finalTextArrivedMs ?? turn.startMs,
    ...turn.tools.map((t) => t.endMs),
    ...turn.subagents.map((s) => s.endMs ?? s.startMs),
  );
}

function hasOpenSubagent(turn: TurnBuffer): boolean {
  return turn.subagents.some((s) => s.endMs == null);
}

function allBuffers(conv: ConversationState): TurnBuffer[] {
  const pending = Object.values(conv.pending ?? {}).map((entry) => entry.buffer);
  return [...Object.values(conv.turns), ...pending];
}

function threadsRunningASubagent(state: TracingState): Set<string> {
  const threads = new Set<string>();
  for (const conv of Object.values(state)) {
    const open = allBuffers(conv)
      .flatMap((turn) => turn.subagents)
      .filter((s) => s.endMs == null);
    for (const { subagent_id } of open) {
      const child = childOfLaunch(state, subagent_id);
      if (child) threads.add(child);
    }
  }
  return threads;
}

function retryPendingUploads(
  conv: ConversationState,
  conversationId: string,
  cutoff: number,
  nowMs: number,
): ConversationSweep {
  const claims: SweepClaim[] = [];
  let changed = false;

  for (const [generationId, entry] of Object.entries(conv.pending ?? {})) {
    if (entry.claimedAt > cutoff) continue;
    changed = true;
    if (entry.attempts >= MAX_UPLOAD_ATTEMPTS) {
      dropPendingUpload(conv, generationId);
      warn(
        `Dropping turn ${entry.turnNum} of conversation ${conversationId} after ${entry.attempts} failed upload attempts`,
      );
      continue;
    }
    entry.attempts += 1;
    entry.claimedAt = nowMs;
    claims.push({
      conversationId,
      generationId,
      buffer: entry.buffer,
      turnNum: entry.turnNum,
      claimedAt: nowMs,
    });
  }

  return { claims, changed };
}

function claimIdleTurns(
  conv: ConversationState,
  conversationId: string,
  cutoff: number,
  nowMs: number,
): ConversationSweep {
  const claims: SweepClaim[] = [];
  let changed = false;

  for (const [generationId, turn] of Object.entries(conv.turns)) {
    if (hasOpenSubagent(turn)) continue;
    const lastMs = lastActivityMs(turn);
    const recoveredAt = turn.sweptAtMs;

    if (recoveredAt != null && lastMs <= recoveredAt) {
      if (recoveredAt > cutoff) continue;
      deleteOwnEntry(conv.turns, generationId);
      changed = true;
      continue;
    }
    if (lastMs > cutoff) continue;

    changed = true;
    deleteOwnEntry(conv.turns, generationId);
    if (conv.unlinkedSubagent && turn.tracingMode === undefined) continue;
    if (turn.tracingMode === "off") {
      (conv.completedOffGenerations ??= []).push(generationId);
      continue;
    }

    turn.turnNum ??= nextTurnNum(conv);
    const swept = (conv.sweepFinalizedGenerations ??= []);
    if (!swept.includes(generationId)) {
      swept.push(generationId);
      conv.turn_count += 1;
    }
    turn.status ??= "incomplete";
    const pending = (conv.pending ??= {});
    setOwnEntry(pending, generationId, {
      buffer: turn,
      turnNum: turn.turnNum,
      claimedAt: nowMs,
      attempts: 1,
    });
    claims.push({
      conversationId,
      generationId,
      buffer: turn,
      turnNum: turn.turnNum,
      claimedAt: nowMs,
    });
  }

  return { claims, changed };
}

export function reduceSweep(
  state: TracingState,
  callerConversationId: string,
  nowMs: number,
  thresholdMs: number,
): SweepResult {
  const claims: SweepClaim[] = [];
  const cutoff = nowMs - thresholdMs;
  const subagentThreads = threadsRunningASubagent(state);

  for (const [conversationId, conv] of Object.entries(state)) {
    if (conversationId === callerConversationId) continue;
    if (subagentThreads.has(conversationId)) continue;

    const retried = retryPendingUploads(conv, conversationId, cutoff, nowMs);
    const claimed = claimIdleTurns(conv, conversationId, cutoff, nowMs);
    claims.push(...retried.claims, ...claimed.claims);
    if (retried.changed || claimed.changed) touch(conv, nowMs);
  }

  return { state: { ...state }, claims };
}

export function reduceCloudRunId(
  state: TracingState,
  conversationId: string,
  generationId: string,
  runId: string,
): TracingState {
  const conv = getConversationState(state, conversationId);
  if (ownEntry(conv.cloudRunIds, generationId) === runId) return state;
  setOwnEntry((conv.cloudRunIds ??= {}), generationId, runId);
  const provisional = ownEntry(conv.turns, generationId);
  if (provisional) {
    delete conv.turns[generationId];
    const turn = ownEntry(conv.turns, runId);
    if (turn) {
      turn.tools.unshift(...provisional.tools);
      turn.thoughts.unshift(...provisional.thoughts);
      turn.subagents.unshift(...provisional.subagents);
      turn.startMs = Math.min(turn.startMs, provisional.startMs);
      turn.finalText ??= provisional.finalText;
      turn.finalTextArrivedMs ??= provisional.finalTextArrivedMs;
      turn.usage ??= provisional.usage;
    } else setOwnEntry(conv.turns, runId, { ...provisional, generation_id: runId });
  }
  return { ...state, [conversationId]: conv };
}
