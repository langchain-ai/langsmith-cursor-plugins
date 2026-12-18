import { isAbsolute } from "node:path";
import type { Config } from "./models/config.js";
import type { ConversationState, HookInputBase, TurnOrigin } from "./models/types.js";

export function originFromConfig(
  config: Config,
  input: Pick<HookInputBase, "user_email" | "cursor_version">,
): TurnOrigin {
  return {
    project: config.project,
    workspace: config.cwd,
    userEmail: input.user_email,
    runtimeVersion: input.cursor_version,
    customMetadata: config.customMetadata,
  };
}

export function savedSessionScope(config: Config, conversation: ConversationState) {
  const queued = Object.values(conversation.queued ?? {});
  const pending = Object.values(conversation.pending ?? {}).map(({ buffer }) => buffer);
  const buffers = [
    ...queued.map(({ buffer }) => buffer),
    ...pending,
    ...Object.values(conversation.turns),
  ];
  const origins = [
    ...queued.map(({ origin }) => origin),
    ...buffers.map((buffer) => buffer?.origin),
  ];
  const knownWorkspaces = workspacePaths([
    ...origins.map((origin) => origin?.workspace),
    ...buffers.flatMap(
      (buffer) => buffer?.tools?.map(({ workspace_root }) => workspace_root) ?? [],
    ),
  ]);
  const workspaces =
    knownWorkspaces.length > 0
      ? knownWorkspaces
      : workspacePaths(origins.map((origin) => origin?.customMetadata?.cwd));
  if (workspaces.length > 1) return undefined;
  return {
    cwd: workspaces[0] ?? config.cwd,
    project: origins.find((origin) => origin)?.project ?? config.project,
  };
}

function workspacePaths(values: unknown[]): string[] {
  return [
    ...new Set(
      values.filter((value): value is string => typeof value === "string" && isAbsolute(value)),
    ),
  ];
}
