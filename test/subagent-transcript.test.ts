import { describe, it, expect } from "vitest";
import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseSubagentTranscript } from "../src/normalize.js";
import { resolveSubagentTranscript } from "../src/subagent-transcript.js";
import { LINE_READ_CHUNK_BYTES } from "../src/constants.js";
import { readLines } from "../src/utils/files.js";

const PARENT_CONV = "6bd3db3e-e838-485e-befc-b5f0d05b18cd";
const CHILD_CONV = "3e6a5f09-8e10-4614-8714-152f3cc1b719";
const PARENT_TRANSCRIPT = join(
  process.cwd(),
  `test/fixtures/agent-transcripts/${PARENT_CONV}/${PARENT_CONV}.jsonl`,
);
const CHILD_TRANSCRIPT = join(
  process.cwd(),
  `test/fixtures/agent-transcripts/${PARENT_CONV}/subagents/${CHILD_CONV}.jsonl`,
);
const SAME_TASK_PARENT = join(
  process.cwd(),
  "test/fixtures/agent-transcripts/da874f6d-3473-4f5f-9d0f-67f3200067cd/da874f6d-3473-4f5f-9d0f-67f3200067cd.jsonl",
);
const SAME_TASK_CHILDREN = [
  "603582ac-e55a-4a21-9e63-95a3625c5601",
  "ebbea2c2-c3ca-45ee-8936-3b849f7b18ca",
];

function rows(path: string): unknown[] {
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

describe("parseSubagentTranscript", () => {
  const parsed = parseSubagentTranscript(rows(CHILD_TRANSCRIPT));

  it("extracts the subagent's internal tool calls", () => {
    expect(parsed.toolCalls.length).toBeGreaterThan(0);
    const names = new Set(parsed.toolCalls.map((t) => t.name));
    expect(names).toContain("Read");
    expect(names).toContain("Glob");
    expect(names).toContain("Grep");
  });

  it("drops UI-only pseudo-tools", () => {
    expect(parsed.toolCalls.some((t) => t.name === "UpdateCurrentStep")).toBe(false);
  });

  it("recovers the subagent's final answer text", () => {
    expect(parsed.resultText && parsed.resultText.length).toBeGreaterThan(0);
    expect(parsed.resultText).not.toContain("[REDACTED]");
  });

  it("ignores malformed / non-assistant rows gracefully", () => {
    expect(parseSubagentTranscript([null, 42, { role: "user" }, "x"]).toolCalls).toEqual([]);
  });
});

describe("resolveSubagentTranscript", () => {
  it("opens the transcript Cursor names and returns the child conv id", () => {
    const resolved = resolveSubagentTranscript(PARENT_TRANSCRIPT, CHILD_CONV);
    expect(resolved).toEqual({
      childConversationId: CHILD_CONV,
      ...parseSubagentTranscript(rows(CHILD_TRANSCRIPT)),
    });
    expect(resolved!.toolCalls.length).toBeGreaterThan(0);
  });

  it("tells apart two subagents that ran the same task", () => {
    for (const child of SAME_TASK_CHILDREN) {
      const file = join(dirname(SAME_TASK_PARENT), "subagents", `${child}.jsonl`);
      expect(resolveSubagentTranscript(SAME_TASK_PARENT, child)).toEqual({
        childConversationId: child,
        ...parseSubagentTranscript(rows(file)),
      });
    }
  });

  it("opens the named transcript when tasks differ only after 120 characters", () => {
    const subagents = join(mkdtempSync(join(tmpdir(), "subagents-")), "subagents");
    mkdirSync(subagents);
    const shared = "x".repeat(130);
    for (const [name, suffix, answer] of [
      ["older", " one", "first answer"],
      ["newer", " two", "second answer"],
    ]) {
      const ask = { role: "user", message: { content: [{ type: "text", text: shared + suffix }] } };
      const reply = { role: "assistant", message: { content: [{ type: "text", text: answer }] } };
      writeFileSync(
        join(subagents, `${name}.jsonl`),
        `${JSON.stringify(ask)}\n${JSON.stringify(reply)}\n`,
      );
    }
    utimesSync(join(subagents, "older.jsonl"), 1, 1);
    const resolved = resolveSubagentTranscript(join(subagents, "..", "parent.jsonl"), "older");
    expect(resolved?.resultText).toBe("first answer");
  });

  it("links nothing when Cursor does not name the child", () => {
    expect(resolveSubagentTranscript(PARENT_TRANSCRIPT, undefined)).toBeUndefined();
  });

  it("refuses a child id that would leave the subagents folder", () => {
    expect(resolveSubagentTranscript(PARENT_TRANSCRIPT, `../${PARENT_CONV}`)).toBeUndefined();
  });

  it("returns undefined when the subagents directory is absent", () => {
    expect(resolveSubagentTranscript("/nonexistent/path/conv.jsonl", CHILD_CONV)).toBeUndefined();
  });

  it("returns undefined for a null transcript path", () => {
    expect(resolveSubagentTranscript(null, CHILD_CONV)).toBeUndefined();
  });
});

describe("readLines", () => {
  it("yields the same lines as splitting the whole file", () => {
    const path = join(mkdtempSync(join(tmpdir(), "read-lines-")), "rows.jsonl");
    const long = "é".repeat(LINE_READ_CHUNK_BYTES);
    writeFileSync(path, `first!\n${long}\n\nmiddle ✓\nlast`);
    expect([...readLines(path)]).toEqual(readFileSync(path, "utf-8").split("\n"));
  });
});
