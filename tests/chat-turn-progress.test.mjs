import assert from "node:assert/strict";
import test from "node:test";

import { buildRows, groupCards } from "../mods/chat/rows.js";

const state = (phase = "idle", extra = {}) => ({ phase, dialog: null, ...extra });
const assistant = (id, text, extra = {}) => ({ id, kind: "assistant", text, streaming: false, ...extra });
const tool = (id, extra = {}) => ({ id, kind: "tool", title: id, status: "completed", ...extra });
const executionRows = (rows) => rows.filter((row) => row.executionGroup);
const assistantRows = (rows) => rows.filter((row) => row.kind === "item" && row.item.kind === "assistant");

test("43 commentary updates project to one latest progress summary and leave the complete answer visible", () => {
  const updates = Array.from({ length: 43 }, (_, i) => assistant(`progress-${i + 1}`, `Progress update ${i + 1}`, { phase: "commentary" }));
  const final = assistant("final", "The complete result.", { phase: "final_answer", stopReason: "stop" });
  const running = buildRows([{ id: "user", kind: "user", text: "work" }, ...updates], state("working"));
  const rows = buildRows([{ id: "user", kind: "user", text: "work" }, ...updates, final], state());

  const [liveWork] = executionRows(running);
  assert.ok(liveWork, "commentary has explicit progress identity, so it gets a nonempty process row");
  assert.equal(liveWork.executionState, "In progress");
  assert.equal(liveWork.progressItem.id, "progress-43");
  assert.deepEqual(liveWork.items.map((item) => item.id), updates.map((item) => item.id));
  const [work] = executionRows(rows);
  assert.equal(work.executionState, "Completed");
  assert.equal(work.progressItem, null, "completed progress is not repeated as a compact body");
  assert.deepEqual(work.items.map((item) => item.id), updates.map((item) => item.id));
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["final"]);
  assert.equal(rows.filter((row) => row.executionGroup).length, 1);
  assert.equal(rows.find((row) => row.executionGroup).id, work.id, "the group id remains stable for a turn");
});

test("an unmarked running no-tool turn shows only its newest update; completion retains the full continuous reply", () => {
  const items = [
    { id: "user", kind: "user", text: "work" },
    assistant("part-1", "First part."),
    assistant("part-2", "Second part."),
  ];
  const running = buildRows(items, state("working"));
  const [work] = executionRows(running);
  assert.ok(work, "multiple messages in an active turn are progress until the turn settles");
  assert.equal(work.executionState, "In progress");
  assert.equal(work.progressItem.id, "part-2");
  assert.deepEqual(assistantRows(running).map((row) => row.item.id), []);
  assert.deepEqual(groupCards(work, false, running.children).map((item) => item.id), []);
  const withTool = buildRows([...items, tool("tool")], state("working"));
  assert.equal(executionRows(withTool)[0].id, work.id, "adding the first tool does not change the turn's group id");

  const completed = buildRows(items, state("idle"));
  assert.deepEqual(executionRows(completed), [], "without a process or explicit phase, terminal text stays a normal reply");
  assert.deepEqual(assistantRows(completed).map((row) => row.item.id), ["part-1", "part-2"]);
});

test("ordinary single-message no-tool replies do not gain an empty execution row", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "explain" },
    assistant("answer", "A direct answer.", { stopReason: "stop" }),
  ], state());
  assert.deepEqual(executionRows(rows), []);
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["answer"]);
});

