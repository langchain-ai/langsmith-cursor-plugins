#!/usr/bin/env node

// dist/src/hooks/guard.js
import { spawnSync } from "node:child_process";

// dist/src/constants.js
var MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
var MAX_LOG_BYTES = 5 * 1024 * 1024;
var LINE_READ_CHUNK_BYTES = 64 * 1024;
var CONVERSATION_MAX_AGE_MS = 24 * 60 * 60 * 1e3;
var HOOK_LOG_FILE_NAME = "langsmith_hook.log";
var HOOK_CONTINUE_OUTPUT = `${JSON.stringify({ continue: true })}
`;
var OFF_NOTES_WORKER_BYTES = 10 * 1024 * 1024;
var NOTE_EVENTS = {
  sessionStart: "sessionStart",
  beforeSubmitPrompt: "beforeSubmitPrompt",
  postToolUse: "postToolUse",
  postToolUseFailure: "postToolUseFailure",
  afterAgentResponse: "afterAgentResponse",
  afterAgentThought: "afterAgentThought",
  subagentStart: "subagentStart",
  subagentStop: "subagentStop",
  stop: "stop"
};
var OPENS_CLOUD_TURN = /* @__PURE__ */ new Set([
  NOTE_EVENTS.postToolUse,
  NOTE_EVENTS.postToolUseFailure,
  NOTE_EVENTS.afterAgentResponse,
  NOTE_EVENTS.afterAgentThought,
  NOTE_EVENTS.subagentStart
]);

// dist/src/logger.js
import { appendFileSync, mkdirSync, statSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { homedir } from "node:os";
var LOG_FILE = process.env.LANGSMITH_CURSOR_LOG_FILE ?? `${homedir()}/.cursor/${HOOK_LOG_FILE_NAME}`;
function rotateIfNeeded() {
  try {
    if (statSync(LOG_FILE).size >= MAX_LOG_BYTES) {
      renameSync(LOG_FILE, `${LOG_FILE}.1`);
    }
  } catch {
  }
}
function write(level, message) {
  const timestamp = (/* @__PURE__ */ new Date()).toISOString().replace("T", " ").replace("Z", "");
  const line = `${timestamp} [${level}] ${message}
`;
  try {
    rotateIfNeeded();
    appendFileSync(LOG_FILE, line);
  } catch {
  }
}
function error(message) {
  write("ERROR", message);
}

// dist/src/utils/node-version.js
var MIN_NODE = [22, 13];
function nodeTooOld(version, min = MIN_NODE) {
  const parts = version.split(".");
  const major = Number.parseInt(parts[0] ?? "", 10);
  const minor = Number.parseInt(parts[1] ?? "", 10);
  if (!Number.isFinite(major))
    return false;
  if (major !== min[0])
    return major < min[0];
  return (Number.isFinite(minor) ? minor : 0) < min[1];
}

// dist/src/utils/login-shell-node.js
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
var LOGIN_SHELL_NODE_MARKER = "__LANGSMITH_SHELL_NODE_EXECUTABLE__";
var LOGIN_SHELL_TIMEOUT_MS = 1e4;
function resolveLoginShellNode(loginShell = userInfo().shell || process.env.SHELL || "/bin/sh") {
  try {
    const shellName = loginShell.split("/").pop();
    const probe = `node -e 'process.stdout.write("${LOGIN_SHELL_NODE_MARKER}" + process.execPath + "\\n")'`;
    const shellArgs = shellName === "fish" ? ["--login", "--interactive", "--command", probe] : shellName === "bash" || shellName === "zsh" || shellName === "ksh" ? ["-l", "-i", "-c", probe] : ["-l", "-c", probe];
    const output = execFileSync(loginShell, shellArgs, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: LOGIN_SHELL_TIMEOUT_MS
    });
    const markedLine = output.split(/\r?\n/).find((line) => line.includes(LOGIN_SHELL_NODE_MARKER));
    const executable = markedLine?.slice(markedLine.indexOf(LOGIN_SHELL_NODE_MARKER) + LOGIN_SHELL_NODE_MARKER.length).trim();
    return executable || void 0;
  } catch {
    return void 0;
  }
}

// dist/src/hooks/guard.js
var hookName = process.argv[2];
if (!process.env.LANGSMITH_CURSOR_NODE_HANDOFF && nodeTooOld(process.versions.node)) {
  const loginShellNode = resolveLoginShellNode();
  if (loginShellNode && loginShellNode !== process.execPath) {
    try {
      const result = spawnSync(loginShellNode, process.argv.slice(1), {
        env: { ...process.env, LANGSMITH_CURSOR_NODE_HANDOFF: "1" },
        stdio: "inherit"
      });
      if (result.error)
        throw result.error;
      process.exit(result.status ?? 0);
    } catch {
    }
  }
}
if (nodeTooOld(process.versions.node)) {
  const msg = `[langsmith] Node ${process.versions.node} at ${process.execPath} is too old for tracing (need >= ${MIN_NODE[0]}.${MIN_NODE[1]} for node:sqlite). This turn was NOT traced. The Node configured by your login shell could not be used; install Node >= ${MIN_NODE[0]}.${MIN_NODE[1]} or check your shell startup files. See README troubleshooting.`;
  error(msg);
  console.error(msg);
  if (hookName === "before-submit-prompt")
    process.stdout.write(HOOK_CONTINUE_OUTPUT);
  process.exit(0);
}
if (!hookName) {
  console.error("[langsmith] guard: missing hook name argument");
  process.exit(0);
}
await import(new URL("./hooks.js", import.meta.url).href).catch((err) => {
  console.error(`[langsmith] hook ${hookName} failed:`, err);
  if (hookName === "before-submit-prompt")
    process.stdout.write(HOOK_CONTINUE_OUTPUT);
  process.exit(0);
});
