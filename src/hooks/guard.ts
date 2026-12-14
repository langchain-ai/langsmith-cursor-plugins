#!/usr/bin/env node
/**
 * Version guard for the bundled hooks.
 *
 * Cursor launches hooks from a GUI context, where the `node` on PATH is often
 * NOT the developer's version-managed node (nvm/mise/asdf): it can be an old
 * system/Homebrew node, or missing entirely. The real hooks import
 * `node:sqlite`, which needs Node >= 22.13; on older node that import throws
 * ERR_UNKNOWN_BUILTIN_MODULE at module-load — *before* any of our code runs —
 * so the failure is silent (no log line, no trace, turn_count stuck at 0).
 *
 * This guard imports nothing that touches node:sqlite. It first hands execution
 * to the Node selected by the user's login shell, then checks that Node's
 * version and dynamically imports the real hook — deferring the sqlite load
 * until the check has passed. (A dynamic import runs after this module's own
 * code; a static import would be hoisted and crash before the check.)
 *
 * Invoked as: node ./bundle/guard.js <hook-name>
 */
import { HOOK_CONTINUE_OUTPUT } from "../constants.js";
import { error } from "../logger.js";
import { MIN_NODE, nodeTooOld } from "../utils/node-version.js";
import { handOffToLoginShellNode } from "../utils/login-shell-node.js";

const hookName = process.argv[2];

// Re-run this guard under the login shell's Node when this one is too old.
const handedOff = handOffToLoginShellNode(process.argv, {
  nodeVersion: process.versions.node,
  execPath: process.execPath,
  env: process.env,
});
if (handedOff !== undefined) process.exit(handedOff);

if (nodeTooOld(process.versions.node)) {
  const msg =
    `[langsmith] Node ${process.versions.node} at ${process.execPath} is too old for tracing ` +
    `(need >= ${MIN_NODE[0]}.${MIN_NODE[1]} for node:sqlite). This turn was NOT traced. ` +
    `The Node configured by your login shell could not be used; install Node >= ` +
    `${MIN_NODE[0]}.${MIN_NODE[1]} or check your shell startup files. See README troubleshooting.`;
  error(msg);
  console.error(msg);
  // Exit 0: a non-zero exit would make Cursor surface a hook failure every turn.
  if (hookName === "before-submit-prompt") process.stdout.write(HOOK_CONTINUE_OUTPUT);
  process.exit(0);
}

if (!hookName) {
  console.error("[langsmith] guard: missing hook name argument");
  process.exit(0);
}

// Defer loading the real (sqlite-importing) hooks until the version check passes.
// Resolve relative to this file so it works regardless of cwd.
await import(new URL("./hooks.js", import.meta.url).href).catch((err: unknown) => {
  console.error(`[langsmith] hook ${hookName} failed:`, err);
  if (hookName === "before-submit-prompt") process.stdout.write(HOOK_CONTINUE_OUTPUT);
  process.exit(0);
});
