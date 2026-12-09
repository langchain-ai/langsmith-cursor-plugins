import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { NODE_PROBE_FAILURE_FILE_NAME } from "../constants.js";
import { nodeTooOld } from "./node-version.js";

const LOGIN_SHELL_NODE_MARKER = "__LANGSMITH_SHELL_NODE_EXECUTABLE__";
const LOGIN_SHELL_TIMEOUT_MS = 10_000;
export const NODE_PROBE_FAILURE_TTL_MS = 60 * 60 * 1_000;
export const NODE_HANDOFF_ENV = "LANGSMITH_CURSOR_NODE_HANDOFF";

function probeFailureFile(): string {
  return join(homedir(), ".cursor", NODE_PROBE_FAILURE_FILE_NAME);
}

/**
 * Resolve the Node binary selected by the current user's login shell. Cursor
 * is commonly launched without the PATH changes made by nvm, mise, or asdf,
 * so the Node which starts the guard may not be the Node used in a terminal.
 *
 * A found path is never cached: a path read back from a file in the user's
 * home directory would be executed without anything showing it is the Node the
 * shell would pick. Only a failed probe is remembered, as an expiry time with
 * no path, so a shell that hangs at startup doesn't cost every hook the full
 * timeout.
 */
export function resolveLoginShellNode(
  loginShell: string = userInfo().shell || process.env.SHELL || "/bin/sh",
  failureFile = probeFailureFile(),
  now = Date.now(),
): string | undefined {
  if (recentProbeFailure(failureFile, now)) return undefined;
  try {
    const shellName = loginShell.split("/").pop();
    const probe = `node -e 'process.stdout.write("${LOGIN_SHELL_NODE_MARKER}" + process.execPath + "\\n")'`;
    const shellArgs =
      shellName === "fish"
        ? ["--login", "--interactive", "--command", probe]
        : shellName === "bash" || shellName === "zsh" || shellName === "ksh"
          ? ["-l", "-i", "-c", probe]
          : ["-l", "-c", probe];

    // Shell startup files sometimes print messages. Only accept text following
    // our marker, and suppress startup stderr so it cannot pollute hook output.
    const output = execFileSync(loginShell, shellArgs, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: LOGIN_SHELL_TIMEOUT_MS,
    });
    const markedLine = output.split(/\r?\n/).find((line) => line.includes(LOGIN_SHELL_NODE_MARKER));
    const executable = markedLine
      ?.slice(markedLine.indexOf(LOGIN_SHELL_NODE_MARKER) + LOGIN_SHELL_NODE_MARKER.length)
      .trim();
    if (executable) return executable;
  } catch {
    // Best effort: if login-shell resolution fails, continue with the Node
    // which Cursor used to launch the guard and let the version check explain.
  }
  recordProbeFailure(failureFile, now);
  return undefined;
}

/**
 * Re-run the guard under the login shell's Node when the current one is too
 * old. Returns the child's exit status, or undefined when there was no
 * handoff and the caller should carry on with the current Node.
 */
export function handOffToLoginShellNode(
  argv: readonly string[],
  current: { nodeVersion: string; execPath: string; env: NodeJS.ProcessEnv },
  loginShell?: string,
): number | undefined {
  if (current.env[NODE_HANDOFF_ENV] || !nodeTooOld(current.nodeVersion)) return undefined;
  const loginShellNode = resolveLoginShellNode(loginShell);
  if (!loginShellNode || loginShellNode === current.execPath) return undefined;
  try {
    // The environment marker makes the handoff one-shot even if the two
    // executable paths differ only by symlink.
    const result = spawnSync(loginShellNode, argv.slice(1), {
      env: { ...current.env, [NODE_HANDOFF_ENV]: "1" },
      stdio: "inherit",
    });
    if (result.error) return undefined;
    return result.status ?? 0;
  } catch {
    // A non-executable result should not prevent the current Node from
    // reaching the version check.
    return undefined;
  }
}

function recentProbeFailure(failureFile: string, now: number): boolean {
  try {
    const value = JSON.parse(readFileSync(failureFile, "utf8")) as { expire_at?: unknown };
    const expireAt = typeof value.expire_at === "string" ? Date.parse(value.expire_at) : NaN;
    return (
      Number.isFinite(expireAt) && expireAt > now && expireAt <= now + NODE_PROBE_FAILURE_TTL_MS
    );
  } catch {
    return false;
  }
}

function recordProbeFailure(failureFile: string, now: number): void {
  const temporaryFile = `${failureFile}.${process.pid}.${now}.tmp`;
  try {
    mkdirSync(dirname(failureFile), { recursive: true });
    const expireAt = new Date(now + NODE_PROBE_FAILURE_TTL_MS).toISOString();
    writeFileSync(temporaryFile, JSON.stringify({ expire_at: expireAt }) + "\n", { mode: 0o600 });
    renameSync(temporaryFile, failureFile);
  } catch {
    try {
      unlinkSync(temporaryFile);
    } catch {
      // The temporary file may not have been created.
    }
  }
}