test("process history and progress stay in one execution group across independent rows", () => {
  const items = [
    { id: "user", kind: "user", ts: 1, text: "work" },
    assistant("before", "Starting the work.", { ts: 2, phase: "commentary" }),
    tool("tool-1", { ts: 3 }),
    { id: "notice", kind: "notice", source: "runtime", level: "warning", text: "A warning", ts: 4 },
    { id: "question", kind: "custom", customType: "question", text: "Choose one", ts: 5 },
    { id: "agent", kind: "tool", title: "Agent", detail: { type: "agent" }, status: "declined", ts: 6 },
    assistant("middle", "More progress.", { ts: 7, phase: "commentary" }),
    tool("tool-2", { ts: 8 }),
    assistant("answer-1", "Answer first paragraph.", { ts: 9, phase: "final_answer" }),
    assistant("answer-2", "Answer second paragraph.", { ts: 10, phase: "final_answer", stopReason: "stop" }),
  ];
  const rows = buildRows(items, state());

  const [work] = executionRows(rows);
  assert.ok(work);
  assert.deepEqual(work.items.map((item) => item.id), ["before", "tool-1", "agent", "middle", "tool-2"],
    "one execution group preserves every primary progress and process item in event order");
  assert.equal(work.progressItem, null, "completed process history does not repeat an old progress message");
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["answer-1", "answer-2"]);
  assert.ok(rows.some((row) => row.kind === "item" && row.item.id === "question"), "interactive custom questions remain directly visible");
  assert.ok(rows.some((row) => row.kind === "item" && row.item.id === "notice"), "notices do not close the primary execution group");
  assert.ok(work.items.some((item) => item.id === "agent"), "agent tool details remain in the expanded execution history");
});

test("Delegation Runs stay at dispatch position and do not complete or split the primary execution group", () => {
  const rows = buildRows([
    { id: "user", kind: "user", ts: 1, text: "work" },
    assistant("progress-1", "Checking.", { ts: 2, phase: "commentary" }),
    tool("tool-1", { ts: 3 }),
    assistant("progress-2", "Reviewing.", { ts: 6, phase: "commentary" }),
    tool("tool-2", { ts: 8 }),
    assistant("final", "Done.", { ts: 9, phase: "final_answer", stopReason: "stop" }),
  ], state(), [
    { id: "run", ts: 5, anchorItemId: "tool-1", provider: "codex", label: "codex #1", status: "running", text: "Review" },
  ]);

  assert.equal(executionRows(rows).length, 1);
  assert.deepEqual(executionRows(rows)[0].items.map((item) => item.id), ["progress-1", "tool-1", "progress-2", "tool-2"]);
  assert.ok(rows.some((row) => row.kind === "delegation-prompt" && row.id === "run"));
  assert.ok(rows.some((row) => row.kind === "delegation-reply" && row.id === "reply-run"));
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["final"]);
});

test("a toolUse assistant message remains progress and is never mistaken for the final answer", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "inspect" },
    tool("read"),
    assistant("tool-call", "I need another step.", { stopReason: "toolUse" }),
  ], state());
  const [work] = executionRows(rows);
  assert.equal(work.executionState, "No final reply");
  assert.equal(work.progressItem.id, "tool-call");
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), []);
});

test("unmarked output after explicit progress remains the full final tail, while earlier unlabeled progress stays folded", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "work" },
    assistant("early", "Unlabeled progress before commentary."),
    assistant("commentary", "A progress update.", { phase: "commentary" }),
    assistant("final-1", "First answer paragraph."),
    assistant("final-2", "Second answer paragraph.", { stopReason: "stop" }),
  ], state());
  const [work] = executionRows(rows);
  assert.equal(work.executionState, "Completed");
  assert.deepEqual(work.items.map((item) => item.id), ["early", "commentary"]);
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["final-1", "final-2"]);

  const explicit = buildRows([
    { id: "user", kind: "user", text: "work" },
    assistant("before-final", "This is progress before the final answer."),
    assistant("phase-final", "The final answer.", { phase: "final_answer" }),
  ], state());
  assert.deepEqual(executionRows(explicit)[0].items.map((item) => item.id), ["before-final"]);
  assert.deepEqual(assistantRows(explicit).map((row) => row.item.id), ["phase-final"]);
});

test("a recovered failed tool does not mark an active turn failed and a later answer completes it", () => {
  for (const status of ["error", "stopped"]) {
    const prefix = [
      { id: "user", kind: "user", text: "work" },
      tool(`${status}-tool`, { status }),
      assistant("progress", "Continuing after the recovered tool event.", { phase: "commentary" }),
    ];
    const running = buildRows(prefix, state("working"));
    assert.equal(executionRows(running)[0].executionState, "In progress", `${status} in history does not end the active turn`);

    const completed = buildRows([
      ...prefix,
      assistant("final", "The task completed.", { phase: "final_answer", stopReason: "stop" }),
    ], state());
    assert.equal(executionRows(completed)[0].executionState, "Completed");
    assert.deepEqual(assistantRows(completed).map((row) => row.item.id), ["final"]);
  }
});

