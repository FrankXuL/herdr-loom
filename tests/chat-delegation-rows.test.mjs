import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { buildRows, defaultOpen, groupCards } from "../mods/chat/rows.js";
import { space, SPACE } from "../mods/chat/space.js";
import { QUOTE_HEADER, parseQuotedMessage, quoteChipLabel } from "../mods/chat/delegation.js";
import { commandChips, fileTarget, latestActionLabel, searchChips, stepLabel } from "../mods/chat/tool-format.js";
import { allNodes, allText, fakeElement, loadCards } from "./helpers/chat-cards-fixture.mjs";

const state = (phase = "idle") => ({ phase, dialog: null });
const tool = (id, ts, extra = {}) => ({ id, kind: "tool", ts, title: id, status: "completed", ...extra });

// ---- row shapes: every Delegation Run is its own paired turn -----------------

test("Delegation Runs stay paired while one process group covers the whole primary turn", () => {
  const owner = tool("owner", 19, { detail: { type: "agent" } });
  const child = tool("child", 21, { parent: "owner" });
  const rows = buildRows([
    tool("t1", 10),
    owner,
    child,
    tool("t2", 30),
    tool("t3", 40),
    tool("t4", 50),
    { id: "answer", kind: "assistant", ts: 60, text: "done" },
  ], state("working"), [
    { id: "d1", ts: 20, provider: "claude", label: "claude #1", text: "first", status: "starting" },
    { id: "d2", ts: 40, provider: "codex", label: "codex #2", text: "second", status: "running" },
  ]);

  assert.deepEqual(rows.map((row) => [row.kind, row.id]), [
    ["group", "g-t1"],
    ["delegation-prompt", "d1"],
    ["delegation-reply", "reply-d1"],
    ["delegation-prompt", "d2"],
    ["delegation-reply", "reply-d2"],
  ]);
  assert.deepEqual(rows.find((row) => row.id === "g-t1").items.map((item) => item.id), ["t1", "owner", "t2", "t3", "t4", "answer"],
    "successful agent and tool events stay in one chronological process group across Delegation Runs");
  assert.equal(rows.children.get("owner")[0], child, "nested run output remains attached to its agent card");
});

test("historical execution stays complete when the latest turn fails or stops", () => {
  const items = [
    { id: "u1", kind: "user", ts: 1, text: "first" },
    tool("t1", 2),
    tool("t1b", 2.5),
    { id: "a1", kind: "assistant", ts: 3, text: "First answer, part one." },
    { id: "a2", kind: "assistant", ts: 4, text: "First answer, part two.", stopReason: "end_turn" },
    { id: "u2", kind: "user", ts: 5, text: "second" },
    { id: "nested-user", kind: "user", parent: "agent", ts: 6, text: "child input" },
    tool("t2", 7),
    { id: "a3", kind: "assistant", ts: 8, text: "Second answer.", stopReason: "end_turn" },
  ];
  const modes = [
    { name: "without Delegation Runs", runs: [] },
    { name: "with Delegation Runs", runs: [{ id: "d1", ts: 1.5, anchorItemId: "u1", provider: "codex", status: "completed", text: "review" }] },
  ];

  for (const { name, runs } of modes) for (const phase of ["error", "stopped"]) {
    const rows = buildRows(items, state(phase), runs);
    const historical = rows.find((row) => row.executionGroup && row.items.some((item) => item.id === "t1"));
    assert.equal(historical.executionState, "Completed", `${name}: old execution retains its completed state after ${phase}`);
    assert.deepEqual(rows.filter((row) => row.kind === "item" && row.item.kind === "assistant").map((row) => row.item.id),
      ["a1", "a2"], `${name}: both historical answer segments remain intact after ${phase}`);
    const current = rows.find((row) => row.executionGroup && row.items.some((item) => item.id === "t2"));
    assert.equal(current.executionState, phase === "error" ? "Failed" : "Stopped", `${name}: latest execution keeps its ${phase} state`);
  }
});

test("a Delegation Run between turns does not steal the primary assistant footer", () => {
  const rows = buildRows([
    { id: "u1", kind: "user", ts: 1, text: "question" },
    { id: "a1", kind: "assistant", ts: 2, text: "answer", durationMs: 1500, usage: { output: 3 } },
    { id: "u2", kind: "user", ts: 4, text: "next" },
  ], state(), [
    { id: "d1", ts: 3, provider: "codex", label: "codex #1", text: "check", status: "completed", result: "checked" },
  ]);

  assert.deepEqual(rows.map((row) => [row.kind, row.id]), [
    ["item", "u1"], ["item", "a1"], ["delegation-prompt", "d1"], ["delegation-reply", "reply-d1"], ["item", "u2"],
  ]);
  assert.deepEqual(rows.find((row) => row.id === "a1").footer, {
    model: null, ms: 1500, output: 3, input: 0, cache: 0, cost: null,
  });
  assert.equal(rows.some((row) => row.kind === "footer"), false);
});

test("timestamps insert Delegation Runs without reordering the host's primary item stream", () => {
  const rows = buildRows([
    tool("late-primary", 100),
    tool("older-primary", 20),
    { id: "unknown-time", kind: "notice", text: "timestamp omitted" },
  ], state(), [
    { id: "d1", ts: 20, provider: "codex", label: "codex #1", text: "inspect", status: "running" },
  ]);

  assert.deepEqual(rows.map((row) => [row.kind, row.id]), [
    ["group", "g-late-primary"], ["delegation-prompt", "d1"], ["delegation-reply", "reply-d1"], ["item", "unknown-time"],
  ], "the late same-time primary item still precedes the Delegation Run's prompt");
  const primary = rows.flatMap((row) => row.kind === "group" ? row.items.map((item) => item.id)
    : row.kind === "item" ? [row.item.id] : []);
  assert.deepEqual(primary, ["late-primary", "older-primary", "unknown-time"]);
});

test("parallel Delegation Runs settle in place instead of moving to the bottom", () => {
  const items = [
    { id: "u1", kind: "user", ts: 1, text: "go" },
    { id: "a1", kind: "assistant", ts: 8, text: "done" },
  ];
  const runs = [
    { id: "r1", ts: 2, sessionId: "s-1", provider: "codex", label: "codex #1", text: "one", status: "running", anchorItemId: "u1" },
    { id: "r2", ts: 3, sessionId: "s-2", provider: "claude", label: "claude #1", text: "two", status: "running", anchorItemId: "u1" },
  ];
  const before = buildRows(items, state("working"), runs);
  const after = buildRows(items, state("working"), [
    { ...runs[0], status: "completed", result: "one done" },
    runs[1],
  ]);
  assert.deepEqual(after.map((row) => row.id), before.map((row) => row.id),
    "a run that settles in place never jumps to the bottom of the timeline");
  assert.deepEqual(before.map((row) => row.id), ["u1", "r1", "reply-r1", "r2", "reply-r2", "g-a1"]);
});

test("runs anchored to one item keep dispatch order, whatever their clocks said", () => {
  const rows = buildRows([
    { id: "a1", kind: "assistant", ts: 1, text: "first" },
    { id: "u2", kind: "user", ts: 2, text: "next" },
  ], state(), [
    { id: "r1", ts: 9, sessionId: "s-1", provider: "codex", label: "codex #1", text: "one", status: "running", anchorItemId: "a1" },
    { id: "r2", ts: 5, sessionId: "s-2", provider: "claude", label: "claude #1", text: "two", status: "running", anchorItemId: "a1" },
  ]);

  assert.deepEqual(rows.map((row) => row.id), ["a1", "r1", "reply-r1", "r2", "reply-r2", "u2"],
    "a restored run sits behind its anchor in dispatch order, not by timestamp");
});

test("the newest Delegation Run of each Delegated Session is the only latest turn", () => {
  const rows = buildRows([{ id: "u1", kind: "user", ts: 1, text: "go" }], state(), [
    { id: "r1", ts: 2, sessionId: "s-1", provider: "codex", label: "codex #1", text: "one", status: "completed", result: "1" },
    { id: "r2", ts: 3, sessionId: "s-1", provider: "codex", label: "codex #1", text: "two", status: "running" },
    { id: "r3", ts: 4, sessionId: "s-2", provider: "claude", label: "claude #1", text: "other", status: "running" },
  ]);
  const byId = new Map(rows.map((row) => [row.id, row]));

  assert.equal(byId.get("r1").latest, false, "an older turn of the session is not latest");
  assert.equal(byId.get("reply-r1").latest, false);
  assert.equal(byId.get("r2").latest, true, "the session's newest turn carries the lifecycle controls");
  assert.equal(byId.get("reply-r2").latest, true);
  assert.equal(byId.get("r3").latest, true, "another session has its own newest turn");
});

