import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as plugin from "@langchain/plugins-base/plugin";
import { createCaptureStore } from "@langchain/plugins-base/storage/capture";
import { createLifecycleBridge } from "@langchain/plugins-base/tracing/lifecycle";
import { tracerPaths } from "@langchain/plugins-base/tracer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { turnCaptures } from "../src/captures.js";
import { JOB_STORE_DIR_NAME, LS_INTEGRATION } from "../src/constants.js";
import { loadConfig } from "../src/config.js";
import { buildToolRuns, toolRunId, turnRunId } from "../src/langsmith.js";
import type { UploadJobContext } from "../src/models/job-context.js";
import { runEngineWorker, saveToolForUpload, saveTurnForUpload } from "../src/tracing-engine.js";
import { runTracerWorker, sendCursorNote } from "../src/tracer-hooks.js";
import { originFromConfig } from "../src/turn-origin.js";
import { storageRootFor, writerOptions } from "../src/writer-options.js";
import { conversation, loadState, saveState, T0, testConfig, tool, turn } from "./utils/state.js";

const engine = vi.hoisted(() => ({
  queueResults: [] as Array<{ status: string }>,
  recoveryReport: undefined as undefined | ((result: unknown) => void),
  reconstruct: undefined as undefined | ((job: unknown) => Promise<unknown>),
  warnings: [] as string[],
  queued: [] as Array<Record<string, unknown>>,
  captured: [] as unknown[],
  saved: new Map<string, { destinationFingerprint: string; turnEvidence: unknown }>(),
  queuedTurnsAtQueue: [] as string[][],
  attachments: [] as unknown[],
  attachmentLoads: 0,
  currentWriter: undefined as undefined | (() => unknown),
  hooks: undefined as unknown,
}));

vi.mock("../src/conversation-steps.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/conversation-steps.js")>()),
  resolveTurnHooks: () => engine.hooks,
}));

vi.mock("@langchain/plugins-base/plugin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@langchain/plugins-base/plugin")>()),
  launchDetachedWorker: async () => {
    throw new Error("Worker launch is held by the test");
  },
  openPluginSession: (options: {
    onRecoveryReport: (result: unknown) => void;
    reconstruct: (job: unknown) => Promise<unknown>;
    currentWriter: () => unknown;
  }) => {
    engine.currentWriter = options.currentWriter;
    engine.recoveryReport = options.onRecoveryReport;
    engine.reconstruct = options.reconstruct;
    return {
      sessionId: "c1",
      store: {
        read: async ({ eventId }: { eventId: string }) => engine.saved.get(eventId),
        readSettledTurn: async () => undefined,
      },
      fingerprint: "fingerprint",
      session: {
        capture: async (input: unknown) => {
          engine.captured.push(input);
          return { status: "published" };
        },
        queueReconstruction: async (input: Record<string, unknown>) => {
          engine.queued.push(input);
          engine.queuedTurnsAtQueue.push(
            Object.keys(loadState(config.stateFilePath).c1?.queued ?? {}),
          );
          return engine.queueResults.shift() ?? { status: "published" };
        },
        readSavedReconstructionWake: async () => undefined,
      },
    };
  },
}));
vi.mock("../src/logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/logger.js")>()),
  warn: (message: string) => engine.warnings.push(message),
}));
vi.mock("../src/attachments.js", () => ({
  resolveTurnAttachments: () => {
    engine.attachmentLoads += 1;
    return engine.attachments;
  },
}));

interface Output {
  eventId: string;
  submission: {
    operation: string;
    privacyMode?: string;
    run: { name?: string; end_time?: unknown; inputs?: unknown; outputs?: unknown };
    metadata: { base?: Record<string, unknown> };
  };
  dependencies?: Array<{ eventId: string }>;
}

let config = testConfig("/nonexistent/state.json");

const toolTurn: UploadJobContext = {
  kind: "stop",
  buffer: turn("g1", T0, {
    tracingMode: "full",
    prompt: "p",
    tools: [tool("t1", "Shell", T0 + 1000)],
  }),
  conversationId: "c1",
  turnNum: 1,
  origin: { project: "cursor" },
};

const toolSave: UploadJobContext = { ...toolTurn, kind: "tool", toolIndex: 0 };