test("empty thinking placeholders cannot swallow a normal reply or change its terminal classification", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "explain" },
    assistant("answer", "The answer remains visible.", { stopReason: "stop" }),
    { id: "empty-thinking", kind: "thinking", text: "", streaming: false },
  ], state());
  assert.deepEqual(executionRows(rows), []);
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["answer"]);
});

test("no-tool interrupted turns keep only their last available text with the terminal state", () => {
  for (const [phase, stopReason, expected] of [["stopped", "aborted", "Stopped"], ["error", "error", "Failed"]]) {
    const rows = buildRows([
      { id: "user", kind: "user", text: "work" },
      assistant("part-1", "Earlier progress."),
      assistant("part-2", "Last available text."),
      assistant("marker", "", { stopReason }),
    ], state(phase));
    const [work] = executionRows(rows);
    assert.equal(work.executionState, expected);
    assert.equal(work.progressItem.id, "part-2");
    assert.deepEqual(assistantRows(rows).map((row) => row.item.id), []);
    assert.deepEqual(groupCards(work, false, rows.children).map((item) => item.id), ["part-2"]);
  }
});

test("an explicit final phase keeps its full answer ahead of a trailing thinking item", () => {
  const final = assistant("final", "The answer is complete.", { phase: "final_answer" });
  const rows = buildRows([
    { id: "user", kind: "user", text: "work" },
    tool("read"),
    final,
    { id: "tail-thinking", kind: "thinking", text: "", streaming: false, durationMs: 20 },
  ], state());
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["final"]);
  assert.equal(executionRows(rows)[0].executionState, "Completed");
});

test("a stop-completed reply stays completed when thinking follows without a supplement", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "inspect" },
    tool("read"),
    assistant("answer", "The answer is complete.", { stopReason: "stop" }),
    { id: "tail-thinking", kind: "thinking", text: "Private thought.", streaming: false, durationMs: 20 },
  ], state());
  assert.equal(executionRows(rows)[0].executionState, "Completed");
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["answer"]);

  const running = buildRows([
    { id: "user-running", kind: "user", text: "inspect" },
    tool("read-running"),
    assistant("answer-running", "A stop marker arrived before active thinking.", { stopReason: "stop" }),
    { id: "active-thinking", kind: "thinking", text: "Still thinking.", streaming: true },
  ], state("working"));
  assert.equal(executionRows(running)[0].executionState, "In progress");
});

test("an incomplete answer before trailing thinking is not promoted to a final answer", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "inspect" },
    tool("read"),
    assistant("partial", "Still working on the answer."),
    { id: "tail-thinking", kind: "thinking", text: "Private thought.", streaming: false, durationMs: 20 },
  ], state());
  const [work] = executionRows(rows);
  assert.equal(work.executionState, "No final reply");
  assert.equal(work.progressItem.id, "partial");
  assert.deepEqual(assistantRows(rows), []);
});

test("working and compacting turns do not complete unmarked text before trailing thinking", () => {
  for (const phase of ["working", "compacting"]) {
    const rows = buildRows([
      { id: "user", kind: "user", text: "inspect" },
      tool("read"),
      assistant("partial", "Still working on the answer."),
      { id: "tail-thinking", kind: "thinking", text: "Private thought.", streaming: false, durationMs: 20 },
    ], state(phase));
    const [work] = executionRows(rows);
    assert.equal(work.executionState, "In progress");
    assert.deepEqual(assistantRows(rows), []);
  }
});

test("a streaming early assistant item stays in process details when a later item completes", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "inspect" },
    tool("read"),
    assistant("draft", "Still streaming draft.", { streaming: true }),
    assistant("answer", "The completed answer.", { stopReason: "stop" }),
  ], state());
  assert.equal(executionRows(rows)[0].executionState, "Completed");
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["answer"]);
});

test("a stopped turn keeps the last readable text visible once with its terminal status", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "inspect" },
    tool("read"),
    assistant("partial", "Partial result.", { phase: "commentary" }),
    assistant("stopped", "", { stopReason: "aborted" }),
  ], state("stopped"));
  const [work] = executionRows(rows);
  assert.equal(work.executionState, "Stopped");
  assert.equal(work.progressItem.id, "partial");
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), []);
  assert.deepEqual(groupCards(work, false, rows.children).map((item) => item.id), ["partial"],
    "the terminal partial body remains available exactly once");
});

