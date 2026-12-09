import type { PromptCommand } from "@langchain/plugins-base/plugin";
import type { HookInputField } from "./models/tracer-builder.js";

/** Display name for the per-turn root (chain) run. */
export const TURN_RUN_NAME = "Cursor Turn";

/** Display name for the synthetic skill run, matching Claude Code's Skill tool. */
export const SKILL_RUN_NAME = "Skill";

/** Default tags attached to the root turn run. */
export const DEFAULT_TAGS = ["cursor", "coding-agent"];

/** Default LangSmith project name when none is configured. */
export const DEFAULT_PROJECT = "cursor";

export const DEFAULT_SWEEP_IDLE_MINUTES = 360;

export const NOTICE_KINDS = {
  managed: "managed",
  replica: "replica",
  credential: "credential",
};

export const MUTE_LOCKED_MESSAGE =
  "An admin has enabled muting for all sessions, so this thread cannot be unmuted.";
export const TRACING_DISABLED_NOTE =
  " Tracing is disabled. Changes will not take effect until it's configured with langsmith-tracing:setup.";

export const PROMPT_COMMANDS = [
  { name: "setup", text: "langsmith-tracing:setup", takesArguments: true },
  { name: "mute", text: "langsmith-tracing:mute", takesArguments: false },
  { name: "unmute", text: "langsmith-tracing:unmute", takesArguments: false },
] as const satisfies readonly PromptCommand[];

export const DEFAULT_API_URL = "https://api.smith.langchain.com";

export const AGENT_ID_ENV_KEY = "LANGSMITH_AGENT_ID";

export const CURSOR_DIRECTORY_NAME = ".cursor";

export const MANAGED_PLUGIN_FIELDS = {
  lockable: ["attachments", "system_prompt"],
  unlockable: ["sweep_idle_minutes", "cursor_db_path"],
};

export const MAX_UPLOAD_ATTEMPTS = 3;

/** Cursor hook event → the name the standalone binary is invoked with for it. */
export const BINARY_HOOK_EVENTS = {
  beforeSubmitPrompt: "before-submit-prompt",
  afterAgentResponse: "after-agent-response",
  afterAgentThought: "after-agent-thought",
  postToolUse: "post-tool-use",
  postToolUseFailure: "post-tool-use-failure",
  subagentStart: "subagent-start",
  subagentStop: "subagent-stop",
  stop: "stop",
  sessionStart: "session-start",
} as const;

export const LEADING_BYTE_ORDER_MARKS = /^\uFEFF+/;

export const LS_INTEGRATION = "cursor";

/** Read tools and Shell only, so a glob or grep naming SKILL.md is not counted as an invocation. */
export const SKILL_READ_TOOLS = new Set(["read_file_v2", "ReadFile", "Read", "Shell"]);

