import type { SubagentToolCall } from "./normalize.js";

export interface ResolvedSubagentTranscript {
  toolCalls: SubagentToolCall[];
  resultText?: string;
}
