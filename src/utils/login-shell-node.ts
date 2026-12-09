import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";

const LOGIN_SHELL_NODE_MARKER = "__LANGSMITH_SHELL_NODE_EXECUTABLE__";
const LOGIN_SHELL_TIMEOUT_MS = 10_000;

/**
 * Resolve the Node binary selected by the current user's login shell. Cursor
 * is commonly launched without the PATH changes made by nvm, mise, or asdf,
 * so the Node which starts the guard may not be the Node used in a terminal.
 *
 * The answer is never cached: a path read back from a file in the user's home
 * directory would be executed without anything showing it is the Node the
 * shell would pick.
 */
export function resolveLoginShellNode(
  loginShell: string = userInfo().shell || process.env.SHELL || "/bin/sh",
): string | undefined {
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
    return executable || undefined;
  } catch {
    // Best effort: if login-shell resolution fails, continue with the Node
    // which Cursor used to launch the guard and let the version check explain.
    return undefined;
  }
}