test("a Chat with Delegation Runs flags its Primary Agent rows with a speaker", () => {
  const items = [
    { id: "u1", kind: "user", ts: 1, text: "go" },
    { id: "a1", kind: "assistant", ts: 2, text: "answer" },
  ];
  const withRuns = buildRows(items, state(), [
    { id: "r1", ts: 3, sessionId: "s-1", provider: "codex", label: "codex #1", text: "one", status: "running" },
  ]);
  assert.equal(withRuns.hasDelegations, true);
  assert.equal(withRuns.find((row) => row.id === "a1").speaker, true,
    "a Primary Agent reply names its speaker once a Delegation Run exists");

  const pure = buildRows(items, state(), []);
  assert.equal(pure.hasDelegations, false);
  assert.equal(Object.hasOwn(pure.find((row) => row.id === "a1"), "speaker"), false,
    "a pure Primary Chat keeps its headerless layout");
});

test("assistant progress before tools stays reviewable and successful post-tool replies stay complete", () => {
  const rows = buildRows([
    { id: "u", kind: "user", ts: 1, text: "do work" },
    { id: "progress-1", kind: "assistant", ts: 2, text: "I will inspect the files." },
    { id: "tool-1", kind: "tool", ts: 3, title: "Read file", status: "completed" },
    { id: "progress-2", kind: "assistant", ts: 4, text: "I found the relevant code." },
    { id: "tool-2", kind: "tool", ts: 5, title: "Edit file", status: "completed" },
    { id: "answer-1", kind: "assistant", ts: 6, text: "First full answer paragraph." },
    { id: "answer-2", kind: "assistant", ts: 7, text: "Second full answer paragraph.", stopReason: "end_turn" },
  ], state());

  const work = rows.find((row) => row.kind === "group" && row.executionGroup);
  assert.deepEqual(work?.items.map((item) => item.id), ["progress-1", "tool-1", "progress-2", "tool-2"]);
  assert.deepEqual(rows.filter((row) => row.kind === "item" && row.item.kind === "assistant").map((row) => row.item.id), ["answer-1", "answer-2"]);
});

test("running execution shows only its newest assistant progress, while failure and stop keep a labeled last segment", () => {
  const running = buildRows([
    { id: "u", kind: "user", ts: 1, text: "do work" },
    { id: "old", kind: "assistant", ts: 2, text: "Earlier progress" },
    { id: "tool", kind: "tool", ts: 3, title: "Read", status: "running" },
    { id: "latest", kind: "assistant", ts: 4, text: "Current progress", streaming: true },
  ], state("working"));
  const active = running.find((row) => row.executionGroup);
  assert.deepEqual(active.items.map((item) => item.id), ["old", "tool", "latest"]);
  assert.deepEqual(groupCards(active, false, running.children).map((item) => item.id), [],
    "the folded active row shows its progress summary without full tool or assistant cards");

  const failed = buildRows([
    { id: "u", kind: "user", ts: 1, text: "do work" },
    { id: "progress", kind: "assistant", ts: 2, text: "Still working" },
    { id: "tool", kind: "tool", ts: 3, title: "Run", status: "error" },
    { id: "failure", kind: "assistant", ts: 4, text: "Could not finish", stopReason: "error", error: "Command failed" },
  ], state("error"));
  const stopped = failed.find((row) => row.executionGroup);
  assert.equal(stopped.executionState, "Failed");
  assert.equal(defaultOpen(stopped), false, "an interrupted run keeps its recent segment visible without reopening all history");
  assert.ok(groupCards(stopped, false, failed.children).some((item) => item.id === "failure"));
  assert.ok(stopped.items.some((item) => item.id === "failure"));
});

test("a completed answer after a nonfatal tool error keeps the full answer and is not labeled failed", () => {
  const rows = buildRows([
    { id: "u", kind: "user", ts: 1, text: "do work" },
    { id: "tool", kind: "tool", ts: 2, title: "Optional check", status: "error" },
    { id: "answer-1", kind: "assistant", ts: 3, text: "The check failed, but here is the result." },
    { id: "answer-2", kind: "assistant", ts: 4, text: "This is the rest of the answer.", stopReason: "end_turn" },
  ], state());
  const work = rows.find((row) => row.executionGroup);
  assert.equal(work.executionState, "Completed");
  assert.deepEqual(rows.filter((row) => row.kind === "item" && row.item.kind === "assistant").map((row) => row.item.id), ["answer-1", "answer-2"]);
});

test("a finished tool-only turn keeps its last assistant progress visible and says no final reply", () => {
  const rows = buildRows([
    { id: "u", kind: "user", ts: 1, text: "inspect" },
    { id: "progress", kind: "assistant", ts: 2, text: "I found a likely cause." },
    { id: "tool", kind: "tool", ts: 3, title: "Read", status: "completed" },
  ], state());
  const work = rows.find((row) => row.executionGroup);
  assert.equal(work.executionState, "No final reply");
  assert.deepEqual(groupCards(work, false, rows.children).map((item) => item.id), ["progress"]);
});

test("pre-tool thinking keeps its source order, and plain-text turns retain the full answer across thinking", () => {
  const withWork = buildRows([
    { id: "u", kind: "user", ts: 1, text: "inspect" },
    { id: "assistant-first", kind: "assistant", ts: 2, text: "First progress." },
    { id: "thinking", kind: "thinking", ts: 3, text: "Checking the approach" },
    { id: "tool", kind: "tool", ts: 4, title: "Read", status: "running" },
  ], state("working"));
  const work = withWork.find((row) => row.executionGroup);
  assert.deepEqual(work.items.map((item) => item.id), ["assistant-first", "thinking", "tool"]);

  const plain = buildRows([
    { id: "u", kind: "user", ts: 1, text: "explain" },
    { id: "thinking-1", kind: "thinking", ts: 2, text: "Plan" },
    { id: "assistant-1", kind: "assistant", ts: 3, text: "First answer part." },
    { id: "thinking-2", kind: "thinking", ts: 4, text: "Reviewing" },
    { id: "assistant-2", kind: "assistant", ts: 5, text: "Second answer part." },
  ], state());
  assert.deepEqual(plain.map((row) => row.id), ["u", "g-thinking-1", "assistant-1", "assistant-2"]);
  assert.equal(plain.find((row) => row.executionGroup).executionState, "Completed");
  assert.deepEqual(plain.find((row) => row.executionGroup).items.map((item) => item.id), ["thinking-1", "thinking-2"]);
});

test("an invisible empty assistant update cannot replace the last usable progress segment", () => {
  const rows = buildRows([
    { id: "u", kind: "user", ts: 1, text: "inspect" },
    { id: "progress", kind: "assistant", ts: 2, text: "Useful progress." },
    { id: "tool", kind: "tool", ts: 3, title: "Read", status: "completed" },
    { id: "empty", kind: "assistant", ts: 4, text: "", streaming: false },
  ], state());
  const work = rows.find((row) => row.executionGroup);
  assert.equal(work.executionState, "No final reply");
  assert.equal(work.progressItem.id, "progress");
  assert.deepEqual(groupCards(work, false, rows.children).map((item) => item.id), ["progress"]);
});

test("empty aborted and error markers keep the last readable text visible with their terminal status", () => {
  const aborted = buildRows([
    { id: "u", kind: "user", ts: 1, text: "inspect" },
    { id: "progress", kind: "assistant", ts: 2, text: "Useful progress." },
    { id: "tool", kind: "tool", ts: 3, title: "Read", status: "completed" },
    { id: "abort-marker", kind: "assistant", ts: 4, text: "", streaming: false, stopReason: "aborted" },
  ], state());
  const abortedWork = aborted.find((row) => row.executionGroup);
  assert.equal(abortedWork.executionState, "Stopped");
  assert.deepEqual(groupCards(abortedWork, false, aborted.children).map((item) => item.id), ["progress"]);

  const failed = buildRows([
    { id: "u", kind: "user", ts: 1, text: "inspect" },
    { id: "progress", kind: "assistant", ts: 2, text: "Useful progress." },
    { id: "tool", kind: "tool", ts: 3, title: "Read", status: "completed" },
    { id: "partial", kind: "assistant", ts: 4, text: "Partial result." },
    { id: "error-marker", kind: "assistant", ts: 5, text: "", streaming: false, stopReason: "error", error: "Provider failed" },
  ], state());
  const failedWork = failed.find((row) => row.executionGroup);
  assert.equal(failedWork.executionState, "Failed");
  assert.deepEqual(groupCards(failedWork, false, failed.children).map((item) => item.id), ["partial", "error-marker"]);
});

