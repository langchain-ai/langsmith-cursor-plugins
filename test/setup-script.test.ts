import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "docs/cloud-agents");
const script = readFileSync(join(root, "scripts/setup-cloud-agents.sh"), "utf8");
const ours = JSON.parse(readFileSync(join(source, "hooks.json"), "utf8"));
const launcher = readFileSync(join(source, "langsmith-cloud.sh"), "utf8");
const lint = { command: "./lint.sh" };

function tool(name: string): string {
  for (const dir of process.env.PATH!.split(delimiter))
    if (existsSync(join(dir, name))) return join(dir, name);
  throw new Error(`${name} isn't on PATH`);
}

function setup(runtime: string | undefined, hooksFile?: string, input = script, folder = "") {
  const repo = mkdtempSync(join(tmpdir(), "cursor setup "));
  const bin = mkdtempSync(join(tmpdir(), "cursor setup bin "));
  for (const name of ["cat", "mkdir", "git", runtime].filter(Boolean) as string[])
    symlinkSync(name === "node" ? process.execPath : tool(name), join(bin, name));
  writeFileSync(
    join(bin, "curl"),
    "#!/bin/sh\nfor url; do :; done\n" +
      'case "$url" in https://raw.githubusercontent.com/langchain-ai/langsmith-cursor-plugins/main/docs/cloud-agents/*) ;; *) exit 22 ;; esac\n' +
      `cat '${source}'/"\${url##*/}"\n`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  if (hooksFile !== undefined) {
    mkdirSync(join(repo, ".cursor"));
    writeFileSync(join(repo, ".cursor/hooks.json"), hooksFile);
  }
  const env = { PATH: bin, HOME: mkdtempSync(join(tmpdir(), "cursor setup home ")) };
  if (folder) {
    spawnSync(tool("git"), ["init", "-q"], { cwd: repo, env });
    mkdirSync(join(repo, folder));
  }
  const run = spawnSync(tool("sh"), { cwd: join(repo, folder), input, encoding: "utf8", env });
  const read = (name: string) =>
    existsSync(join(repo, ".cursor", name))
      ? readFileSync(join(repo, ".cursor", name), "utf8")
      : undefined;
  return { run, hooks: read("hooks.json"), launcher: read("langsmith-cloud.sh") };
}

const withLint = JSON.stringify({
  version: 1,
  hooks: { stop: [lint], beforeShellExecution: [lint] },
});
const merged = {
  version: 1,
  hooks: { ...ours.hooks, stop: [lint, ...ours.hooks.stop], beforeShellExecution: [lint] },
};

it("adds both files and the opt-in secret to a repo with no .cursor folder", () => {
  const { run, hooks, launcher: added } = setup(undefined);
  expect(run.status, run.stderr).toBe(0);
  expect(JSON.parse(hooks!)).toEqual(ours);
  expect(added).toBe(launcher);
  expect(run.stdout).toContain("LANGSMITH_CURSOR_CLOUD_AGENT=true");
});

it("installs at the repo root when run from a subfolder", () => {
  const { run, launcher: added } = setup(undefined, undefined, script, "packages");
  expect(run.status, run.stderr).toBe(0);
  expect(added).toBe(launcher);
});

it("writes nothing when the download stops before the last line", () => {
  const cut = script.slice(0, script.trimEnd().lastIndexOf("\n"));
  const { run, hooks, launcher: added } = setup(undefined, undefined, cut);
  expect(run.status, run.stderr).toBe(0);
  expect([hooks, added]).toEqual([undefined, undefined]);
});

it("keeps a repo's own hooks when it adds ours", () => {
  const { run, hooks } = setup("node", withLint);
  expect(run.status, run.stderr).toBe(0);
  expect(JSON.parse(hooks!)).toEqual(merged);
});

it.runIf(process.platform === "darwin")("merges with osascript on a Mac without Node", () => {
  const { run, hooks } = setup("osascript", withLint);
  expect(run.status, run.stderr).toBe(0);
  expect(JSON.parse(hooks!)).toEqual(merged);
});

it("leaves a hooks file that already has ours untouched", () => {
  const file = JSON.stringify({
    ...ours,
    hooks: { ...ours.hooks, stop: [...ours.hooks.stop, lint] },
  });
  const { run, hooks } = setup("node", file);
  expect(run.status, run.stderr).toBe(0);
  expect(hooks).toBe(file);
});

it.each(["{ not json", "[]", '{"hooks":[]}'])("refuses to touch the hooks file %s", (file) => {
  const { run, hooks, launcher: added } = setup("node", file);
  expect(run.status).toBe(1);
  expect(hooks).toBe(file);
  expect(added).toBeUndefined();
});

it("fails without changing anything when there's no way to merge", () => {
  const { run, hooks, launcher: added } = setup(undefined, withLint);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("Node.js");
  expect(hooks).toBe(withLint);
  expect(added).toBeUndefined();
});
