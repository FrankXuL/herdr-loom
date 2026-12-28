import assert from "node:assert/strict";
import test from "node:test";

import { findMatches, stepMatch } from "../mods/chat/find.js";
import { buildRows } from "../mods/chat/rows.js";

const rowsFor = (items) => buildRows(items, { phase: "idle", dialog: null });
const itemHits = (matches) => matches.map(({ itemId, field, offset }) => [itemId, field, offset]);

test("find matches case-insensitively across message, thinking, tool title, and output text", () => {
  const items = [
    { id: "u-1", kind: "user", text: "Needle and NEEDLE" },
    { id: "a-1", kind: "assistant", text: "A needle reply" },
    { id: "th-1", kind: "thinking", text: "needle thought" },
    { id: "tool-1", kind: "tool", name: "search", title: "Needle title", output: "tool needle output", detail: { type: "generic" } },
  ];
  const rows = rowsFor(items);
  const matches = findMatches("nEeDlE", items, rows);

  assert.deepEqual(itemHits(matches), [
    ["u-1", "text", 0],
    ["u-1", "text", 11],
    ["a-1", "text", 2],
    ["th-1", "text", 0],
    ["tool-1", "title", 0],
    ["tool-1", "output", 5],
  ]);
  assert.deepEqual(matches.map(({ rowId }) => rowId), [
    "u-1", "u-1", "g-a-1", "g-a-1", "g-a-1", "g-a-1",
  ]);
  assert.deepEqual(matches[2].expandKeys, ["g-a-1"], "assistant progress before tools is inside the same execution history");
  assert.deepEqual(matches[3].expandKeys, ["g-a-1", "th-1"], "thinking text is inside its collapsed card");
  assert.deepEqual(matches[5].expandKeys, ["g-a-1", "tool-1"], "tool output is inside its collapsed card");
});

test("find maps nested agent results to their top-level group and opens the ancestor cards", () => {
  const items = [
    { id: "u-1", kind: "user", text: "Review this" },
    { id: "agent-root", kind: "tool", name: "agent", title: "Review", detail: { type: "agent", description: "Beacon subagent" }, status: "done" },
    { id: "tool-sibling", kind: "tool", name: "read", title: "Sibling", detail: { type: "generic" }, status: "done" },
    { id: "agent-child", kind: "tool", parent: "agent-root", name: "search", title: "Search", output: "Found BEACON in the index", detail: { type: "generic" }, status: "done" },
    { id: "agent-grandchild", kind: "tool", parent: "agent-child", name: "bash", title: "Check", output: "beacon confirmed", detail: { type: "generic" }, status: "done" },
  ];
  const rows = rowsFor(items);
  const matches = findMatches("beacon", items, rows);

  assert.deepEqual(itemHits(matches), [
    ["agent-root", "title", 0],
    ["agent-child", "output", 6],
    ["agent-grandchild", "output", 0],
  ]);
  assert.deepEqual(matches.map(({ rowId, rowIndex }) => [rowId, rowIndex]), [
    ["g-agent-root", 1],
    ["g-agent-root", 1],
    ["g-agent-root", 1],
  ]);
  assert.deepEqual(matches[0].expandKeys, ["g-agent-root"]);
  assert.deepEqual(matches[1].expandKeys, ["g-agent-root", "kids:agent-root", "agent-child"]);
  assert.deepEqual(matches[2].expandKeys, ["g-agent-root", "kids:agent-root", "kids:agent-child", "agent-grandchild"]);
});

test("find takes an assistant progress hit to its execution group so the history can be expanded", () => {
  const items = [
    { id: "u", kind: "user", text: "ship" },
    { id: "progress", kind: "assistant", text: "Needle progress before the tool" },
    { id: "tool", kind: "tool", title: "Read", status: "completed" },
    { id: "answer", kind: "assistant", text: "Needle final answer", stopReason: "end_turn" },
  ];
  const rows = rowsFor(items);
  const matches = findMatches("needle", items, rows);
  assert.deepEqual(matches.map(({ itemId, rowId, expandKeys }) => [itemId, rowId, expandKeys]), [
    ["progress", "g-progress", ["g-progress"]],
    ["answer", "answer", []],
  ]);
});


