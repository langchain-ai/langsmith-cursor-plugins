import { homedir } from "node:os";
import { join } from "node:path";
import { createCaptureStore } from "@langchain/plugins-base/storage/capture";
import { createLangSmithUploadWriter } from "@langchain/plugins-base/tracing/upload";
import type { LegacySession } from "@langchain/plugins-base/tracer";
import {
  AGENT_TRANSCRIPTS_FOLDER,
  CURSOR_DIRECTORY_NAME,
  CURSOR_PROJECTS_FOLDER,
  JOB_STORE_DIR_NAME,
  LS_INTEGRATION,
  RUN_POST_EVENT_KIND,
  TRANSCRIPT_EXTENSION,
  WORKSPACE_FOLDER_SEPARATORS,
} from "./constants.js";
import { loadConfig } from "./config.js";
import { toolRunId, turnRunId } from "./langsmith.js";
import { readState } from "./state.js";
import { emptyBuilderState } from "./tracer-builder.js";
import { runEngineWorker } from "./tracing-engine.js";
import { storageRootFor, writerOptions } from "./writer-options.js";
import { parseToolJobRef } from "./job-context.js";
import { isRecord } from "./normalize.js";
import { savedSessionScope } from "./turn-origin.js";
import type { Config } from "./models/config.js";
import type { BuilderState } from "./models/tracer-builder.js";
import type { ConversationState, SeededSession, SentRuns, TurnBuffer } from "./models/types.js";

async function hasOtherDestination(config: Config, sessionId: string, fingerprint: string) {
  const storage = storageRootFor(config);
  const [captures, jobs] = await Promise.all([
    createCaptureStore(storage).enumerate(LS_INTEGRATION, sessionId),
    createCaptureStore(storage, JOB_STORE_DIR_NAME).enumerate(LS_INTEGRATION, sessionId),
  ]);
  return (
    jobs.some(({ record }) => record.destinationFingerprint !== fingerprint) ||
    captures.some(({ record }) => {
      if (record.destinationFingerprint === fingerprint) return false;
      const destinations = Object.keys(record.destinationRoutes ?? {});
      return destinations.length === 0 || destinations.some((id) => !record.delivery?.outcomes[id]);
    })
  );
}

function transcriptPath(workspace: string, conversationId: string): string {
  const folder = workspace.split(WORKSPACE_FOLDER_SEPARATORS).filter(Boolean).join("-");
  return join(
    homedir(),
    CURSOR_DIRECTORY_NAME,
    CURSOR_PROJECTS_FOLDER,
    folder,
    AGENT_TRANSCRIPTS_FOLDER,
    conversationId,
    `${conversationId}${TRANSCRIPT_EXTENSION}`,
  );
}

async function legacyRuns(config: Config, conversationId: string, open: TurnBuffer) {
  const storage = storageRootFor(config);
  const rootRunId = turnRunId(conversationId, open.generation_id);
  const [captures, jobs] = await Promise.all([
    createCaptureStore(storage).enumerateTurn(LS_INTEGRATION, conversationId, rootRunId),
    createCaptureStore(storage, JOB_STORE_DIR_NAME).enumerateTurn(
      LS_INTEGRATION,
      conversationId,
      rootRunId,
    ),
  ]);
  const runs = new Map<string, boolean>();
  for (const { record } of captures) {
    if (record.eventKind !== RUN_POST_EVENT_KIND) continue;
    const pendingChild =
      record.runId !== rootRunId && Object.keys(record.delivery?.outcomes ?? {}).length === 0;
    runs.set(record.runId, pendingChild);
  }
  for (const { record } of jobs) {
    const payload = record.normalizedPayload;
    if (!isRecord(payload) || !Array.isArray(payload.sourceRefs)) continue;
    const [source] = payload.sourceRefs;
    const ref = typeof source === "string" ? parseToolJobRef(source) : undefined;
    if (
      ref?.conversationId !== conversationId ||
      ref.generationId !== open.generation_id ||
      open.tools[ref.toolIndex]?.tool_use_id !== ref.toolUseId
    )
      continue;
    const child = toolRunId(conversationId, open, ref.toolIndex);
    if (!runs.has(child)) runs.set(child, true);
    if (ref.withRoot) runs.set(rootRunId, false);
  }
  return runs;
}

function seedOpenTurn(
  seeds: Record<string, LegacySession>,
  session: SeededSession,
  workspace: string,
  conversation: ConversationState,
  sent: SentRuns,
): void {
  const seed = (seeds[workspace] ??= {
    ...session,
    sessionId: workspace,
    recover: undefined,
    openTurn: { ...session.openTurn, builderState: emptyBuilderState() },
  });
  const state = seed.openTurn!.builderState as BuilderState;
  const { turns, turn_count, turns_started, updated } = conversation;
  state.tracing[session.sessionId] = { turns, turn_count, turns_started, updated };
  for (const [id, closed] of sent.runs) state.posted[id] = { postedAtMs: sent.atMs, closed };
}

export async function readLegacySessions(config: Config): Promise<LegacySession[]> {
  const seeds: Record<string, LegacySession> = {};
  const sessions: LegacySession[] = [];
  const workspaceConfigs = new Map([[config.cwd, config]]);
  for (const [conversationId, conversation] of Object.entries(readState(config.stateFilePath))) {
    const scope = savedSessionScope(config, conversation);
    if (scope === undefined) {
      sessions.push({
        sessionId: conversationId,
        transcriptPath: transcriptPath(config.cwd, conversationId),
        updatedAt: 0,
        writer: writerOptions(config, config.project),
        recover: async () => {
          throw new Error("The saved conversation has conflicting workspaces");
        },
      });
      continue;
    }
    const { cwd: workspace, project } = scope;
    const original = workspaceConfigs.get(workspace) ?? loadConfig({ cwd: workspace });
    workspaceConfigs.set(workspace, original);
    const writer = writerOptions(original, project);
    const session: LegacySession = {
      sessionId: conversationId,
      transcriptPath: transcriptPath(workspace, conversationId),
      updatedAt: Date.parse(conversation.updated),
      writer,
      recover: async () => {
        const result = await runEngineWorker(original, conversationId, project);
        if (result === "scope-mismatch")
          throw new Error("The uploader stopped with scope-mismatch");
        const { accountFingerprint } = createLangSmithUploadWriter(writer);
        const foreign = await hasOtherDestination(original, conversationId, accountFingerprint);
        const current = loadConfig({ cwd: workspace });
        if (
          !current.enabled ||
          current.managedConfigProblem !== undefined ||
          createLangSmithUploadWriter(writerOptions(current, project)).accountFingerprint !==
            accountFingerprint ||
          foreign
        ) {
          throw new Error("The uploader stopped with scope-mismatch");
        }
      },
    };
    sessions.push(session);
    const open = Object.values(conversation.turns).sort((a, b) => b.startMs - a.startMs)[0];
    if (open === undefined) continue;
    const openTurn = { rootRunId: turnRunId(conversationId, open.generation_id) };
    seedOpenTurn(
      seeds,
      { ...session, writer: writerOptions(config, project), openTurn },
      workspace,
      conversation,
      { runs: await legacyRuns(config, conversationId, open), atMs: open.startMs },
    );
  }
  return [...sessions, ...Object.values(seeds)];
}