async function build(): Promise<Output[]> {
  const input = engine.queued.at(-1)!;
  const job = { ...input, integration: "cursor", sessionId: "c1", accountFingerprint: "fp" };
  const result = (await engine.reconstruct!(job)) as { outputs: Output[] };
  return result.outputs;
}

async function saveTool(context: UploadJobContext): Promise<void> {
  saveState(config.stateFilePath, { c1: conversation([context.buffer]) });
  await saveToolForUpload(config, context);
}

async function saveToolEarly(fingerprint: string): Promise<string[]> {
  await saveTool(toolSave);
  const early = (await build()).map(({ eventId }) => eventId);
  for (const eventId of early) {
    engine.saved.set(eventId, { destinationFingerprint: fingerprint, turnEvidence: {} });
  }
  return early;
}

beforeEach(() => {
  config = testConfig(join(mkdtempSync(join(tmpdir(), "cursor-engine-")), "state.json"));
  engine.queued.length = 0;
  engine.queuedTurnsAtQueue.length = 0;
  engine.captured.length = 0;
  engine.saved.clear();
  engine.queueResults.length = 0;
  engine.warnings.length = 0;
  engine.attachments = [];
  engine.attachmentLoads = 0;
});

function repo(name: string): string {
  const cwd = mkdtempSync(join(tmpdir(), `cursor-${name}-`));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", "trunk");
  git("config", "user.name", "Repo Author");
  git("config", "user.email", "author@example.com");
  git("remote", "add", "origin", `git@github.com:acme/${name}.git`);
  git("commit", "-q", "--allow-empty", "-m", "c");
  return cwd;
}

describe("saving a turn for upload", () => {
  it("only queues a to-do for the uploader, and builds no runs in the hook", async () => {
    expect(await saveTurnForUpload(config, toolTurn)).toBe(true);
    expect(engine.captured).toEqual([]);
    expect(engine.queued).toHaveLength(1);
    expect(engine.queued[0].turnId).toBe(turnRunId("c1", "g1"));
    expect(engine.queuedTurnsAtQueue).toEqual([["g1"]]);
  });

  it("uploads a full turn muted once the managed file locks muting on", async () => {
    await saveTurnForUpload({ ...config, defaultMuted: true, locked: ["defaultMuted"] }, toolTurn);
    const modes = (await build()).map(({ submission }) => submission.privacyMode);
    expect(modes.length).toBeGreaterThan(0);
    expect(new Set(modes)).toEqual(new Set(["metadata"]));
  });

  it("keeps the turn for a later retry when the store does not take its to-do", async () => {
    engine.queueResults.push({ status: "failed" });
    expect(await saveTurnForUpload(config, toolTurn)).toBe(false);
    expect(engine.warnings.join("\n")).toContain("Keeping the turn for a later retry");
  });

  it("fills the session's repo and each tool's own repo in the uploader", async () => {
    const session = repo("widget");
    const other = repo("gadget");
    const tools = [tool("t1", "Read", T0 + 1000, { path: join(other, "a.ts") })];
    await saveTurnForUpload(config, {
      ...toolTurn,
      buffer: { ...toolTurn.buffer, tools },
      origin: { project: "cursor", customMetadata: { cwd: session, git_branch: "pinned" } },
    });
    const outputs = await build();
    const base = (name: string) =>
      outputs.find(({ submission }) => submission.run.name === name)!.submission.metadata.base;
    expect(base("Cursor Turn 1")).toMatchObject({
      repository_name: "acme/widget",
      git_branch: "pinned",
      ls_attribution_identifier: "Repo Author",
    });
    expect(base("Read")).toMatchObject({ repository_name: "acme/gadget" });
  });

  it("resolves a main-conversation tool's relative path in its own workspace", async () => {
    const session = mkdtempSync(join(tmpdir(), "cursor-plain-"));
    const other = repo("gadget");
    writeFileSync(join(other, "a.ts"), "");
    const own = { ...tool("t1", "Read", T0 + 1000, { path: "a.ts" }), workspace_root: other };
    await saveTurnForUpload(config, {
      ...toolTurn,
      buffer: { ...toolTurn.buffer, tools: [own] },
      origin: { project: "cursor", customMetadata: { cwd: session } },
    });
    const outputs = await build();
    const repoOf = (name: string) =>
      outputs.find(({ submission }) => submission.run.name === name)!.submission.metadata.base
        ?.repository_name;
    expect([repoOf("Cursor Turn 1"), repoOf("Read")]).toEqual(["acme/gadget", "acme/gadget"]);
  });

  it("finds the repo from real Cursor's path keys and from a subagent's own workspace", async () => {
    const session = repo("widget");
    const other = repo("gadget");
    const inOther = { workspace_root: other };
    const tools = [
      tool("t1", "Glob", T0 + 1000, { target_directory: other }),
      tool("t2", "Shell", T0 + 2000, { working_directory: other }),
    ];
    const subTool = { ...tool("t3", "Shell", T0 + 3000, { command: "ls" }), ...inOther };
    const subagents = [
      { subagent_id: "s1", subagent_type: "explore", task: "t", startMs: T0, tools: [subTool] },
    ];
    await saveTurnForUpload(config, {
      ...toolTurn,
      buffer: { ...toolTurn.buffer, tools, subagents },
      origin: { project: "cursor", customMetadata: { cwd: session } },
    });
    const repos = (await build())
      .filter(({ submission }) => ["Glob", "Shell"].includes(submission.run.name ?? ""))
      .map(({ submission }) => submission.metadata.base?.repository_name);
    expect(repos).toEqual(["acme/gadget", "acme/gadget", "acme/gadget"]);
  });
});

