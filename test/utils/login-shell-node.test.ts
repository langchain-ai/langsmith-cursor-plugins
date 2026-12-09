import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  handOffToLoginShellNode,
  NODE_PROBE_FAILURE_TTL_MS,
  resolveLoginShellNode,
} from "../../src/utils/login-shell-node.js";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

function executable(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function fakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "langsmith-login-shell-node-"));
  vi.stubEnv("HOME", home);
  mkdirSync(join(home, ".cursor"));
  return home;
}

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(process.platform === "win32")("login shell node handoff", () => {
  it("hands a too-old guard to the login shell's node and never runs a path from the old cache", () => {
    const home = fakeHome();
    const substitute = executable(home, "substitute-node", `touch "${home}/substitute-ran"`);
    writeFileSync(
      join(home, ".cursor", "langsmith_node.json"),
      JSON.stringify({
        node_path: substitute,
        expire_at: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    const shellNode = executable(
      home,
      "shell-node",
      `echo "$LANGSMITH_CURSOR_NODE_HANDOFF $*" > "${home}/shell-node-ran"; exit 7`,
    );
    const shell = executable(
      home,
      "sh",
      `echo "startup noise"; echo "__LANGSMITH_SHELL_NODE_EXECUTABLE__${shellNode}"`,
    );

    const status = handOffToLoginShellNode(
      ["/old/node", "/plugin/bundle/guard.js", "stop"],
      { nodeVersion: "20.0.0", execPath: "/old/node", env: { ...process.env, HOME: home } },
      shell,
    );

    expect(status).toBe(7);
    expect(readFileSync(join(home, "shell-node-ran"), "utf8").trim()).toBe(
      "1 /plugin/bundle/guard.js stop",
    );
    expect(existsSync(join(home, "substitute-ran"))).toBe(false);
  });

  it("leaves a new enough node, or one already handed off, where it is", () => {
    const home = fakeHome();
    const shell = executable(home, "sh", `touch "${home}/shell-ran"`);
    const current = { execPath: "/node", env: { ...process.env } };
    expect(
      handOffToLoginShellNode(["/node", "guard.js"], { ...current, nodeVersion: "22.13.0" }, shell),
    ).toBeUndefined();
    expect(
      handOffToLoginShellNode(
        ["/node", "guard.js"],
        { ...current, nodeVersion: "20.0.0", env: { LANGSMITH_CURSOR_NODE_HANDOFF: "1" } },
        shell,
      ),
    ).toBeUndefined();
    expect(existsSync(join(home, "shell-ran"))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("login shell probe failures", () => {
  it("skips the probe for an hour after it fails, then tries again", () => {
    const home = fakeHome();
    const failureFile = join(home, ".cursor", "langsmith_node_probe_failed.json");
    const failing = executable(home, "failing", `echo x >> "${home}/probes"; exit 1`);

    expect(resolveLoginShellNode(failing, failureFile, NOW)).toBeUndefined();
    expect(JSON.parse(readFileSync(failureFile, "utf8"))).toEqual({
      expire_at: new Date(NOW + NODE_PROBE_FAILURE_TTL_MS).toISOString(),
    });
    expect(resolveLoginShellNode(failing, failureFile, NOW + 1_000)).toBeUndefined();
    expect(readFileSync(join(home, "probes"), "utf8")).toBe("x\n");

    const working = executable(
      home,
      "working",
      'echo "__LANGSMITH_SHELL_NODE_EXECUTABLE__/opt/node"',
    );
    expect(resolveLoginShellNode(working, failureFile, NOW + NODE_PROBE_FAILURE_TTL_MS)).toBe(
      "/opt/node",
    );
  });

  it("treats a shell that prints no node path as a failed probe", () => {
    const home = fakeHome();
    const failureFile = join(home, ".cursor", "langsmith_node_probe_failed.json");
    expect(resolveLoginShellNode(executable(home, "quiet", "echo hello"), failureFile, NOW)).toBe(
      undefined,
    );
    expect(existsSync(failureFile)).toBe(true);
  });
});