test("empty queries clear matches and next or previous navigation wraps", () => {
  const items = [{ id: "u-1", kind: "user", text: "one one" }];
  const rows = rowsFor(items);
  const matches = findMatches("one", items, rows);

  assert.equal(findMatches("", items, rows).length, 0);
  assert.equal(findMatches(" ", items, rows).length, 1, "spaces are searchable text, not an empty query");
  assert.equal(stepMatch([], 0, 1), -1);
  assert.equal(stepMatch(matches, -1, 1), 0);
  assert.equal(stepMatch(matches, -1, -1), 1);
  assert.equal(stepMatch(matches, 0, -1), 1);
  assert.equal(stepMatch(matches, 1, 1), 0);
});


test("find omits nested matches with no visible row and ignores outputLines without rendered output", () => {
  const items = [
    { id: "u-1", kind: "user", text: "Needle" },
    { id: "orphan", kind: "tool", parent: "missing-agent", title: "Needle title", outputLines: [[{ text: "Needle output" }]], detail: { type: "generic" } },
  ];
  const matches = findMatches("needle", items, rowsFor(items));

  assert.deepEqual(itemHits(matches), [["u-1", "text", 0]]);
  assert.ok(matches.every(({ rowId, rowIndex }) => rowId && rowIndex >= 0));
});

test("find searches every Delegation Run's prompt, reply and error at its own turn", () => {
  const items = [
    { id: "u-1", kind: "user", text: "Start", ts: 10 },
    { id: "a-1", kind: "assistant", text: "Summary", ts: 40 },
  ];
  const runs = [
    { id: "run-a", sessionId: "s-1", ts: 20, provider: "codex", label: "codex #1", status: "completed", text: "Review the needle parser", result: "The needle parser looks fine" },
    { id: "run-b", sessionId: "s-1", ts: 30, provider: "codex", label: "codex #1", status: "failed", text: "Second pass", result: null, error: "needle parser crashed" },
  ];
  const rows = buildRows(items, { phase: "idle", dialog: null }, runs);
  const matches = findMatches("needle", items, rows, runs);

  assert.deepEqual(itemHits(matches), [
    ["run-a", "prompt", 11],
    ["run-a", "reply", 4],
    ["run-b", "error", 0],
  ]);
  assert.deepEqual(matches.map(({ rowId, rowIndex }) => [rowId, rowIndex]), [
    ["run-a", 1],
    ["reply-run-a", 2],
    ["reply-run-b", 4],
  ], "a hit lands on the prompt bubble or the reply block it was drawn in");
  assert.deepEqual(matches.map(({ expandKeys }) => expandKeys), [
    [], ["reply-folded:run-a"], [],
  ], "a reply search hit opens its manually folded body; prompts and errors are whole rows");
});

test("find reaches the separate partial body on a completed turn with no final reply", () => {
  const runs = [{ id: "run-partial", sessionId: "s-1", ts: 20, provider: "codex", label: "codex #1",
    status: "completed", noFinalReply: true, result: null, partial: "Needle progress before the final tool" }];
  const rows = buildRows([{ id: "u-1", kind: "user", text: "Start", ts: 10 }], { phase: "idle", dialog: null }, runs);
  const matches = findMatches("needle", [], rows, runs);
  assert.deepEqual(matches.map(({ itemId, rowId, field }) => [itemId, rowId, field]), [["run-partial", "reply-run-partial", "reply"]]);
});