test("an approval rides the reply row of the run that owns it", () => {
  const dialog = { id: "dlg-1", title: "Run this command?", message: "", choices: [{ id: "allow", kind: "allow", label: "Allow" }] };
  const rows = buildRows([{ id: "u1", kind: "user", ts: 1, text: "go" }], state("working"), [
    { id: "r1", ts: 2, sessionId: "s-1", provider: "codex", label: "codex #1", text: "Run it", status: "running", dialog },
    { id: "r2", ts: 3, sessionId: "s-1", provider: "codex", label: "codex #1", text: "Then this", status: "starting" },
  ]);
  const byId = new Map(rows.map((row) => [row.id, row]));

  assert.deepEqual(byId.get("reply-r1").dialog, dialog, "the executing turn keeps its approval");
  assert.equal(byId.get("reply-r2").dialog ?? null, null, "a queued follow-up never takes it");
  assert.equal(byId.get("r1").dialog, undefined, "the prompt bubble never becomes the approval surface");
});

test("timeline spacing keeps a Delegation Run's turn and its reply apart without double-counting the footer slot", () => {
  const rows = space([
    { id: "a1", kind: "item", item: { id: "a1", kind: "assistant" } },
    { id: "r1", kind: "delegation-prompt", run: { id: "r1" } },
    { id: "reply-r1", kind: "delegation-reply", run: { id: "r1", status: "completed", result: "Done" } },
    { id: "r2", kind: "delegation-prompt", run: { id: "r2" } },
    { id: "reply-r2", kind: "delegation-reply", run: { id: "r2", status: "starting", text: "Check" } },
    { id: "r3", kind: "delegation-prompt", run: { id: "r3" } },
  ]);
  const afterSlot = Math.max(6, SPACE.turn - (SPACE.slotGap + SPACE.slot));

  assert.equal(rows[0].slot, true, "an assistant turn before a delegation carries its slot");
  assert.equal(rows[0].gap, SPACE.first);
  assert.equal(rows[1].gap, afterSlot, "the following prompt deducts the assistant footer slot");
  assert.equal(rows[2].slot, true, "a settled delegation reply reserves its trailing slot once");
  assert.equal(rows[2].gap, SPACE.reply, "its reply follows the prompt like an answer");
  assert.equal(rows[3].gap, afterSlot, "the next prompt deducts the reply's slot instead of doubling the gap");
  assert.equal(rows[4].slot, false, "an empty starting reply renders no slot and reserves none");
  assert.equal(rows[5].gap, SPACE.turn, "without a preceding slot the full turn gap applies");

  const consecutive = space([
    { id: "reply-a", kind: "delegation-reply", run: { id: "a", status: "completed", result: "1" } },
    { id: "reply-b", kind: "delegation-reply", run: { id: "b", status: "starting" } },
    { id: "reply-c", kind: "delegation-reply", run: { id: "c", status: "completed", result: "2" } },
  ]);
  assert.equal(consecutive[1].gap, 6, "consecutive replies keep a clean floor below the preceding slot");
  assert.equal(consecutive[2].gap, SPACE.block, "two member replies without a slot are blocks of one stretch");
});

test("a new Primary Agent turn after a delegation reply or notice gets the full turn gap", () => {
  const rows = space([
    { id: "reply-r1", kind: "delegation-reply", run: { id: "r1", status: "starting" } },
    { id: "a1", kind: "item", item: { id: "a1", kind: "assistant" }, turnHead: true },
    { id: "n1", kind: "item", item: { id: "n1", kind: "notice", text: "warning" } },
    { id: "a2", kind: "item", item: { id: "a2", kind: "assistant" }, turnHead: true },
  ]);
  assert.equal(rows[0].slot, false, "the starting reply leaves no preceding slot");
  assert.equal(rows[1].gap, SPACE.turn, "a new Primary Agent turn after a delegation reply opens with a turn break");
  assert.equal(rows[3].gap, SPACE.turn, "a new Primary Agent turn after a notice opens with a turn break");
});

// ---- rendering seam: elements, not source text -------------------------------

const cardsModule = loadCards({
  duration: (ms) => `${(ms / 1000).toFixed(1)}s`,
  spinner: () => {},
  typedText: String,
  unwrapHc: (s) => s,
  providerTint: (provider, t) => ({ codex: t.ansi4, claude: t.ansi5 }[provider] ?? t.accent),
  copyButton: (id) => fakeElement().id(`copy-${id}`),
  outputBox: () => fakeElement(),
  textDiff: () => fakeElement(),
  cardLive: () => [],
  defaultOpen: () => false,
  groupCards: () => [],
  groupSummary: () => ({}),
  latestAgentTool: () => null,
}, ["row", "item"]);

test("fakeElement enforces GPUI single-use linear element ownership", () => {
  const reused = fakeElement().id("once");
  fakeElement().child(reused);
  assert.throws(() => fakeElement().child(reused), /single-use values/);
  assert.throws(() => fakeElement().children([reused]), /single-use values/);
});

const theme = {
  border: "#ddd", surface: "#fff", muted: "#777", foreground: "#111", dim: "#999", working: "#0a0",
  hover: "#eee", ansi1: "#f00", ansi2: "#0a0", ansi4: "#04f", ansi5: "#a0f", accent: "#07c", blocked: "#e80", solid: "#111",
  solid_foreground: "#fff", raised: "#f4f4f4", input: "#ccc", background: "#fff",
};

function context(overrides = {}) {
  return {
    t: theme, mono: "mono", now: 10_000, colW: 720, expanded: new Set(), line: theme.border,
    modelName: (m) => m, copied: () => false, copy() {}, toggle() {},
    stopDelegation() {}, closeDelegation() {}, quoteDelegation() {}, peekDelegation() {},
    promoteDelegation() {}, delegationSession: () => null,
    children: new Map(), groupOpen: () => undefined, groupHovered: () => false, setGroupHover() {},
    groupAnim: () => null, groupMeasured() {}, groupWell: () => null, ...overrides,
  };
}

function render(row, ctx) {
  return cardsModule.row(row, ctx);
}

const promptRow = (run, extra = {}) => ({ id: run.id, kind: "delegation-prompt", run, latest: true, ...extra });
const replyRow = (run, extra = {}) => ({ id: `reply-${run.id}`, kind: "delegation-reply", run, latest: true, ...extra });

