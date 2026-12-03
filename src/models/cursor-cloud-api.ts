export interface CursorAgentMessage {
  type: string;
  text: string;
}

export interface CursorAgentRun {
  id: string;
  createdAt: string;
  status?: string;
}

export interface CursorRunUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface CursorRunsResponse {
  items?: CursorAgentRun[];
}

export interface CursorConversationResponse {
  messages?: CursorAgentMessage[];
}

export interface CursorRunUsageEntry {
  id: string;
  usage?: CursorRunUsage;
}

export interface CursorUsageResponse {
  runs?: CursorRunUsageEntry[];
}
