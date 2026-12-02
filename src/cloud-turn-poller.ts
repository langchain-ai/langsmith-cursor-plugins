import { isCloudRunId, lookupCloudTurn, readCloudMetadata } from "./cloud-agent.js";
import {
  CLOUD_API_WAIT_MS,
  CLOUD_METADATA_PATHS,
  CLOUD_POLL_MS,
  CLOUD_TURN_GRACE_MS,
  CURSOR_API_KEY_ENV_KEY,
  NOTE_EVENTS,
} from "./constants.js";
import { cloudTurnDetails } from "./cursor-cloud-api.js";
import { debug, warn } from "./logger.js";
import type { BuilderState } from "./models/tracer-builder.js";
import type { CloudTurnDetails, OpenCloudTurn, StopInput } from "./models/types.js";

export function openCloudTurns(states: Map<string, BuilderState>): OpenCloudTurn[] {
  return [...states].flatMap(([workspace, { tracing }]) =>
    Object.entries(tracing).flatMap(([conversationId, conversation]) =>
      Object.values(conversation.turns)
        .filter((buffer) => isCloudRunId(buffer.generation_id) && buffer.sweptAtMs === undefined)
        .map((buffer) => ({ workspace, conversationId, buffer })),
    ),
  );
}

export function startCloudTurnPoller(
  openTurns: () => OpenCloudTurn[],
  send: (input: StopInput) => Promise<void>,
): () => void {
  const endedAtMs = new Map<string, number>();
  const sent = new Set<string>();
  let agentId: string | undefined;
  let warnedMissingKey = false;
  let polling = false;

  async function settledDetails(
    runId: string,
    endedForMs: number,
  ): Promise<CloudTurnDetails | undefined> {
    const apiKey = process.env[CURSOR_API_KEY_ENV_KEY];
    if (!apiKey) {
      if (!warnedMissingKey)
        warn(`${CURSOR_API_KEY_ENV_KEY} is not set, so cloud turns have no prompt, reply or usage`);
      warnedMissingKey = true;
      return {};
    }
    const waitedLongEnough = endedForMs >= CLOUD_TURN_GRACE_MS + CLOUD_API_WAIT_MS;
    try {
      agentId ??= (await readCloudMetadata(CLOUD_METADATA_PATHS.agentId)) ?? undefined;
      if (!agentId) throw new Error("the cloud agent has no id yet");
      const details = await cloudTurnDetails(agentId, runId, apiKey);
      return details.usage !== undefined || waitedLongEnough ? details : undefined;
    } catch (err) {
      warn(`Could not read cloud turn ${runId} from Cursor's API yet: ${err}`);
      return waitedLongEnough ? {} : undefined;
    }
  }

  async function finish({ workspace, conversationId, buffer }: OpenCloudTurn, endedAt: number) {
    const runId = buffer.generation_id;
    const endedForMs = Date.now() - endedAt;
    const details = buffer.tracingMode === "off" ? {} : await settledDetails(runId, endedForMs);
    if (details === undefined) return;
    debug(`cloud turn ${runId} ended; closing it`);
    await send({
      hook_event_name: NOTE_EVENTS.stop,
      conversation_id: conversationId,
      generation_id: runId,
      model: buffer.model ?? "",
      status: details.status ?? "completed",
      workspace_roots: [workspace],
      ...(details.usage ?? buffer.usage),
      ...(details.prompt === undefined ? {} : { cloud_prompt: details.prompt }),
      ...(details.reply === undefined ? {} : { cloud_reply: details.reply }),
      cloud_turn_ended_ms: endedAt,
    });
    sent.add(runId);
  }

  async function poll(): Promise<void> {
    if (openTurns().length === 0) {
      endedAtMs.clear();
      sent.clear();
      return;
    }
    const lookup = await lookupCloudTurn();
    if (lookup.status === "failed") return;
    const current = lookup.status === "turn" ? lookup.id : undefined;
    const open = openTurns();
    const openIds = new Set(open.map((turn) => turn.buffer.generation_id));
    for (const runId of endedAtMs.keys())
      if (!openIds.has(runId) || runId === current) endedAtMs.delete(runId);
    for (const runId of sent) if (!openIds.has(runId)) sent.delete(runId);
    for (const turn of open) {
      const runId = turn.buffer.generation_id;
      if (runId === current || sent.has(runId)) continue;
      const endedAt = endedAtMs.get(runId) ?? Date.now();
      endedAtMs.set(runId, endedAt);
      if (Date.now() - endedAt >= CLOUD_TURN_GRACE_MS) await finish(turn, endedAt);
    }
  }

  const timer = setInterval(() => {
    if (polling) return;
    polling = true;
    poll()
      .catch((err: unknown) => warn(`Cloud turn poller failed: ${err}`))
      .finally(() => (polling = false));
  }, CLOUD_POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