test("a delegation prompt sits on the same left rail, its @member named on the identity line", () => {
  const stacked = {
    id: "run-a", ts: 9_000, provider: "codex", label: "codex #2", status: "running", external: true,
    text: "First line of the instruction\nSecond line, never clipped",
  };
  const stackedEl = render(promptRow(stacked), context());

  const head = allNodes(stackedEl).find((node) => node._id === "delegation-prompt-head-run-a");
  assert.ok(head, "the prompt owns an identity line, like every other voice");
  assert.ok(allNodes(stackedEl).find((node) => node._id === "delegation-prompt-avatar-run-a"), "with the person's avatar");
  assert.match(allText(head), /@codex #2/, "the addressed @member is named beside who and when");
  assert.match(allText(head), /from Peek/, "a run started in Peek says so on the identity line");
  assert.ok(allNodes(stackedEl).find((node) => node._id === "delegation-member-run-a"), "the member pill is its own compact capsule");

  const stackedBubble = allNodes(stackedEl).find((node) => node._id === "delegation-prompt-run-a");
  assert.ok(stackedBubble, "the bubble has its own element id");
  assert.equal(stackedBubble._props.bg?.[0], `${theme.accent}/0.08`, "user prompt uses a light accent bubble fill");
  assert.equal(stackedBubble._props.border_color?.[0], `${theme.accent}/0.18`, "user prompt keeps a subtle accent border across themes");
  assert.equal(stackedBubble._props.rounded_tl?.[0], 4, "the bubble tail points at the identity head above it");
  assert.match(allText(stackedEl), /provider-icon:codex/);
  assert.match(allText(stackedEl), /First line of the instruction/);
  assert.match(allText(stackedEl), /Second line, never clipped/, "the instruction is never truncated");
  assert.equal(allNodes(stackedEl).some((node) => node._id === "delegation-prompt-row-run-a"), true);

  const shortRun = { id: "run-s", ts: 9_000, provider: "codex", label: "codex #2", status: "running", text: "进度怎么样" };
  const shortEl = render(promptRow(shortRun), context());
  const shortBubble = allNodes(shortEl).find((node) => node._id === "delegation-prompt-run-s");
  assert.equal(shortBubble._children.length, 1, "a short prompt's bubble holds just the words");
  assert.match(allText(shortBubble), /进度怎么样/);
  assert.match(allText(allNodes(shortEl).find((node) => node._id === "delegation-prompt-head-run-s")), /@codex #2/,
    "the member pill stays on the identity line, never squeezed into the bubble");
});

test("a delegation prompt with no body renders no empty bubble", () => {
  const run = { id: "run-empty", ts: 9_000, provider: "codex", label: "codex #1", status: "running", text: "", imageCount: 2 };
  const element = render(promptRow(run), context());
  assert.equal(allNodes(element).some((node) => node._id === "delegation-prompt-run-empty"), false,
    "no empty bordered box when only an image count or the `from Peek` tag survives");
  assert.ok(allNodes(element).find((node) => node._id === "delegation-prompt-head-run-empty"),
    "the identity line still names the dispatching prompt");
});

test("a delegation prompt carries its Quote Chips and attached images", () => {
  const run = {
    id: "run-q", provider: "codex", label: "codex #1", status: "running",
    text: `${QUOTE_HEADER}Primary Agent · the last answer ---\nquoted\n--- End Quote ---\nDo the thing`,
    images: ["/tmp/a.png", "/tmp/b.png"],
  };
  const element = render(promptRow(run), context());

  assert.match(allText(element), /Do the thing/, "the instruction shows without the serialized quote block");
  assert.equal(allNodes(element).some((node) => node._id === "delegation-prompt-chip-run-q-0"), true,
    "each Quote Chip is a chip of its own");
  assert.equal(allNodes(element).some((node) => node._id === "img-run-q-0"), true,
    "attached images are part of the prompt");
});

test("a Group Turn's { name, path } image renders by its real path, never [object Object]", () => {
  const run = {
    id: "run-gimg", provider: "codex", label: "codex #1", status: "running", text: "look",
    images: [{ name: "chart.png", path: "/abs/chart.png" }],
  };
  const element = render(promptRow(run), context());
  const node = allNodes(element).find((entry) => entry._id === "img-run-gimg-0");
  assert.ok(node, "the object image still renders a thumbnail or chip");
  assert.doesNotMatch(allText(element), /\[object Object\]/);
});

test("a delegation reply renders inside a left-aligned rounded bubble with semantic avatar and state borders", () => {
  const nodesOf = (run, ctx) => allNodes(render(replyRow(run), ctx ?? context()));
  const avatarBgOf = (run) => nodesOf(run).find((node) => node._id === `delegation-avatar-${run.id}`)?._props.bg?.[0];
  const avatarBorderOf = (run) => nodesOf(run).find((node) => node._id === `delegation-avatar-${run.id}`)?._props.border_color?.[0];
  const bubbleBorderOf = (run) => nodesOf(run).find((node) => node._id === `delegation-bubble-${run.id}`)?._props.border_color?.[0];
  const normal = { id: "run-n", sessionId: "s-1", provider: "codex", label: "codex #1", status: "running", streamText: "Working on it" };
  const blocked = { ...normal, id: "run-b", dialog: { id: "d", title: "Allow?", message: "", choices: [] } };
  const failed = { ...normal, id: "run-f", status: "failed", error: "Provider exited" };
  const claude = { ...normal, id: "run-c", provider: "claude" };

  assert.equal(nodesOf(normal).some((node) => node._id === "delegation-rail-run-n"), false, "no raw vertical rail wrapper");
  assert.equal(avatarBgOf(normal), `${theme.ansi4}/0.14`, "a normal avatar wears its Provider's tint");
  assert.equal(avatarBorderOf(normal), `${theme.ansi4}/0.28`);
  assert.equal(avatarBgOf(claude), `${theme.ansi5}/0.14`, "each Provider reads as itself");
  assert.equal(bubbleBorderOf(normal), `${theme.foreground}/0.11`, "normal reply bubble uses a subtle neutral border");
  assert.equal(avatarBgOf(blocked), `${theme.blocked}/0.14`, "a blocked avatar turns amber");
  assert.equal(avatarBorderOf(blocked), `${theme.blocked}/0.28`, "the avatar's outer ring follows the blocked state");
  assert.equal(bubbleBorderOf(blocked), `${theme.blocked}/0.36`, "a blocked reply bubble wears an amber border");
  assert.equal(avatarBgOf(failed), `${theme.ansi1}/0.14`, "a failed avatar turns red");
  assert.equal(avatarBorderOf(failed), `${theme.ansi1}/0.28`, "the avatar's outer ring follows the failed state");
  assert.equal(bubbleBorderOf(failed), `${theme.ansi1}/0.28`, "a failed reply bubble wears a red border");

  const warm = { id: "s-1", status: "open", promoted: false };
  const warmNodes = nodesOf(normal, context({ delegationSession: () => warm }));
  const speakerPill = warmNodes.find((node) => node._id === "delegation-run-n");
  const headRow = warmNodes.find((node) => node._id === "delegation-head-run-n");
  assert.ok(speakerPill?._props.hover, "only the compact speaker pill hovers/highlights");
  assert.ok(speakerPill?.onClick, "clicking the compact speaker pill jumps to Peek");
  assert.equal(headRow?._props.hover, undefined, "the full-width header row never highlights as a grey bar");
  assert.equal(Object.hasOwn(headRow ?? {}, "onClick"), false);

  const element = render(replyRow(normal), context());
  const bubble = allNodes(element).find((node) => node._id === "delegation-bubble-run-n");
  assert.equal(bubble?._props.rounded_tl?.[0], 4, "the reply tail points at its own avatar above");
  assert.match(allText(element), /provider-icon:codex/);
  assert.match(allText(element), /codex #1/);
  assert.match(allText(element), /Working/);
  assert.match(allText(element), /Working on it/, "streaming Markdown is the reply body");
});

test("provider avatars use a provider-sized image inside the shared circular rail across Primary Agent and member voices", () => {
  const avatarCards = loadCards({
    providerIcon: (provider, size) => {
      return fakeElement().id(`provider-image-${provider}-${size}`).size(size).flex_none();
    },
  }, ["row"]);
  const layouts = {
    pi: { size: 19, rounded: false },
    claude: { size: 26, rounded: true },
    codex: { size: 26, rounded: true },
    agy: { size: 19, rounded: false },
    myflicker: { size: 26, rounded: true },
  };
  const providers = Object.keys(layouts);
  const assertAvatar = (element, avatarId, provider) => {
    const avatar = allNodes(element).find((node) => node._id === avatarId);
    assert.ok(avatar, `${provider}: provider avatar exists`);
    const image = allNodes(avatar).find((node) => String(node._id).startsWith(`provider-image-${provider}-`));
    assert.ok(image, `${provider}: provider icon is inside this avatar`);
    assert.equal(image._props.size?.[0], layouts[provider].size, `${provider}: uses its measured canvas size`);
    assert.equal(Boolean(image._props.rounded_full), layouts[provider].rounded,
      `${provider}: only square canvas assets receive image-layer circular cropping`);
    assert.equal(avatar._props.size?.[0], 28, `${provider}: keeps the 28 px avatar slot`);
    assert.ok(avatar._props.rounded_full, `${provider}: keeps the circular outside edge`);
    assert.ok(avatar._props.overflow_hidden, `${provider}: clips image pixels to the inside of the ring`);
    assert.ok(avatar._props.border_1, `${provider}: keeps the 1 px state ring`);
  };

  for (const provider of providers) {
    const primaryId = `primary-${provider}`;
    const primaryRow = buildRows([
      { id: primaryId, kind: "assistant", ts: 1, text: "Primary Agent" },
    ], state())[0];
    const primary = avatarCards.row(primaryRow, context({ provider, providerLabel: provider }));
    assertAvatar(primary, `turn-avatar-${primaryId}`, provider);

    const run = {
      id: `delegation-${provider}`, provider, label: provider, status: "completed", result: "Done",
    };
    const delegation = avatarCards.row({ id: `reply-${run.id}`, kind: "delegation-reply", run, latest: true }, context());
    assertAvatar(delegation, `delegation-avatar-${run.id}`, provider);

    const memberRun = { ...run, id: `member-${provider}` };
    const member = avatarCards.row({ id: `reply-${memberRun.id}`, kind: "delegation-reply", run: memberRun, latest: true }, context({ groupMode: true }));
    assertAvatar(member, `delegation-avatar-${memberRun.id}`, provider);
  }
});

test("a working turn shows one pulse line with its progress and elapsed time, stream or not", () => {
  const run = { id: "run-p", provider: "codex", label: "codex #1", ts: 0, status: "running", progress: { text: "Reading src/main.js" } };
  const element = render(replyRow(run), context({ now: 4200 }));
  const pulse = allNodes(element).find((node) => node._id === "delegation-pulse-run-p");
  assert.ok(pulse, "a turn that streams nothing still shows a pulse");
  assert.match(allText(pulse), /Reading src\/main\.js/, "it says what the agent is doing");
  assert.match(allText(pulse), /4\.2s/, "and how long it has been at it");
  assert.equal(allNodes(element).some((node) => node._id === "delegation-body-run-p"), false,
    "the progress is the pulse line, never a second body");

  const streaming = render(replyRow({ ...run, streamText: "Here is the plan" }), context({ now: 4200 }));
  assert.match(allText(streaming), /Here is the plan/);
  assert.match(allText(allNodes(streaming).find((node) => node._id === "delegation-pulse-run-p")), /4\.2s/,
    "a streaming turn keeps the elapsed clock too");

  const done = render(replyRow({ ...run, status: "completed", result: "Done" }), context({ now: 4200 }));
  assert.equal(allNodes(done).some((node) => node._id === "delegation-pulse-run-p"), false, "a finished turn has no pulse");
});

test("a finished reply falls back to its result when no stream arrived", () => {
  const run = { id: "run-r", provider: "claude", label: "claude #1", status: "completed", result: "**Done** and safe" };
  const element = render(replyRow(run), context());
  assert.match(allText(element), /\*\*Done\*\* and safe/);
});

test("a finished reply shows model · duration metadata and a Copy control", () => {
  const run = { id: "run-m", provider: "codex", label: "codex #1", status: "completed", result: "notes", model: "gpt-5", durationMs: 4200 };
  const element = render(replyRow(run), context({ modelName: (m) => `name:${m}` }));
  assert.match(allText(element), /name:gpt-5/);
  assert.match(allText(element), /4\.2s/);
  assert.equal(allNodes(element).some((node) => node._id === "copy-reply:run-m"), true);

  const bare = render(replyRow({ ...run, model: null, durationMs: null }), context());
  assert.doesNotMatch(allText(bare), /name:/, "metadata is omitted when unavailable");
});

test("a completed turn without a final answer shows its last progress separately and names the missing reply", () => {
  const run = { id: "run-no-final", provider: "codex", label: "codex #1", status: "completed", result: null,
    noFinalReply: true, partial: "I found a likely cause." };
  const element = render(replyRow(run), context());
  assert.match(allText(element), /No final reply/);
  assert.match(allText(element), /I found a likely cause/);
});

test("a long finished reply shows all text by default and can be manually folded, while streaming never folds", () => {
  const toggled = [];
  const long = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
  const done = { id: "run-l", provider: "codex", label: "codex #1", status: "completed", result: long };
  const ctx = context({ toggle: (key) => toggled.push(key) });

  const full = render(replyRow(done), ctx);
  const fold = allNodes(full).find((node) => node._id === "delegation-fold-run-l");
  assert.ok(fold?.onClick, "a long finished reply has a manual fold control");
  assert.match(allText(fold), /Fold reply/);
  assert.doesNotMatch(allText(full), /Show full reply/, "the completed answer starts fully visible");
  fold.onClick({}, { stop_propagation() {} });
  assert.deepEqual(toggled, ["reply-folded:run-l"]);

  const folded = render(replyRow(done), context({ expanded: new Set(["reply-folded:run-l"]) }));
  assert.match(allText(allNodes(folded).find((node) => node._id === "delegation-fold-run-l")), /Show full reply \(30 lines\)/);

  const streaming = { ...done, status: "running", result: null, streamText: long };
  assert.equal(allNodes(render(replyRow(streaming), ctx)).some((node) => node._id === "delegation-fold-run-l"), false,
    "a streaming reply is never folded while it grows");
});

test("only the newest turn carries session lifecycle controls, flat on wide panes and behind ⋯ on narrow ones", () => {
  const running = { id: "run-x", sessionId: "s-1", provider: "codex", label: "codex #1", text: "go", status: "running" };
  const session = { status: "open", promoted: false, reopenable: false, terminal: "t-child", resumable: true };
  const ids = (element) => allNodes(element).map((node) => node._id).filter(Boolean);

  const wide = render(replyRow(running), context({ colW: 720, delegationSession: () => session }));
  assert.equal(ids(wide).includes("delegation-stop-run-x"), true, "Stop is always visible on a running turn");
  assert.equal(ids(wide).includes("delegation-peek-run-x"), true);
  assert.equal(ids(wide).includes("delegation-tab-run-x"), true);
  assert.equal(ids(wide).includes("delegation-close-run-x"), true);

  const narrow = render(replyRow(running), context({ colW: 400, delegationSession: () => session }));
  assert.equal(ids(narrow).includes("delegation-stop-run-x"), true, "Stop survives the narrow layout");
  assert.equal(ids(narrow).includes("delegation-peek-run-x"), false);
  assert.equal(ids(narrow).includes("delegation-more-run-x"), true, "Peek / ↗ Tab / Close collapse into ⋯");

  const opened = render(replyRow(running), context({ colW: 400, expanded: new Set(["delegation-actions:run-x"]), delegationSession: () => session }));
  assert.equal(ids(opened).includes("delegation-peek-run-x"), true, "⋯ reveals the lifecycle controls");

  const old = render(replyRow(running, { latest: false }), context({ delegationSession: () => session }));
  assert.equal(ids(old).includes("delegation-stop-run-x"), false, "an older turn has no lifecycle controls");
  assert.equal(ids(old).includes("delegation-close-run-x"), false);
});

test("a closed or promoted session keeps Reopen / Open tab visible at every width", () => {
  const run = { id: "run-c", sessionId: "s-1", provider: "codex", label: "codex #1", status: "completed", result: "done" };
  const ids = (element) => allNodes(element).map((node) => node._id).filter(Boolean);

  const closed = render(replyRow(run), context({
    colW: 400, delegationSession: () => ({ status: "closed", promoted: false, reopenable: true, sessionFile: "/saved.jsonl" }),
  }));
  assert.match(allText(closed), /Closed/);
  assert.equal(ids(closed).includes("delegation-reopen-run-c"), true);

  const promoted = render(replyRow(run), context({
    colW: 400, delegationSession: () => ({ status: "open", promoted: true, reopenable: false }),
  }));
  assert.match(allText(promoted), /in a tab/);
  assert.equal(ids(promoted).includes("delegation-tab-run-c"), true);
});

test("a permission stays inline with full details, while a complex question points at Peek", () => {
  const answered = [];
  const cx = { stop_propagation() {} };
  const dialog = {
    id: "dlg-1", title: "Run this command?", message: "rg -n parser src",
    tool: { name: "Bash", detail: { type: "bash", command: "rg -n parser src" } },
    choices: [{ id: "allow", kind: "allow", label: "Allow" }, { id: "deny", kind: "deny", label: "Deny" }],
  };
  const blocked = { id: "run-p", sessionId: "s-1", provider: "codex", label: "codex #1", status: "running", streamText: "thinking" };
  const element = render(replyRow(blocked, { dialog }), context({ answerDelegation: (id, choice, eventCx) => answered.push([id, choice, eventCx]) }));

  assert.match(allText(element), /Run this command\?/);
  assert.match(allText(element), /rg -n parser src/, "the command is shown in full, never blind-approved");
  const allow = allNodes(element).find((node) => node._id === "delegation-choice-run-p-allow");
  assert.ok(allow?.onClick);
  allow.onClick({}, cx);
  assert.deepEqual(answered, [["s-1", "allow", cx]]);

  const waiting = { ...blocked, id: "run-w", dialog: null };
  const peeked = [];
  const question = render(replyRow(waiting, { waiting: { id: "q", title: "Which file?" } }),
    context({ peekDelegation: (id, eventCx) => peeked.push([id, eventCx]) }));
  const answer = allNodes(question).find((node) => node._id === "delegation-peek-waiting-run-w");
  assert.ok(answer?.onClick, "a complex dialog answers in Peek");
  answer.onClick({}, cx);
  assert.deepEqual(peeked, [["s-1", cx]]);
  assert.equal(allNodes(question).some((node) => typeof node._id === "string" && node._id.startsWith("delegation-choice-")), false);
});

test("user and Primary Agent messages share one left rail, and only a multi-agent Chat names the Primary role", () => {
  const userEl = cardsModule.item({ id: "u1", kind: "user", ts: 400, text: "hello" }, { ...context(), provider: "codex" });
  const userBubble = allNodes(userEl).find((node) => node._id === "user-bubble-u1");
  assert.ok(userBubble, "ordinary user message renders inside an identifiable rounded bubble");
  assert.equal(userBubble._props.bg?.[0], `${theme.accent}/0.08`);
  assert.equal(userBubble._props.border_color?.[0], `${theme.accent}/0.18`);
  assert.equal(userBubble._props.rounded_tl?.[0], 4, "the tail points up at the identity head");
  const userHead = allNodes(userEl).find((node) => node._id === "user-head-u1");
  assert.ok(userHead, "the person's own turn carries the same identity line as an agent's");
  assert.ok(allNodes(userEl).find((node) => node._id === "user-avatar-u1"), "a 28 px avatar opens the rail");
  assert.match(allText(userHead), /You/, "who is speaking, beside when");

  const item = { id: "a1", kind: "assistant", ts: 500, text: "answer" };
  const element = cardsModule.row({ id: "a1", kind: "item", item, turnHead: true, speaker: true }, { ...context(), provider: "codex", providerLabel: "Codex" });
  const text = allText(element);
  assert.match(text, /provider-icon:codex/);
  assert.match(text, /Codex/, "the Primary Agent names its Provider");
  assert.match(text, /Primary/, "once Delegation Runs exist, its role is named too");
  const multiBubble = allNodes(element).find((node) => node._id === "assistant-bubble-a1");
  assert.ok(multiBubble, "multi-agent Primary Agent reply renders in a rounded bubble");
  assert.equal(multiBubble._props.border_color?.[0], `${theme.foreground}/0.11`);
  assert.equal(multiBubble._props.rounded_tl?.[0], 4);

  const bare = cardsModule.row({ id: "a1", kind: "item", item, turnHead: true }, { ...context(), provider: "codex", providerLabel: "Codex" });
  assert.ok(allNodes(bare).find((node) => node._id === "turn-head-a1"), "a pure Primary Chat still names its Provider");
  assert.doesNotMatch(allText(bare), /Primary/, "but needs no role chip when it is the only voice");
  const bareBubble = allNodes(bare).find((node) => node._id === "assistant-bubble-a1");
  assert.ok(bareBubble, "a pure Primary Chat answer also renders in a left-aligned rounded bubble");
  assert.equal(bareBubble._props.bg?.[0], `${theme.foreground}/0.035`);
});

test("a closed Delegated Session's speaker header is not a door back into it", () => {
  const run = { id: "run-c", ts: 1_000, provider: "codex", label: "codex #1", status: "completed", result: "Done." };
  const closed = { id: "s-1", provider: "codex", label: "codex #1", status: "closed", promoted: false, reopenable: true, resumable: false };
  const peeked = [];

  const element = render(replyRow(run), context({ delegationSession: () => closed, peekDelegation: (id) => peeked.push(id) }));
  const head = allNodes(element).find((node) => node._id === "delegation-run-c");
  assert.equal(Object.hasOwn(head ?? {}, "onClick"), false, "clicking the header of a closed session does nothing (spec #34 story 17)");
  assert.equal(head?._props.cursor_pointer, undefined, "and it does not even look clickable");
  assert.match(allText(element), /Closed/);
  assert.equal(allNodes(element).some((node) => node._id === "delegation-reopen-run-c"), true,
    "the Reopen button is the one way back");
  assert.deepEqual(peeked, []);
});

test("a warm or promoted session's speaker header still jumps to it", () => {
  const run = { id: "run-w", ts: 1_000, provider: "codex", label: "codex #1", sessionId: "s-1", status: "completed", result: "Done." };
  const warm = { id: "s-1", provider: "codex", label: "codex #1", status: "open", promoted: false, reopenable: false, resumable: true, terminal: "t-1" };
  const peeked = [];
  const element = render(replyRow(run), context({ delegationSession: () => warm, peekDelegation: (id) => peeked.push(id) }));
  const head = allNodes(element).find((node) => node._id === "delegation-run-w");
  assert.equal(Object.hasOwn(head ?? {}, "onClick"), true, "a warm session's header opens Peek");
  head.onClick({}, {});
  assert.deepEqual(peeked, ["s-1"]);

  const promoted = { ...warm, promoted: true };
  const inTab = render(replyRow(run), context({ delegationSession: () => promoted }));
  assert.equal(Object.hasOwn(allNodes(inTab).find((node) => node._id === "delegation-run-w") ?? {}, "onClick"), true,
    "a promoted session's header focuses its tab");
});

test("a Group Chat reply has no Quote back control; a Primary Chat reply does", () => {
  const run = { id: "run-gq", provider: "codex", label: "codex #1", status: "completed", result: "Done" };
  const group = render(replyRow(run), context({ quoteDelegation: null }));
  assert.equal(allNodes(group).some((node) => node._id === "delegation-quote-run-gq"), false,
    "no Quote back button in a Group Chat");

  const primary = render(replyRow(run), context());
  assert.equal(allNodes(primary).some((node) => node._id === "delegation-quote-run-gq"), true);
});

// ---- one turn, one head: tool rows share the speaker's identity line ----------

test("a turn's work group, prose and footer hang under its first row instead of a second avatar", () => {
  const rows = buildRows([
    { id: "u1", kind: "user", ts: 1, text: "go" },
    tool("t1", 2), tool("t2", 3),
    { id: "a1", kind: "assistant", ts: 4, text: "answer", durationMs: 800, usage: { output: 2 } },
  ], state());
  assert.deepEqual(rows.map((row) => [row.id, row.turnHead ?? null]), [
    ["u1", null], ["g-t1", true], ["a1", false],
  ], "only the first Primary Agent row of the turn is the head");

  const next = buildRows([
    { id: "u1", kind: "user", ts: 1, text: "go" },
    tool("t1", 2),
    { id: "a1", kind: "assistant", ts: 3, text: "first" },
    { id: "u2", kind: "user", ts: 4, text: "again" },
    tool("t3", 5),
    { id: "a2", kind: "assistant", ts: 6, text: "second" },
  ], state());
  assert.deepEqual(next.map((row) => [row.id, row.turnHead ?? null]), [
    ["u1", null], ["g-t1", true], ["a1", false], ["u2", null], ["g-t3", true], ["a2", false],
  ], "each new person's turn opens a fresh head");
});

test("a Delegation Run pair ends the Primary Agent's run of rows: what follows is a new turn", () => {
  const rows = buildRows([
    { id: "u1", kind: "user", ts: 1, text: "go" },
    tool("t1", 2),
    { id: "a1", kind: "assistant", ts: 3, text: "before" },
    { id: "a2", kind: "assistant", ts: 5, text: "after" },
  ], state(), [
    { id: "r1", ts: 4, sessionId: "s-1", provider: "codex", label: "codex #1", text: "check", status: "running" },
  ]);
  assert.deepEqual(rows.map((row) => [row.id, row.turnHead ?? null]), [
    ["u1", null], ["g-t1", true], ["a1", false],
    ["r1", null], ["reply-r1", null],
    ["a2", true],
  ], "a Primary Agent reply after a Delegation Run names itself again");
});

test("a tool row after the head indents to the same content column", () => {
  const bash = { id: "t1", kind: "tool", ts: 2, title: "ls", status: "completed", detail: { type: "bash", command: "ls" } };
  const lead = render({ id: "t1", kind: "item", item: bash, turnHead: true }, context());
  const rest = render({ id: "t1", kind: "item", item: bash, turnHead: false }, context());
  assert.equal(lead._children[0]._props.pl, undefined, "the head starts on the rail's own left edge");
  assert.equal(rest._children[0]._props.pl?.[0], 38, "the rest of the turn indents past the 28 px avatar and its 10 px gap");
});

test("short messages shrink-wrap while long prompts, code and diffs take the content column", () => {
  const short = cardsModule.item({ id: "u2", kind: "user", ts: 1, text: "hi" }, context({ colW: 900 }));
  const shortBubble = allNodes(short).find((node) => node._id === "user-bubble-u2");
  assert.equal(shortBubble._props.max_w?.[0], 862, "the bubble may use the whole rail's content column");
  assert.equal(shortBubble._props.w_full, undefined, "but a short message stays as wide as its words");

  const long = cardsModule.item({ id: "u3", kind: "user", ts: 1, text: "x".repeat(400) }, context({ colW: 900 }));
  const longBubble = allNodes(long).find((node) => node._id === "user-bubble-u3");
  assert.equal(longBubble._props.max_w?.[0], 862);
  assert.ok(longBubble._props.w_full, "a long prompt uses the full content column, never a narrow right-hand box");

  const reply = { id: "run-w", provider: "codex", label: "codex #1", status: "completed", result: "Done" };
  const el = render(replyRow(reply), context({ colW: 900 }));
  const bubble = allNodes(el).find((node) => node._id === "delegation-bubble-run-w");
  assert.equal(bubble._props.max_w?.[0], 862, "an agent's prose shares the same 960 px-era column");
});

test("lifecycle controls sit beside the turn's metadata, never exiled to the pane's far edge", () => {
  const run = { id: "run-x", sessionId: "s-1", provider: "codex", label: "codex #1", status: "running", streamText: "Working" };
  const session = { status: "open", promoted: false, terminal: "t-1", resumable: true };
  const el = render(replyRow(run), context({ colW: 1400, delegationSession: () => session }));
  const head = allNodes(el).find((node) => node._id === "delegation-head-run-x");
  const kids = head?._children ?? [];
  const holds = (kid, id) => allNodes(kid).some((node) => node._id === id);
  const controlsAt = kids.findIndex((kid) => holds(kid, "delegation-stop-run-x"));
  const spacer = kids.findIndex((kid) => Boolean(kid?._props?.flex_1));
  assert.ok(controlsAt > 0, "Stop / Peek follow the speaker pill and the time");
  assert.ok(controlsAt < spacer, "no flex spacer pushes the controls away");
  assert.equal(spacer, kids.length - 1, "the trailing spacer only closes the row");
  const ids = allNodes(kids[controlsAt]).map((node) => node._id).filter((id) => typeof id === "string");
  assert.deepEqual(ids, ["delegation-stop-run-x", "delegation-peek-run-x", "delegation-tab-run-x", "delegation-close-run-x"],
    "the whole lifecycle stays one compact cluster beside the metadata");
});

test("a turn that opens with a work group draws one identity line, and the prose after it only indents", () => {
  const rows = buildRows([
    { id: "u1", kind: "user", ts: 1, text: "go" },
    tool("t1", 2), tool("t2", 3),
    { id: "a1", kind: "assistant", ts: 4, text: "done" },
  ], state());
  const lead = render(rows.find((row) => row.id === "g-t1"), context({ provider: "codex", providerLabel: "Codex" }));
  assert.ok(allNodes(lead).find((node) => node._id === "turn-head-g-t1"), "the work group opens with the speaker's head");
  assert.ok(allNodes(lead).find((node) => node._id === "turn-avatar-g-t1"), "avatar above the tool summary");
  assert.match(allText(lead), /Codex/);

  const rest = render(rows.find((row) => row.id === "a1"), context({ provider: "codex", providerLabel: "Codex" }));
  assert.equal(allNodes(rest).some((node) => node._id === "turn-head-a1"), false, "the prose in the same turn repeats no avatar");
  assert.equal(allNodes(rest).some((node) => String(node._id).startsWith("turn-avatar-")), false);
  assert.equal(rest._children[0]._props.pl?.[0], 38, "it only indents to that head's content column");
});

// ---- the rail is a real two-column layout -------------------------------------

test("every voice opens on one two-column rail: a 28 px avatar, 10 px of air, then the content column", () => {
  const userItem = { id: "u1", kind: "user", ts: 400, text: "hello" };
  const userEl = render({ id: "u1", kind: "item", item: userItem }, context());
  const rail = userEl._children[0];
  assert.equal(rail._props.gap?.[0], 10, "the avatar slot and the content column are 10 px apart");
  assert.equal(rail._children[0]._props.size?.[0], 28, "the avatar occupies a fixed 28 px slot");
  const userColumn = rail._children[1];
  assert.ok(userColumn._props.flex_1, "and everything else is one flexible content column");
  assert.equal(userColumn._children[0]._id, "user-head-u1", "the identity line is inside that column");
  assert.equal(userColumn._children[1]._children[0]._id, "user-bubble-u1",
    "the bubble starts on the very same x = 38 axis");

  const groupRows = buildRows([
    { id: "u1", kind: "user", ts: 1, text: "go" },
    tool("t1", 2), tool("t2", 3),
  ], state("working"));
  const groupEl = render(groupRows.find((row) => row.id === "g-t1"), context({ provider: "codex", providerLabel: "Codex" }));
  const groupRail = groupEl._children[0];
  assert.equal(groupRail._children[0]._props.size?.[0], 28, "a turn head puts its provider avatar in the same slot");
  assert.equal(groupRail._children[1]._children[0]._id, "turn-head-g-t1");
  assert.ok(allNodes(groupRail._children[1]).find((node) => node._id === "grp-g-t1"), "the tool summary follows in the column");
});

test("a turn that opens with a tool still names the Primary Agent when Delegation Runs exist", () => {
  const rows = buildRows([
    { id: "u1", kind: "user", ts: 1, text: "go" },
    tool("t1", 2), tool("t2", 3),
  ], state("working"), [
    { id: "r1", ts: 9, sessionId: "s-1", provider: "codex", label: "codex #1", text: "check", status: "running", anchorItemId: "u1" },
  ]);
  const head = rows.find((row) => row.id === "g-t1");
  assert.equal(head.speaker, true, "the marker rides the turn's first row, not only an assistant one");
  const el = render(head, context({ provider: "codex", providerLabel: "Codex" }));
  assert.match(allText(el), /Codex/);
  assert.match(allText(el), /Primary/, "the role chip is named even though the turn starts with tools");
});

test("an agent card and a custom item keep the turn head of the row that opens the turn", () => {
  const agent = { id: "ag1", kind: "tool", ts: 2, title: "review the diff", status: "running", detail: { type: "agent", agentType: "codex" } };
  const rows = buildRows([{ id: "u1", kind: "user", ts: 1, text: "go" }, agent], state("working"));
  const phase = rows.find((row) => row.executionGroup);
  assert.equal(phase.turnHead, true, "an agent tool opens the single execution group for its turn");
  assert.ok(phase.items.some((item) => item.id === "ag1"), "the agent tool remains available in expanded history");
  assert.ok(allNodes(render(phase, context({ provider: "codex", providerLabel: "Codex" })))
    .find((node) => node._id === `turn-head-${phase.id}`), "the execution group keeps its identity head");

  const customEl = render({ id: "c1", kind: "item", item: { id: "c1", kind: "custom", ts: 3, text: "hi", customType: "note" }, turnHead: true }, context());
  assert.ok(allNodes(customEl).find((node) => node._id === "turn-head-c1"), "a custom item gets the same head");
});

test("a continuation row in the same turn keeps its own time; the head's identity line owns it", () => {
  const answer = { id: "a1", kind: "assistant", ts: 1_000, text: "answer" };
  const head = render({ id: "a1", kind: "item", item: answer, turnHead: true, slot: true }, context());
  assert.equal(allNodes(head).some((node) => node._id === "ts-a1"), false,
    "the head's identity line already shows when");
  const rest = render({ id: "a2", kind: "item", item: { ...answer, id: "a2" }, turnHead: false, slot: true }, context());
  assert.equal(allNodes(rest).some((node) => node._id === "ts-a2"), true,
    "a continuation row has no identity line, so it keeps the time in its action row");
});

test("bubbles wear a 12 px radius with a 4 px tail, and notices/activity align to the 38 px axis", () => {
  const user = render({ id: "u1", kind: "item", item: { id: "u1", kind: "user", ts: 1, text: "hello" } }, context());
  const bubble = allNodes(user).find((node) => node._id === "user-bubble-u1");
  assert.equal(bubble._props.rounded?.[0], 12);
  assert.equal(bubble._props.rounded_tl?.[0], 4);

  const notice = render({ id: "n1", kind: "item", item: { id: "n1", kind: "notice", text: "extension warning", level: "warning" } }, context());
  assert.equal(notice._children[0]._props.pl?.[0], 38, "a notice sits on the content axis, never at the panel edge");
  const compaction = render({ id: "n2", kind: "item", item: { id: "n2", kind: "notice", source: "compaction", text: "compacted" } }, context());
  assert.equal(compaction._children[0]._props.pl?.[0], 38);
  const activity = render({ id: "activity", kind: "activity" }, context({ activity: { text: "Working", since: 9_500 } }));
  assert.equal(activity._children[0]._props.pl?.[0], 38, "the live activity line shares the axis too");
});

test("Delegation Run process details are isolated, exclude the displayed answer, and preserve order", () => {
  const make = (id) => ({ id, status: "completed", result: "final answer", processItems: [
    { id: "thought", kind: "thinking", text: "reasoning", ts: 1 },
    { id: "tool", kind: "tool", name: "read", status: "done", ts: 2 },
    { id: "answer", kind: "assistant", text: "final answer", stopReason: "end_turn", ts: 3 },
  ] });
  const rows = buildRows([], state(), [make("a"), make("b")]);
  const [a, b] = rows.filter((row) => row.kind === "delegation-reply");
  assert.ok(a.processGroup && b.processGroup);
  assert.notEqual(a.processGroup.id, b.processGroup.id);
  assert.deepEqual(a.processGroup.items.map((item) => item.kind), ["thinking", "tool"]);
  assert.notEqual(a.processGroup.items[0].id, b.processGroup.items[0].id);
  assert.equal(defaultOpen(a.processGroup), false);
});

test("live Delegation Run displays last real event age and expandable process", () => {
  const run = { id: "live", status: "running", ts: 1000, lastEventAt: 6000, progress: "Reading file", processItems: [
    { id: "t", kind: "tool", name: "read", title: "Read file", status: "running", ts: 5000 },
  ] };
  const row = buildRows([], state(), [run]).find((r) => r.kind === "delegation-reply");
  const folded = render(row, context());
  assert.match(allText(folded), /Reading file/);
  assert.match(allText(folded), /4(?:\.0)?s.*ago/);
  assert.match(allText(folded), /Execution details/);
  const realCards = loadCards({ duration: (ms) => `${ms / 1000}s` }, ["row"]);
  const expanded = realCards.row(row, context({ groupOpen: () => true }));
  assert.match(allText(expanded), /Read file/);
});

test("process expansion is scoped to each run and does not duplicate displayed live or stopped output", () => {
  const make = (id, status, body) => ({ id, status, ts: 1000, ...(status === "running" ? { streamText: body } : { result: body }), processItems: [
    { id: "step", kind: "tool", name: "read", status: "done", ts: 2000 },
    { id: "message", kind: "assistant", text: body, streaming: status === "running", ts: 3000 },
  ] });
  const rows = buildRows([], state(), [make("one", "running", "live body"), make("two", "stopped", "stopped body")]);
  const [one, two] = rows.filter((r) => r.kind === "delegation-reply");
  assert.notEqual(one.processGroup.id, two.processGroup.id);
  const realCards = loadCards({ duration: (ms) => `${ms / 1000}s` }, ["row"]);
  let toggled;
  const c = context({ groupOpen: () => true, toggle: (id) => { toggled = id; } });
  const element = realCards.row(one, c);
  assert.equal(allText(element).split("live body").length - 1, 1);
  allNodes(element).find((node) => node._id === `grp-${one.processGroup.id}`).click({}, {});
  assert.equal(toggled, one.processGroup.id);
  assert.equal(allText(realCards.row(two, c)).split("stopped body").length - 1, 1);
  assert.equal(defaultOpen(two.processGroup), false);
});

test("queued and waiting states are explicit and missing event time is honest", () => {
  const queued = allText(render(replyRow({ id: "queued", status: "starting", progress: "Waiting for previous turn…" }), context()));
  assert.match(queued, /Waiting for previous turn/);
  assert.doesNotMatch(queued, /Working/);
  assert.doesNotMatch(queued, /Waiting for first update/);
  const working = allText(render(replyRow({ id: "working", status: "running" }), context()));
  assert.match(working, /Waiting for first update/);
  const waiting = allText(render(replyRow({ id: "waiting", status: "running", waiting: { title: "Input required" } }), context()));
  assert.match(waiting, /Waiting for your response/);
  assert.match(waiting, /Answer in Peek/);
});

test("settled runs do not animate stale streaming thoughts or running tools", () => {
  const run = { id: "stopped", status: "stopped", result: "partial", processItems: [
    { id: "thinking", kind: "thinking", text: "thought", streaming: true },
    { id: "tool", kind: "tool", name: "read", status: "running" },
  ] };
  const group = buildRows([], state(), [run]).find((r) => r.kind === "delegation-reply").processGroup;
  assert.equal(group.items[0].streaming, false);
  assert.equal(group.items[1].status, "stopped");
  assert.equal(run.processItems[0].streaming, true, "the host item is not mutated");
  assert.equal(defaultOpen(group), false);
});

test("multi-part stopped output appears once outside its process history", () => {
  const run = { id: "stop-parts", status: "stopped", result: "part one\n\npart two", processItems: [
    { id: "tool", kind: "tool", name: "read", status: "done" },
    { id: "a", kind: "assistant", text: "part one" },
    { id: "b", kind: "assistant", text: "part two" },
  ] };
  const row = buildRows([], state(), [run]).find((r) => r.kind === "delegation-reply");
  assert.deepEqual(row.processGroup.items.map((item) => item.kind), ["tool"]);
});

test("repeated process prose remains available when only the last copy is displayed", () => {
  const run = { id: "repeat", status: "completed", noFinalReply: true, partial: "same text", processItems: [
    { id: "earlier", kind: "assistant", text: "same text", phase: "commentary" },
    { id: "tool", kind: "tool", name: "read", status: "done" },
    { id: "later", kind: "assistant", text: "same text" },
  ] };
  const row = buildRows([], state(), [run]).find((r) => r.kind === "delegation-reply");
  assert.equal(row.processGroup.items.filter((item) => item.kind === "assistant").length, 1);
  assert.match(row.processGroup.items[0].id, /earlier$/);
});

test("hovering delegated process output never exposes Primary Chat reply actions", () => {
  const run = { id: "scoped", status: "completed", result: "answer", processItems: [
    { id: "progress", kind: "assistant", text: "preparing", phase: "commentary" },
    { id: "tool", kind: "tool", name: "read", status: "done" },
    { id: "answer", kind: "assistant", text: "answer", stopReason: "end_turn" },
  ] };
  const row = buildRows([], state(), [run]).find((r) => r.kind === "delegation-reply");
  const progress = row.processGroup.items.find((item) => item.kind === "assistant");
  const realCards = loadCards({}, ["row"]);
  let toggled = null;
  const nodes = allNodes(realCards.row(row, context({ groupOpen: () => true, hover: progress.id, quoteReply() {},
    toggle: (id) => { toggled = id; } })));
  assert.equal(nodes.some((node) => node._id === `quote-${progress.id}`), false);
  const tool = row.processGroup.items.find((item) => item.kind === "tool");
  nodes.find((node) => node._id === `tool-${tool.id}`).click({}, {});
  assert.equal(toggled, tool.id, "tool details remain independently clickable");
});

function loadClockTick(source, clock) {
  const start = source.indexOf("  clockTick() {");
  const end = source.indexOf("\n  }", start);
  assert.ok(start >= 0 && end > start);
  return new Function("Date", `return function() { ${source.slice(start + "  clockTick() {".length, end)} };`)(clock);
}

test("clock refreshes an active Delegation Run while the Primary Chat is idle", async () => {
  const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
  let now = 6000, calls = 0;
  const tickClock = loadClockTick(source, { now: () => now });
  const view = { lastSec: 5, groupMode: false, store: { working: () => false, state: { dialog: null } },
    timelineRuns: () => { calls++; return [{ status: "running" }]; } };
  assert.equal(tickClock.call(view), true);
  assert.equal(view.lastSec, 6);
  assert.equal(tickClock.call(view), false);
  assert.equal(calls, 1, "same-second ticks do not scan the runs");
  view.timelineRuns = () => [{ status: "completed" }];
  now = 7000;
  assert.equal(tickClock.call(view), false);
  view.store.working = () => true;
  now = 8000;
  assert.equal(tickClock.call(view), true, "Primary Agent activity also refreshes");
});
test("Group Chat timer refreshes a silent active Member Turn once per second and stops when settled", async () => {
  const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
  const start = source.indexOf("  groupTick(cx) {");
  const end = source.indexOf("\n  }", start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start + "  groupTick(cx) {".length, end);
  let now = 6000, notices = 0;
  const tick = new Function("cx", "focused", "Date", body);
  const view = { lastSec: 5, peekMode: true, groupGitAt: 6000, sweptAt: 6000,
    myPane: () => null, syncGroupTitle: () => false, publishGroups: () => false,
    syncGroupMemberOwners() {}, publishGroupContext() {}, refreshGroupBranch() {}, sweepOrphans() {},
    debug: { mark() {} }, timelineRuns: () => [{ status: "running" }], groupMode: true };
  view.clockTick = loadClockTick(source, { now: () => now });
  tick.call(view, { notify: () => notices++ }, () => null, { now: () => now });
  assert.equal(notices, 1);
  tick.call(view, { notify: () => notices++ }, () => null, { now: () => now });
  assert.equal(notices, 1);
  now = 7000;
  tick.call(view, { notify: () => notices++ }, () => null, { now: () => now });
  assert.equal(notices, 2);
  view.timelineRuns = () => [{ status: "completed" }];
  now = 8000;
  tick.call(view, { notify: () => notices++ }, () => null, { now: () => now });
  assert.equal(notices, 2);
});
