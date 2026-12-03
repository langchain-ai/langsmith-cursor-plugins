import { statSync } from "node:fs";
import { dirname } from "node:path";
import { launchDetachedWorker } from "@langchain/plugins-base/plugin";
import type { HookRunner } from "@langchain/plugins-base/plugin";
import { sendHookNote, startTracerWorker, tracerPaths } from "@langchain/plugins-base/tracer";
import type { TranscriptBuilder, TracingMode } from "@langchain/plugins-base/tracer";
import { loadConfig, PLUGIN_VERSION } from "./config.js";
import {
  BINARY_HOOK_EVENTS,
  ENGINE_WORKER_COMMAND,
  LS_INTEGRATION,
  OFF_NOTES_WORKER_BYTES,
} from "./constants.js";
import { initLogger, warn } from "./logger.js";
import { withCloudTurn } from "./cloud-agent.js";
import { openCloudTurns, startCloudTurnPoller } from "./cloud-turn-poller.js";
import { readLegacySessions } from "./legacy-sessions.js";
import { noteForMode } from "./muted-notes.js";
import { handlePromptSubmit } from "./prompt-control.js";
import { createTranscriptBuilder } from "./tracer-builder.js";
import { chatTracingMode } from "./tracing-policy.js";
import { originFromConfig } from "./turn-origin.js";
import { initHook } from "./utils/hook-init.js";
import { readStdin } from "./utils/stdin.js";
import { writerOptions } from "./writer-options.js";
import type { Config } from "./models/config.js";
import type {
  BuilderSettings,
  BuilderState,
  CursorHookInput,
  NoteDetails,
} from "./models/tracer-builder.js";
import type { BeforeSubmitPromptInput, StopInput, TurnMode, TurnStarter } from "./models/types.js";

function builderSettings(config: Config): BuilderSettings {
  return {
    attachmentsEnabled: config.attachmentsEnabled,
    systemPromptEnabled: config.systemPromptEnabled,
    cursorDbPath: config.cursorDbPath,
    captureHookOutputs: config.captureHookOutputs,
    defaultMuted: config.defaultMuted,
    locked: config.locked,
    sweepIdleMinutes: config.sweepIdleMinutes,
    stateFilePath: config.stateFilePath,
    cwd: config.cwd,
  };
}

export async function sendCursorNote(
  input: CursorHookInput,
  config: Config,
  turnMode: TurnMode,
  tracingMode?: TracingMode,
): Promise<void> {
  if (config.cloudAgentEnabled) input = await withCloudTurn(input);
  const paths = tracerPaths(dirname(config.stateFilePath));
  const details: NoteDetails = {
    input,
    time: Date.now(),
    origin: originFromConfig(config, input),
    settings: builderSettings(config),
    turnMode,
  };
  let launch: Promise<unknown> | undefined;
  sendHookNote(
    {
      integration: LS_INTEGRATION,
      event: input.hook_event_name,
      sessionId: config.cwd,
      ...(tracingMode === undefined ? {} : { tracingMode }),
      details,
      writer: writerOptions(config, config.project),
    },
    {
      paths,
      version: PLUGIN_VERSION,
      startWorker: () => {
        const notesSize = statSync(paths.notes, { throwIfNoEntry: false })?.size ?? 0;
        if (tracingMode === "off" && notesSize < OFF_NOTES_WORKER_BYTES) return;
        launch = launchDetachedWorker([ENGINE_WORKER_COMMAND, config.cwd], {
          storageRoot: paths.folder,
        }).catch((err: unknown) => warn(`Could not start the tracing worker: ${err}`));
      },
    },
  );
  await launch;
}

const sendPromptNote: TurnStarter = async (input, config, mode) => {
  await sendCursorNote(noteForMode(input, mode), config, mode, mode);
};

async function answerPrompt(): Promise<void> {
  const input = await readStdin<BeforeSubmitPromptInput>();
  process.stdout.write(JSON.stringify(await handlePromptSubmit(input, sendPromptNote)) + "\n");
}

async function sendChatNote(input: CursorHookInput, config: Config): Promise<void> {
  const mode = chatTracingMode(input, config);
  await sendCursorNote(noteForMode(input, mode), config, mode);
}

async function sendNote(): Promise<void> {
  const input = await readStdin<CursorHookInput>();
  const config = initHook(input.workspace_roots?.[0]);
  if (config) await sendChatNote(input, config);
}

async function sendStop(input: StopInput): Promise<void> {
  const config = initHook(input.workspace_roots?.[0]);
  if (config) await sendChatNote(input, config);
  else {
    const offConfig = loadConfig({ cwd: input.workspace_roots?.[0] });
    await sendCursorNote(noteForMode(input, "off"), offConfig, "off", "off");
  }
}

async function sendStopNote(): Promise<void> {
  await sendStop(await readStdin<StopInput>());
}

export const NOTE_RUNNERS: Record<string, HookRunner> = {
  ...Object.fromEntries(Object.values(BINARY_HOOK_EVENTS).map((name) => [name, sendNote])),
  [BINARY_HOOK_EVENTS.beforeSubmitPrompt]: answerPrompt,
  [BINARY_HOOK_EVENTS.stop]: sendStopNote,
};

export async function runTracerWorker(cwd: string | undefined): Promise<void> {
  const config = loadConfig({ cwd });
  initLogger(config.debug);
  const legacySessions = await readLegacySessions(config);
  const builders = new Map<string, TranscriptBuilder>();
  const openTurns = () =>
    openCloudTurns(
      new Map(
        [...builders].map(([workspace, builder]) => [workspace, builder.state() as BuilderState]),
      ),
    );
  const stopPoller = config.cloudAgentEnabled
    ? startCloudTurnPoller(openTurns, sendStop)
    : undefined;
  await startTracerWorker({
    agentStateFolder: dirname(config.stateFilePath),
    integration: LS_INTEGRATION,
    version: PLUGIN_VERSION,
    credentials: writerOptions(config, config.project),
    createBuilder: (context) => {
      const builder = createTranscriptBuilder(context);
      builders.set(context.sessionId, builder);
      return builder;
    },
    readLegacySessions: () => legacySessions,
  });
  stopPoller?.();
}
