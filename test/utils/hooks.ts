import { readFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import type { HookNote, RunPost } from "@langchain/plugins-base/tracer";
import { BINARY_HOOK_EVENTS } from "../../src/constants.js";
import { NOTE_RUNNERS } from "../../src/tracer-hooks.js";
import { createTranscriptBuilder } from "../../src/tracer-builder.js";
import { readStdin } from "../../src/utils/stdin.js";

export function stubHookEnv(dir: string): void {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("LANGSMITH_CURSOR_STATE_FILE", join(dir, "langsmith_state.json"));
  vi.stubEnv("LANGSMITH_CURSOR_PRIVACY_FILE", join(dir, "privacy.json"));
  vi.stubEnv("LANGSMITH_CURSOR_LOG_FILE", join(dir, "hook.log"));
  vi.stubEnv("TRACE_TO_LANGSMITH", "true");
  vi.stubEnv("LANGSMITH_CURSOR_API_KEY", "test-key");
}

export function readNotes(dir: string): HookNote[] {
  const lines = readFileSync(join(dir, "langsmith_plugins_base", "notes.jsonl"), "utf8");
  return lines
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as HookNote);
}

export async function runHook(
  dir: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown> | undefined> {
  const event = payload.hook_event_name as keyof typeof BINARY_HOOK_EVENTS;
  vi.mocked(readStdin).mockResolvedValue(payload);
  await NOTE_RUNNERS[BINARY_HOOK_EVENTS[event]]();
  const details = readNotes(dir).at(-1)?.details as { input?: Record<string, unknown> };
  return details?.input;
}

export function replayNotes(notes: HookNote[]): { posts: RunPost[]; state: string } {
  const posts: RunPost[] = [];
  const sink = { post: (run: RunPost) => posts.push(run), patch: () => undefined };
  const builder = createTranscriptBuilder({ sessionId: "notes", savedState: undefined, sink });
  for (const note of notes) builder.receiveNote(note);
  return { posts, state: JSON.stringify(builder.state()) };
}