test("find leaves a Delegation Run's activity pulse and unfinalized text unsearched", () => {
  const runs = [
    { id: "run-live", sessionId: "s-1", ts: 20, provider: "codex", label: "codex #1", status: "running", text: "", progress: "Running needle search", result: null, error: null },
  ];
  const items = [{ id: "u-1", kind: "user", text: "Start", ts: 10 }];
  const rows = buildRows(items, { phase: "working", dialog: null }, runs);

  assert.deepEqual(findMatches("needle", items, rows, runs), [],
    "a live pulse is activity, not a turn's prompt or reply");
});

test("tool matches use the renderer's full-output priority and ignore outputLines without output", () => {
  const items = [
    { id: "u-1", kind: "user", text: "Review logs" },
    { id: "tool-lines", kind: "tool", name: "bash", title: "Log", output: "", outputLines: [[{ text: "hidden needle" }]], detail: { type: "generic" } },
    { id: "tool-full", kind: "tool", name: "bash", title: "Log", output: "Old output", detail: { type: "generic" } },
  ];
  const rows = rowsFor(items);
  const full = new Map([["tool-full", "Complete needle output"]]);

  const matches = findMatches("needle", items, rows, [], full);
  assert.deepEqual(itemHits(matches), [["tool-full", "output", 9]]);
  assert.deepEqual(matches[0].expandKeys, ["g-tool-lines", "tool-full"]);
  assert.deepEqual(findMatches("hidden", items, rows), []);
});

test("file tool titles match an absolute path and the complete read range suffix", () => {
  const items = [
    { id: "u-1", kind: "user", text: "Inspect the file" },
    {
      id: "read-1", kind: "tool", name: "read",
      title: "Read src/Folder With Space/file:part.ts:10-19",
      detail: { type: "read", path: "/workspace/project/src/Folder With Space/file:part.ts", offset: 10, limit: 10 },
    },
  ];
  const query = "/workspace/project/src/Folder With Space/file:part.ts:10-19";

  assert.deepEqual(itemHits(findMatches(query, items, rowsFor(items))), [["read-1", "title", 5]]);
});

test("file tool titles match an absolute edit path with its multi-file suffix", () => {
  const items = [
    { id: "u-1", kind: "user", text: "Check the diff" },
    {
      id: "edit-1", kind: "tool", name: "file_change",
      title: "Edit src/Folder With Space/report (2025).ts (+2)",
      detail: { type: "edit", path: "/workspace/project/src/Folder With Space/report (2025).ts", diff: "--- file1\\n+++ file2" },
    },
  ];
  const query = "/workspace/project/src/Folder With Space/report (2025).ts (+2)";

  assert.deepEqual(itemHits(findMatches(query, items, rowsFor(items))), [["edit-1", "title", 5]]);
});

test("file tool titles retain contiguous read suffixes when both runtime paths are absolute", () => {
  const items = [
    { id: "u-1", kind: "user", text: "Inspect an outside file" },
    {
      id: "read-absolute", kind: "tool", name: "read",
      title: "Read /outside/Folder With Space/file:part.ts:5-9",
      detail: { type: "read", path: "/outside/Folder With Space/file:part.ts", offset: 5, limit: 5 },
    },
  ];
  const query = "/outside/Folder With Space/file:part.ts:5-9";

  assert.deepEqual(itemHits(findMatches(query, items, rowsFor(items))), [["read-absolute", "title", 5]]);
});

test("file tool titles retain suffixes when the rendered path is absolute and runtime path is relative", () => {
  const items = [
    { id: "u-1", kind: "user", text: "Inspect a project file" },
    {
      id: "read-relative", kind: "tool", name: "read",
      title: "Read /workspace/project/src/Folder With Space/file:part.ts:5-9",
      detail: { type: "read", path: "src/Folder With Space/file:part.ts", offset: 5, limit: 5 },
    },
  ];
  const query = "src/Folder With Space/file:part.ts:5-9";

  assert.deepEqual(itemHits(findMatches(query, items, rowsFor(items))), [["read-relative", "title", 5]]);
});
