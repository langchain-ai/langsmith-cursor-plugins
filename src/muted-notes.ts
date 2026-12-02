import { MUTED_TRACE_CONTENT } from "@langchain/plugins-base/privacy";
import {
  MUTED_MCP_ERROR_OUTPUT,
  MUTED_NOTE_FIELDS,
  NOTE_EVENTS,
  SHELL_CAT_PATH,
  TOOL_PATH_INPUT_KEYS,
  TYPED_SKILL_COMMAND,
} from "./constants.js";
import { skillNameFromTool, typedSkillName } from "./metadata.js";
import { extractMcpError, parseToolOutput } from "./normalize.js";
import type { ResolvedSubagentTranscript } from "./models/subagent-transcript.js";
import type { CursorHookInput } from "./models/tracer-builder.js";
import type { TurnMode } from "./models/types.js";

function pathInputs(toolInput: Record<string, unknown> | undefined): Record<string, unknown> {
  const input = toolInput ?? {};
  const kept = TOOL_PATH_INPUT_KEYS.filter((key) => Object.hasOwn(input, key));
  return Object.fromEntries(kept.map((key) => [key, input[key]]));
}

function mutedToolInput(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const kept = pathInputs(toolInput);
  const command = typeof toolInput?.command === "string" ? toolInput.command : "";
  const catPath = command.match(SHELL_CAT_PATH);
  const path = catPath?.[1] ?? catPath?.[2];
  return path && skillNameFromTool(toolName, { path }) ? { ...kept, path } : kept;
}

function keptFields<T extends CursorHookInput>(input: T): T {
  const safe: ReadonlySet<string> = new Set(MUTED_NOTE_FIELDS);
  return Object.fromEntries(Object.entries(input).filter(([key]) => safe.has(key))) as T;
}

function mutedNote(input: CursorHookInput, mode: TurnMode): CursorHookInput {
  switch (input.hook_event_name) {
    case NOTE_EVENTS.beforeSubmitPrompt: {
      const typed = typedSkillName(input.prompt, input.workspace_roots?.[0]);
      const skill =
        mode === "metadata" && typed ? input.prompt?.match(TYPED_SKILL_COMMAND)?.[0] : undefined;
      return { ...keptFields(input), prompt: skill ?? "" };
    }
    case NOTE_EVENTS.postToolUse: {
      const failed = extractMcpError(input.tool_name, parseToolOutput(input.tool_output));
      const tool_output = failed === undefined ? "" : MUTED_MCP_ERROR_OUTPUT;
      const tool_input = mutedToolInput(input.tool_name, input.tool_input);
      return { ...keptFields(input), tool_input, tool_output };
    }
    case NOTE_EVENTS.postToolUseFailure:
      return {
        ...keptFields(input),
        tool_input: mutedToolInput(input.tool_name, input.tool_input),
        error_message: MUTED_TRACE_CONTENT,
      };
    case NOTE_EVENTS.afterAgentResponse:
    case NOTE_EVENTS.afterAgentThought:
      return { ...keptFields(input), text: MUTED_TRACE_CONTENT };
    case NOTE_EVENTS.subagentStart:
    case NOTE_EVENTS.subagentStop:
      return { ...keptFields(input), task: MUTED_TRACE_CONTENT };
    default:
      return keptFields(input);
  }
}

export function noteForMode(input: CursorHookInput, mode: TurnMode): CursorHookInput {
  return mode === "full" ? input : mutedNote(input, mode);
}

export function mutedTranscript(
  resolved: ResolvedSubagentTranscript | undefined,
): ResolvedSubagentTranscript | undefined {
  if (resolved === undefined) return undefined;
  return {
    toolCalls: resolved.toolCalls.map(({ name, input }) => ({
      name,
      input: mutedToolInput(name, input),
    })),
  };
}
