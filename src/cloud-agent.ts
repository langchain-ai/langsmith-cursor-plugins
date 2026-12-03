import { request } from "node:http";
import {
  CLOUD_AGENT_DEFAULT_SOCKET,
  CLOUD_AGENT_SOCKET_ENV_KEY,
  CLOUD_METADATA_ATTEMPTS,
  CLOUD_METADATA_PATHS,
  CLOUD_METADATA_TIMEOUT_MS,
  CLOUD_RUN_ID_PREFIX,
  NOTE_EVENTS,
} from "./constants.js";
import type { CloudTurnLookup, HookInputBase } from "./models/types.js";

export function isCloudRunId(id: string | null | undefined): id is string {
  return id?.startsWith(CLOUD_RUN_ID_PREFIX) ?? false;
}

function readMetadataOnce(path: string): Promise<string | null | undefined> {
  const socketPath = process.env[CLOUD_AGENT_SOCKET_ENV_KEY] || CLOUD_AGENT_DEFAULT_SOCKET;
  return new Promise((resolve) => {
    const req = request({ socketPath, path, timeout: CLOUD_METADATA_TIMEOUT_MS }, (res) => {
      let body = "";
      res.setEncoding("utf-8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        if (status === 200) resolve(body.trim());
        else resolve(status === 404 ? null : undefined);
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(undefined));
    req.on("close", () => resolve(undefined));
    req.end();
  });
}

export async function readCloudMetadata(path: string): Promise<string | null | undefined> {
  let value: string | null | undefined;
  for (let attempt = 0; attempt < CLOUD_METADATA_ATTEMPTS && value === undefined; attempt++)
    value = await readMetadataOnce(path);
  return value;
}

export async function lookupCloudTurn(): Promise<CloudTurnLookup> {
  const id = await readCloudMetadata(CLOUD_METADATA_PATHS.turnId);
  if (id === undefined) return { status: "failed" };
  return isCloudRunId(id) ? { status: "turn", id } : { status: "none" };
}

export async function withCloudTurn<Input extends HookInputBase>(input: Input): Promise<Input> {
  if (input.hook_event_name === NOTE_EVENTS.stop) return input;
  const [id, startedAt] = await Promise.all([
    readMetadataOnce(CLOUD_METADATA_PATHS.turnId),
    readMetadataOnce(CLOUD_METADATA_PATHS.turnStartedAt),
  ]);
  if (!isCloudRunId(id)) return input;
  const startedSeconds = Number(startedAt);
  return {
    ...input,
    cloud_run_id: id,
    ...(startedSeconds > 0 ? { cloud_turn_started_ms: startedSeconds * 1000 } : {}),
  };
}
