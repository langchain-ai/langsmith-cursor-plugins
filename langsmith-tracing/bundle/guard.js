#!/usr/bin/env node

// dist/src/constants.js
var MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
var MAX_LOG_BYTES = 5 * 1024 * 1024;
var LINE_READ_CHUNK_BYTES = 64 * 1024;
var CONVERSATION_MAX_AGE_MS = 24 * 60 * 60 * 1e3;
var HOOK_LOG_FILE_NAME = "langsmith_hook.log";
var NODE_PROBE_FAILURE_FILE_NAME = "langsmith_node_probe_failed.json";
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
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync as mkdirSync2, readFileSync, renameSync as renameSync2, unlinkSync, writeFileSync } from "node:fs";
import { homedir as homedir2, userInfo } from "node:os";
import { dirname as dirname2, join } from "node:path";
var LOGIN_SHELL_NODE_MARKER = "__LANGSMITH_SHELL_NODE_EXECUTABLE__";
var LOGIN_SHELL_TIMEOUT_MS = 1e4;
var NODE_PROBE_FAILURE_TTL_MS = 60 * 60 * 1e3;
var NODE_HANDOFF_ENV = "LANGSMITH_CURSOR_NODE_HANDOFF";
function probeFailureFile() {
  return join(homedir2(), ".cursor", NODE_PROBE_FAILURE_FILE_NAME);
}
function resolveLoginShellNode(loginShell = userInfo().shell || process.env.SHELL || "/bin/sh", failureFile = probeFailureFile(), now = Date.now()) {
  if (recentProbeFailure(failureFile, now))
    return void 0;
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
    if (executable)
      return executable;
  } catch {
  }
  recordProbeFailure(failureFile, now);
  return void 0;
}
function handOffToLoginShellNode(argv, current, loginShell) {
  if (current.env[NODE_HANDOFF_ENV] || !nodeTooOld(current.nodeVersion))
    return void 0;
  const loginShellNode = resolveLoginShellNode(loginShell);
  if (!loginShellNode || loginShellNode === current.execPath)
    return void 0;
  try {
    const result = spawnSync(loginShellNode, argv.slice(1), {
      env: { ...current.env, [NODE_HANDOFF_ENV]: "1" },
      stdio: "inherit"
    });
    if (result.error)
      return void 0;
    return result.status ?? 0;
  } catch {
    return void 0;
  }
}
function recentProbeFailure(failureFile, now) {
  try {
    const value = JSON.parse(readFileSync(failureFile, "utf8"));
    const expireAt = typeof value.expire_at === "string" ? Date.parse(value.expire_at) : NaN;
    return Number.isFinite(expireAt) && expireAt > now && expireAt <= now + NODE_PROBE_FAILURE_TTL_MS;
  } catch {
    return false;
  }
}
function recordProbeFailure(failureFile, now) {
  const temporaryFile = `${failureFile}.${process.pid}.${now}.tmp`;
  try {
    mkdirSync2(dirname2(failureFile), { recursive: true });
    const expireAt = new Date(now + NODE_PROBE_FAILURE_TTL_MS).toISOString();
    writeFileSync(temporaryFile, JSON.stringify({ expire_at: expireAt }) + "\n", { mode: 384 });
    renameSync2(temporaryFile, failureFile);
  } catch {
    try {
      unlinkSync(temporaryFile);
    } catch {
    }
  }
}

// dist/src/hooks/guard.js
var hookName = process.argv[2];
var handedOff = handOffToLoginShellNode(process.argv, {
  nodeVersion: process.versions.node,
  execPath: process.execPath,
  env: process.env
});
if (handedOff !== void 0)
  process.exit(handedOff);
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
