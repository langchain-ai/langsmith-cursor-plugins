import { MUTED_TRACE_CONTENT } from "@langchain/plugins-base/privacy";
import {
  MUTED_MCP_ERROR_OUTPUT,
  NOTE_EVENTS,
  TOOL_PATH_INPUT_KEYS,
  TYPED_SKILL_COMMAND,
} from "./constants.js";
import { extractMcpError, parseToolOutput } from "./normalize.js";
import { getThreadTracingMode, mutingLocked, tracingPolicyPath } from "./tracing-policy.js";
import type { Config } from "./models/config.js";
import type { ResolvedSubagentTranscript } from "./models/subagent-transcript.js";
import type { CursorHookInput } from "./models/tracer-builder.js";

function pathInputs(toolInput: Record<string, unknown> | undefined): Record<string, unknown> {
  const input = toolInput ?? {};
  const kept = TOOL_PATH_INPUT_KEYS.filter((key) => Object.hasOwn(input, key));
  return Object.fromEntries(kept.map((key) => [key, input[key]]));
}

export function mutedNote(input: CursorHookInput): CursorHookInput {
  switch (input.hook_event_name) {
    case NOTE_EVENTS.beforeSubmitPrompt: {
      const prompt = input.prompt?.match(TYPED_SKILL_COMMAND)?.[0] ?? "";
      return { ...input, prompt, attachments: [] };
    }
    case NOTE_EVENTS.postToolUse: {
      const failed = extractMcpError(input.tool_name, parseToolOutput(input.tool_output));
      const tool_output = failed === undefined ? "" : MUTED_MCP_ERROR_OUTPUT;
      return { ...input, tool_input: pathInputs(input.tool_input), tool_output };
    }
    case NOTE_EVENTS.postToolUseFailure:
      return {
        ...input,
        tool_input: pathInputs(input.tool_input),
        error_message: MUTED_TRACE_CONTENT,
      };
    case NOTE_EVENTS.afterAgentResponse:
    case NOTE_EVENTS.afterAgentThought:
      return { ...input, text: MUTED_TRACE_CONTENT };
    case NOTE_EVENTS.subagentStart:
      return { ...input, task: MUTED_TRACE_CONTENT };
    case NOTE_EVENTS.subagentStop: {
      const { description: _description, ...rest } = input;
      return { ...rest, task: MUTED_TRACE_CONTENT };
    }
    default:
      return input;
  }
}

export function noteForThread(input: CursorHookInput, config: Config): CursorHookInput {
  const thread =
    ("parent_conversation_id" in input && input.parent_conversation_id) || input.conversation_id;
  const mode = getThreadTracingMode(
    tracingPolicyPath(),
    thread,
    config.defaultMuted,
    mutingLocked(config),
  );
  return mode === "full" ? input : mutedNote(input);
}

export function mutedTranscript(
  resolved: ResolvedSubagentTranscript | undefined,
): ResolvedSubagentTranscript | undefined {
  return (
    resolved && {
      toolCalls: resolved.toolCalls.map(({ name, input }) => ({ name, input: pathInputs(input) })),
    }
  );
}