it.skipIf(process.platform === "win32")(
  "gives the uploader's saved work no destination while the managed file is broken",
  async () => {
    await saveTurnForUpload(config, toolTurn);
    const managed = join(process.env.LS_TEST_ACCOUNT_HOME!, ".langsmith-plugins");
    mkdirSync(managed, { recursive: true });
    writeFileSync(join(managed, "managed.json"), "{}");
    try {
      expect(engine.currentWriter!()).toBeUndefined();
    } finally {
      rmSync(join(managed, "managed.json"));
    }
  },
);

it.each([
  ["old state with tool workspace evidence", false],
  ["new state with a different launch destination", true],
])(
  "recovers in the saved workspace: %s",
  async (_scenario, newOrigin) => {
    const actual = await vi.importActual<typeof import("@langchain/plugins-base/plugin")>(
      "@langchain/plugins-base/plugin",
    );
    const shared = dirname(config.stateFilePath);
    const stateFile = join(shared, "langsmith_state.json");
    const cwd = join(shared, "original");
    const otherWorkspace = join(shared, "other");
    mkdirSync(cwd);
    mkdirSync(otherWorkspace);
    const uploads: string[] = [];
    const posted: string[] = [];
    const patched: string[] = [];
    const server = createServer(async (request, response) => {
      if (request.method === "POST") {
        uploads.push(request.url ?? "");
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const batch = JSON.parse(Buffer.concat(chunks).toString()) as {
          post?: { id: string }[];
          patch?: { id: string }[];
        };
        posted.push(...(batch.post ?? []).map(({ id }) => id));
        patched.push(...(batch.patch ?? []).map(({ id }) => id));
      }
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const endpoint = `http://127.0.0.1:${port}`;
    const openSession = vi
      .spyOn(plugin, "openPluginSession")
      .mockImplementation(actual.openPluginSession);
    vi.stubEnv("HOME", shared);
    vi.stubEnv("TRACE_TO_LANGSMITH", undefined);
    vi.stubEnv("LANGSMITH_CURSOR_API_KEY", "synthetic-key");
    vi.stubEnv("LANGSMITH_CURSOR_ENDPOINT", undefined);
    vi.stubEnv("LANGSMITH_CURSOR_STATE_FILE", stateFile);
    const paths = tracerPaths(shared);
    mkdirSync(paths.folder);
    const migrate = () => {
      appendFileSync(paths.notes, '{"stopWorker":true}\n');
      return runTracerWorker(otherWorkspace);
    };
    const settings = (workspace: string, enabled: boolean, apiUrl = endpoint) =>
      writeFileSync(
        join(workspace, "langsmith-plugins.json"),
        JSON.stringify({ enabled, api_url: apiUrl, metadata: { cwd: otherWorkspace } }),
      );
    try {
      settings(cwd, true);
      settings(otherWorkspace, true, newOrigin ? `${endpoint}/other` : endpoint);
      const enabledConfig = loadConfig({ cwd });
      expect(enabledConfig.customMetadata.cwd).toBe(otherWorkspace);
      const context = newOrigin
        ? { ...toolTurn, origin: originFromConfig(enabledConfig, {}) }
        : {
            ...toolTurn,
            origin: { ...toolTurn.origin, customMetadata: { cwd: otherWorkspace } },
          };
      expect(await saveTurnForUpload(enabledConfig, context)).toBe(true);
      const queued = loadState(stateFile).c1.queued;
      expect(queued?.g1).toBeDefined();
      expect(queued?.g1.outputEventIds).toBeUndefined();

      const open = turn("g2", Date.now(), {
        tracingMode: "full",
        prompt: "still open",
        origin: { project: "cursor", customMetadata: { cwd: otherWorkspace } },
        tools: [
          { ...tool("t2", "Shell", Date.now()), workspace_root: cwd },
          tool("t3", "Shell", Date.now()),
        ],
      });
      const savedOpen = { ...toolTurn, buffer: open, turnNum: 2 };
      const rootId = turnRunId("c1", "g2");
      const storage = storageRootFor(enabledConfig);
      const captureIds = async (directory?: typeof JOB_STORE_DIR_NAME) =>
        (await createCaptureStore(storage, directory).enumerate(LS_INTEGRATION, "c1"))
          .map(({ record }) => record.eventId)
          .sort();
      if (!newOrigin) {
        saveState(stateFile, { c1: { ...loadState(stateFile).c1, turns: { g2: open } } });
        const bridge = createLifecycleBridge({
          storageRoot: storage,
          integration: LS_INTEGRATION,
          sessionId: "c1",
          writer: writerOptions(enabledConfig, "cursor"),
        });
        for (const captured of turnCaptures(buildToolRuns(savedOpen, 0))) {
          expect((await bridge.capture(captured)).status).toBe("published");
        }
        await saveToolForUpload(enabledConfig, { ...savedOpen, kind: "tool", toolIndex: 1 });
      }
      const savedCaptures = await captureIds();
      const savedJobs = await captureIds(JOB_STORE_DIR_NAME);

      settings(cwd, false);
      await runEngineWorker(enabledConfig, "c1");
      await migrate();
      expect(uploads).toEqual([]);
      expect(loadState(stateFile).c1?.queued).toEqual(queued);
      expect(engine.warnings).toContain("The uploader for c1 stopped with scope-mismatch");

      await migrate();
      expect(uploads).toEqual([]);
      expect(await captureIds()).toEqual(savedCaptures);
      expect(await captureIds(JOB_STORE_DIR_NAME)).toEqual(savedJobs);

      if (newOrigin) {
        settings(cwd, true, `${endpoint}/changed`);
        await migrate();
        expect(uploads).toEqual([]);
        expect(loadState(stateFile).c1?.queued).toEqual(queued);
      }

      settings(cwd, true);
      if (newOrigin) {
        const state = loadState(stateFile);
        saveState(stateFile, {
          c1: {
            ...state.c1,
            turns: {
              g2: { ...open, origin: { project: "cursor", workspace: otherWorkspace }, tools: [] },
            },
          },
        });
        await migrate();
        expect(uploads).toEqual([]);
        expect(loadState(stateFile).c1?.queued).toEqual(queued);
        expect(await captureIds(JOB_STORE_DIR_NAME)).toEqual(savedJobs);
        saveState(stateFile, state);
      }
      await migrate();
      expect(uploads.length).toBeGreaterThan(0);
      expect([...new Set(uploads)]).toEqual(["/runs/batch"]);
      expect(existsSync(stateFile)).toBe(false);
      if (!newOrigin) {
        const patchedBeforeStop = patched.length;
        await sendCursorNote(
          { conversation_id: "c1", generation_id: "g2", model: "m", hook_event_name: "stop" },
          enabledConfig,
          "full",
        );
        await migrate();
        expect(patched.slice(patchedBeforeStop)).toContain(rootId);
        for (const id of [rootId, toolRunId("c1", open, 0), toolRunId("c1", open, 1)])
          expect(posted.filter((value) => value === id)).toHaveLength(1);
      }
    } finally {
      openSession.mockRestore();
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(shared, { recursive: true, force: true });
    }
  },
  10_000,
);

describe("retrying a turn the uploader already started", () => {
  it("rebuilds the same runs even though some were saved by the attempt that died", async () => {
    await saveTurnForUpload(config, toolTurn);
    const first = (await build()).map(({ eventId }) => eventId);
    for (const eventId of first.slice(0, 2)) {
      engine.saved.set(eventId, {
        destinationFingerprint: "fingerprint",
        turnEvidence: { closureState: "authoritative" },
      });
    }
    expect((await build()).map(({ eventId }) => eventId)).toEqual(first);
  });

  it("ends the turn when the hook saved it, not when the uploader builds it", async () => {
    const savedAt = Date.now();
    await saveTurnForUpload(config, toolTurn);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(savedAt + 3_600_000);
    try {
      const [root] = await build();
      const end = root.submission.run.end_time;
      expect(typeof end === "number" ? end : Date.parse(String(end))).toBeLessThan(
        savedAt + 60_000,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("rebuilds the same tool runs after the attempt that died saved the root", async () => {
    await saveTool(toolSave);
    const first = (await build()).map(({ eventId }) => eventId);
    engine.saved.set(first[0], { destinationFingerprint: "fingerprint", turnEvidence: {} });
    expect((await build()).map(({ eventId }) => eventId)).toEqual(first);
  });
});

describe("saving a turn whose tool was saved before stop", () => {
  it("updates the saved root instead of saving it again, and skips the saved tool", async () => {
    const [rootPost, toolPost] = await saveToolEarly("fingerprint");
    await saveTurnForUpload(config, toolTurn);
    const outputs = await build();
    const sent = outputs.map(({ eventId }) => eventId);
    expect(sent).toContain(rootPost.replace("post:", "patch:"));
    expect(sent).not.toContain(rootPost);
    expect(sent).not.toContain(toolPost);
    const patch = outputs.find(({ eventId }) => eventId.startsWith("patch:"));
    expect(patch?.dependencies?.map(({ eventId }) => eventId)).toEqual([rootPost]);
  });

  it("leaves a root alone once a saved copy already closed it", async () => {
    const [rootPost] = await saveToolEarly("fingerprint");
    const closed = {
      destinationFingerprint: "fingerprint",
      turnEvidence: { closureState: "authoritative" },
    };
    engine.saved.set(rootPost, closed);
    await saveTurnForUpload(config, toolTurn);
    expect((await build()).filter(({ eventId }) => eventId.startsWith("patch:"))).toEqual([]);
  });

  it("still gives the uploader a run when stop finds every run already saved", async () => {
    await saveTurnForUpload(config, toolTurn);
    for (const { eventId } of await build()) {
      engine.saved.set(eventId, {
        destinationFingerprint: "fingerprint",
        turnEvidence: { closureState: "authoritative" },
      });
    }
    await saveTurnForUpload(config, toolTurn);
    expect((await build()).map(({ eventId }) => eventId.split(":")[0])).toEqual(["patch"]);
  });

  it("puts the prompt's attachments on a root saved before stop", async () => {
    engine.attachments = [{ type: "image", mime_type: "image/png", base64: "QVRUQUNI" }];
    config = { ...config, attachmentsEnabled: true };
    await saveTool(toolSave);
    expect(JSON.stringify((await build())[0].submission)).toContain("QVRUQUNI");
  });

  it.each([
    ["full", 1],
    ["metadata", 0],
  ] as const)("loads attachments for an early %s root only in full mode", async (mode, loads) => {
    config = { ...config, attachmentsEnabled: true };
    await saveTool({
      ...toolSave,
      buffer: { ...toolTurn.buffer, tracingMode: mode },
    });
    await build();
    expect(engine.attachmentLoads).toBe(loads);
  });

  it("finishes a tool to-do with nothing once its turn has left the state file", async () => {
    await saveTool(toolSave);
    saveState(config.stateFilePath, {});
    expect(await build()).toEqual([]);
  });

  it("builds the turn's root with the model the tool hook saw", async () => {
    await saveTool({ ...toolSave, buffer: { ...toolTurn.buffer, model: "seen-model" } });
    saveState(config.stateFilePath, {
      c1: conversation([{ ...toolTurn.buffer, model: "later-model" }]),
    });
    const [root] = await build();
    expect(JSON.stringify(root.submission.metadata)).toContain("seen-model");
  });

  it("names the turn's saved root as the parent of an early tool run", async () => {
    const [rootPost] = await saveToolEarly("fingerprint");
    const tools = [...toolTurn.buffer.tools, tool("t2", "Read", T0 + 2000)];
    await saveTool({
      ...toolSave,
      buffer: { ...toolTurn.buffer, tools },
      toolIndex: 1,
    });
    const [later] = await build();
    expect(later.dependencies?.map(({ eventId }) => eventId)).toEqual([rootPost]);
  });

  it("leaves a later tool for stop while the turn's root belongs to another account", async () => {
    await saveToolEarly("other-account");
    const tools = [...toolTurn.buffer.tools, tool("t2", "Read", T0 + 2000)];
    const queued = engine.queued.length;
    await saveTool({
      ...toolSave,
      buffer: { ...toolTurn.buffer, tools },
      toolIndex: 1,
    });
    expect(engine.queued).toHaveLength(queued);
  });
});

describe("saving a turn with hook output", () => {
  const hook = (name: string) => ({ name, output: `${name} text` });
  const promptHooks = [hook("beforeSubmitPrompt"), hook("stop")];
  const toolHooks = [hook("preToolUse"), hook("postToolUse")];

  const hooks = {
    inputs: [promptHooks[0]],
    outputs: [promptHooks[1]],
    tools: new Map([["t1", { inputs: [toolHooks[0]], outputs: [toolHooks[1]] }]]),
  };

  it("uploads exactly what it would with no hooks when hook capture is off", async () => {
    const uploads = async (found: unknown) => {
      engine.hooks = found;
      engine.saved.clear();
      await saveTool(toolSave);
      const early = await build();
      for (const { eventId } of early) {
        engine.saved.set(eventId, { destinationFingerprint: "fingerprint", turnEvidence: {} });
      }
      await saveTurnForUpload(config, toolTurn);
      return [...early, ...(await build())];
    };
    vi.useFakeTimers({ toFake: ["Date"], now: T0 + 5000 });
    try {
      expect(await uploads(hooks)).toEqual(await uploads(undefined));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["stop", "sweep"] as const)(
    "uploads tools finished at %s with their own hooks, and the turn's hooks on the turn",
    async (kind) => {
      engine.hooks = hooks;
      config = { ...config, captureHookOutputs: true };
      const failed = { ...toolTurn.buffer.tools[0], error: "failed" };
      const buffer = { ...toolTurn.buffer, tools: [failed, tool("t2", "Read", T0 + 2000)] };
      await saveTool({ ...toolSave, buffer });
      expect(engine.queued).toEqual([]);
      await saveTurnForUpload(config, { ...toolTurn, kind, buffer });
      const runs = (await build()).map(({ submission }) => submission.run);
      expect(runs.find(({ name }) => name === "Shell")).toMatchObject({
        end_time: expect.anything(),
        inputs: { hooks: [toolHooks[0]] },
        outputs: { hooks: [toolHooks[1]] },
      });
      expect(runs.find(({ name }) => name === "Read")?.outputs).not.toHaveProperty("hooks");
      expect(runs[0]).toMatchObject({
        inputs: { hooks: [promptHooks[0]] },
        outputs: { hooks: [promptHooks[1]] },
      });
    },
  );
});

describe("the background recovery report", () => {
  it.each(["partial", "failed"])("warns when older conversations are %s", async (status) => {
    await saveTurnForUpload(config, toolTurn);
    engine.recoveryReport!({ status });
    expect(engine.warnings.join("\n")).toContain("Could not upload every older conversation");
  });

  it.each(["completed", "scope-mismatch"])("stays quiet when it is %s", async (status) => {
    await saveTurnForUpload(config, toolTurn);
    engine.recoveryReport!({ status });
    expect(engine.warnings).toEqual([]);
  });
});