export const SHELL_CAT_PATH = /(?:^|[;&|])\s*cat\s+(?:["']([^"']+)["']|([^\s"']+))/;

export const SYNCED_SKILLS_FOLDER = "synced";

export const SKILLS_FOLDER = "skills";

export const BUILT_IN_SKILLS_FOLDER = "skills-cursor";

export const SKILL_FILE_NAME = "SKILL.md";

export const SKILL_FOLDERS = new Set([SKILLS_FOLDER, BUILT_IN_SKILLS_FOLDER]);

export const TYPED_SKILL_COMMAND = /^\s*\/([\w-]+)/;

export const TYPED_SKILL_ROOT_DIRS = [".cursor", ".agents", ".claude", ".codex"];

export const PATH_SEPARATOR = /[/\\]/;

/** Skip attachments larger than this (raw bytes) — base64 inflates ~33% on top. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB

export const USER_IMAGE_BUBBLES_SQL = `
  SELECT value FROM cursorDiskKV
  WHERE key LIKE ?
    AND json_valid(value)
    AND json_extract(value, '$.type') = 1
    AND json_array_length(value, '$.context.selectedImages') > 0`;

export const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB

export const LINE_READ_CHUNK_BYTES = 64 * 1024;

export const CONVERSATION_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

export const WHITESPACE_RUN = /\s+/g;

/** Reasoning-effort / thinking suffixes Cursor appends to model labels. */
export const MODEL_SUFFIXES = new Set([
  "thinking",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const PROVIDER_PREFIX = /^[a-z]+\//;

export const CLAUDE_VERSIONED_MODEL = /^claude-(\d+)\.(\d+)-(sonnet|opus|haiku)$/;

export const OPENAI_MODEL_PREFIX = /^(gpt|o\d)/;

export const CURSOR_VENDOR_PREFIX = /^cursor-/i;

/** MCP tool names arrive namespaced as "MCP:<tool>". */
export const MCP_TOOL_PREFIX = "MCP:";

/**
 * UI-only pseudo-tools the agent emits but never fires a real postToolUse for —
 * no I/O worth tracing.
 */
export const SUBAGENT_PSEUDO_TOOLS = new Set(["UpdateCurrentStep"]);

export const CONVERSATION_ID = /^[\w-]+$/;

export const SUBAGENT_WINDOW_SLACK_MS = 2_000;

export const REDACTED_TRANSCRIPT_MARKER = /\s*\[REDACTED\]\s*$/;

export const EMPTY_TOOL_ID_PREFIX = "cursor-call-";

export const TOOL_FAILED_MESSAGE = "Tool failed";

export const STATE_FILE_NAME = "langsmith_state.json";

export const LEGACY_STATE_FILE_NAME = "langsmith-state.json";

export const TRACING_POLICY_FILE_NAME = "langsmith_state_privacy.json";

export const LEGACY_TRACING_POLICY_FILE_NAME = "langsmith-state.privacy.json";

export const HOOK_LOG_FILE_NAME = "langsmith_hook.log";

export const NODE_PROBE_FAILURE_FILE_NAME = "langsmith_node_probe_failed.json";

export const HOOK_CONTINUE_OUTPUT = `${JSON.stringify({ continue: true })}\n`;

export const ENGINE_WORKER_COMMAND = "engine-worker";

export const DEVELOPMENT_VERSION = "development";

export const OFF_NOTES_WORKER_BYTES = 10 * 1024 * 1024;

export const CURSOR_PROJECTS_FOLDER = "projects";

export const AGENT_TRANSCRIPTS_FOLDER = "agent-transcripts";

export const TRANSCRIPT_EXTENSION = ".jsonl";

export const WORKSPACE_FOLDER_SEPARATORS = /[^A-Za-z0-9]+/;

export const ENGINE_STORAGE_DIR_NAME = "langsmith_engine";

export const JOB_EVENT_PREFIX = "cursor-job:";

export const JOB_REF_PREFIX = "cursor-turn:";

export const TOOL_JOB_REF_PREFIX = "cursor-tool:";

export const JOB_STORE_DIR_NAME = "jobs";

export const GH_LOGIN_MARKER_FILE = "langsmith_gh_login.json";

export const TOOL_PATH_INPUT_KEYS = [
  "file_path",
  "path",
  "target_file",
  "targetDirectory",
  "target_directory",
  "working_directory",
  "cwd",
];

export const RUN_EVENT_PREFIX = "post:";

export const PATCH_EVENT_PREFIX = "patch:";

export const RUN_SNAPSHOT_FIELDS = [
  "id",
  "name",
  "run_type",
  "start_time",
  "end_time",
  "inputs",
  "outputs",
  "trace_id",
  "dotted_order",
  "tags",
  "error",
] as const;

export const RUN_PATCH_FIELDS = ["outputs", "end_time", "error"] as const;

export const CAPTURE_PUBLISHED_STATUS = "published";

export const CAPTURE_DUPLICATE_STATUS = "duplicate";

export const TURN_ON_OTHER_ACCOUNT_MESSAGE = "its first runs were saved under another API key";

export const SQLITE_EXPERIMENTAL_WARNING = /^SQLite is an experimental feature/;
export const RUN_POST_EVENT_KIND = "run-post";

export const BUILDER_STATE_VERSION = 1;

export const NOTE_EVENTS = {
  sessionStart: "sessionStart",
  beforeSubmitPrompt: "beforeSubmitPrompt",
  postToolUse: "postToolUse",
  postToolUseFailure: "postToolUseFailure",
  afterAgentResponse: "afterAgentResponse",
  afterAgentThought: "afterAgentThought",
  subagentStart: "subagentStart",
  subagentStop: "subagentStop",
  stop: "stop",
} as const;

export const MUTED_MCP_ERROR_OUTPUT = '{"isError":true}';

export const MUTED_NOTE_FIELDS: readonly HookInputField[] = [
  "conversation_id",
  "generation_id",
  "model",
  "session_id",
  "hook_event_name",
  "cursor_version",
  "workspace_roots",
  "user_email",
  "transcript_path",
  "parent_tool_call_id",
  "parent_agent_id",
  "parent_conversation_id",
  "child_conversation_id",
  "tool_name",
  "tool_use_id",
  "tool_call_id",
  "duration",
  "duration_ms",
  "failure_type",
  "status",
  "loop_count",
  "message_count",
  "tool_call_count",
  "subagent_id",
  "subagent_type",
  "subagent_model",
  "is_parallel_worker",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
];

export const CLOUD_AGENT_SOCKET_ENV_KEY = "CURSOR_AGENT_SOCKET";

export const CLOUD_AGENT_DEFAULT_SOCKET = "/run/cursor/api.sock";

export const CLOUD_METADATA_PATHS = {
  turnId: "/v1/meta-data/turn/id",
  turnStartedAt: "/v1/meta-data/turn/started-at",
  agentId: "/v1/meta-data/agent/id",
} as const;

export const CLOUD_RUN_ID_PREFIX = "run-";

export const CLOUD_THOUGHT_ID_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-\d+-[a-z0-9]+$/;

export const CLOUD_METADATA_TIMEOUT_MS = 1000;

export const CLOUD_METADATA_ATTEMPTS = 2;

export const CLOUD_POLL_MS = 5000;

export const CLOUD_TURN_GRACE_MS = 10_000;

export const CLOUD_API_WAIT_MS = 20_000;

export const CURSOR_API_KEY_ENV_KEY = "LANGSMITH_CURSOR_CLOUD_API_KEY";

export const CURSOR_API_URL = "https://api.cursor.com";

export const CURSOR_API_TIMEOUT_MS = 15_000;

export const CURSOR_API_PATHS = {
  runs: (agentId: string) => `/v1/agents/${agentId}/runs`,
  conversation: (agentId: string) => `/v0/agents/${agentId}/conversation`,
  usage: (agentId: string) => `/v1/agents/${agentId}/usage`,
} as const;

export const CURSOR_MESSAGE_TYPES = {
  user: "user_message",
  assistant: "assistant_message",
} as const;

export const CURSOR_RUN_STOP_STATUSES: Record<string, string> = {
  ERROR: "error",
  FAILED: "error",
  CANCELLED: "aborted",
  EXPIRED: "aborted",
};

export const OPENS_CLOUD_TURN = new Set<string>([
  NOTE_EVENTS.postToolUse,
  NOTE_EVENTS.postToolUseFailure,
  NOTE_EVENTS.afterAgentResponse,
  NOTE_EVENTS.afterAgentThought,
  NOTE_EVENTS.subagentStart,
]);