test("an assistant length stop is represented as Stopped rather than Failed", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "write" },
    tool("write", { status: "completed" }),
    assistant("partial", "The available partial output.", { stopReason: "length" }),
  ], state());
  assert.equal(executionRows(rows)[0].executionState, "Stopped");
  assert.deepEqual(groupCards(executionRows(rows)[0], false, rows.children).map((item) => item.id), ["partial"]);
});

test("a later user message starts a new stable execution group without changing earlier terminal answers", () => {
  const rows = buildRows([
    { id: "user-1", kind: "user", ts: 1, text: "first" },
    assistant("progress-1", "Working.", { phase: "commentary", ts: 2 }),
    tool("tool-1", { ts: 3 }),
    assistant("answer-1", "First answer.", { phase: "final_answer", stopReason: "stop", ts: 4 }),
    { id: "user-2", kind: "user", ts: 5, text: "second" },
    assistant("progress-2", "Still working.", { phase: "commentary", ts: 6 }),
    tool("tool-2", { ts: 7 }),
  ], state("working"));
  const groups = executionRows(rows);
  assert.equal(new Set(groups.map((row) => row.id)).size, 2, "each turn has its own stable identity");
  assert.deepEqual(groups.map((row) => row.id), buildRows([
    { id: "user-1", kind: "user", ts: 1, text: "first" },
    assistant("progress-1", "Working.", { phase: "commentary", ts: 2 }),
    tool("tool-1", { ts: 3 }),
    assistant("answer-1", "First answer.", { phase: "final_answer", stopReason: "stop", ts: 4 }),
    { id: "user-2", kind: "user", ts: 5, text: "second" },
    assistant("progress-2", "Still working.", { phase: "commentary", ts: 6 }),
    tool("tool-2", { ts: 7 }),
  ], state("working")).filter((row) => row.executionGroup).map((row) => row.id), "group identities remain stable across rerenders");
  assert.deepEqual(groups.map((row) => row.executionState), ["Completed", "In progress"]);
  assert.deepEqual(assistantRows(rows).map((row) => row.item.id), ["answer-1"]);
});

test("multiple successful agent and tool events settle into one completed process row", () => {
  const rows = buildRows([
    { id: "user", kind: "user", text: "work" },
    tool("agent-1", { detail: { type: "agent" }, status: "completed" }),
    tool("tool-1"),
    tool("agent-2", { detail: { type: "agent" }, status: "completed" }),
    tool("tool-2"),
    assistant("answer", "Done.", { phase: "final_answer", stopReason: "stop" }),
  ], state());
  const [work] = executionRows(rows);
  assert.equal(executionRows(rows).length, 1);
  assert.deepEqual(work.items.map((item) => item.id), ["agent-1", "tool-1", "agent-2", "tool-2"]);
  assert.equal(work.executionState, "Completed");
  assert.deepEqual(groupCards(work, false, rows.children), []);
});

test("a visible progress summary replaces the independent activity row, while approval and compaction still show activity", () => {
  const runningItems = [
    { id: "user", kind: "user", text: "work" },
    assistant("progress", "Current progress.", { phase: "commentary" }),
    tool("running-tool", { status: "running" }),
  ];
  const running = buildRows(runningItems, state("working"));
  assert.ok(running.some((row) => row.executionGroup && row.progressItem?.id === "progress"));
  assert.equal(running.some((row) => row.kind === "activity"), false);

  const dialog = { id: "approval" };
  const approval = buildRows(runningItems, state("working", { dialog }));
  const approvalGroup = executionRows(approval)[0];
  assert.equal(approvalGroup.hasApproval, true);
  assert.equal(approval.some((row) => row.kind === "activity"), true);
  assert.deepEqual(groupCards(approvalGroup, false, approval.children).map((item) => item.id), ["running-tool"],
    "only the current active approval card survives the fold");

  const compacting = buildRows(runningItems, state("compacting"));
  assert.equal(compacting.some((row) => row.kind === "activity"), true);
});
