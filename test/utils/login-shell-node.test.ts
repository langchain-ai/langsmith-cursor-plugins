import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveLoginShellNode } from "../../src/utils/login-shell-node.js";

function executable(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(process.platform === "win32")("login shell node", () => {
  it("asks the login shell every time and never runs a node path left in the old cache", () => {
    const home = mkdtempSync(join(tmpdir(), "langsmith-login-shell-node-"));
    vi.stubEnv("HOME", home);
    const planted = join(home, "planted-ran");
    const substitute = executable(home, "substitute-node", `touch "${planted}"; exit 0`);
    mkdirSync(join(home, ".cursor"));
    writeFileSync(
      join(home, ".cursor", "langsmith_node.json"),
      JSON.stringify({
        node_path: substitute,
        expire_at: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    const shell = executable(
      home,
      "sh",
      'echo "startup noise"; echo "__LANGSMITH_SHELL_NODE_EXECUTABLE__/opt/node/bin/node"',
    );

    expect(resolveLoginShellNode(shell)).toBe("/opt/node/bin/node");
    expect(existsSync(planted)).toBe(false);
  });

  it("returns nothing when the login shell does not print a node path", () => {
    const dir = mkdtempSync(join(tmpdir(), "langsmith-login-shell-node-"));
    expect(resolveLoginShellNode(executable(dir, "sh", "exit 1"))).toBeUndefined();
    expect(resolveLoginShellNode(executable(dir, "quiet", "echo hello"))).toBeUndefined();
  });
});
