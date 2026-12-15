import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { buildRows } from "../mods/chat/rows.js";
import { QUOTE_HEADER, parseQuotedMessage, quoteChipLabel } from "../mods/chat/delegation.js";
import { commandChips, fileTarget, latestActionLabel, searchChips, stepLabel } from "../mods/chat/tool-format.js";

const state = (phase = "idle") => ({ phase, dialog: null });
const tool = (id, ts, extra = {}) => ({ id, kind: "tool", ts, title: id, status: "completed", ...extra });

test("Delegation Runs sort by time, split work groups, and leave children and activity in place", () => {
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
    ["delegation", "d1"],
    ["group", "g-t2"],
    ["delegation", "d2"],
    ["item", "t4"],
    ["item", "answer"],
    ["activity", "activity"],
  ]);
  assert.deepEqual(rows.find((row) => row.id === "g-t1").items.map((item) => item.id), ["t1", "owner"]);
  assert.deepEqual(rows.find((row) => row.id === "g-t2").items.map((item) => item.id), ["t2", "t3"],
    "the primary item at the same millisecond stays before a Delegation Run and can finish its work group");
  assert.equal(rows.children.get("owner")[0], child, "nested run output remains attached to its agent card");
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
    ["item", "u1"], ["item", "a1"], ["delegation", "d1"], ["item", "u2"],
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
    ["group", "g-late-primary"], ["delegation", "d1"], ["item", "unknown-time"],
  ], "the late same-time primary item still precedes the Delegation Run card");
  const primary = rows.flatMap((row) => row.kind === "group" ? row.items.map((item) => item.id)
    : row.kind === "item" ? [row.item.id] : []);
  assert.deepEqual(primary, ["late-primary", "older-primary", "unknown-time"]);
});

function fakeElement() {
  const node = { _children: [], _props: {} };
  const builder = new Proxy(node, {
    get(target, method) {
      if (method in target) return target[method];
      if (method === "id") return (value) => { target._id = value; return builder; };
      if (method === "child") return (value) => { target._children.push(value); return builder; };
      if (method === "children") return (values) => { target._children.push(...values); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "on_click") return (callback) => { target.onClick = callback; return builder; };
      if (method === "toJSON") return undefined;
      return (...args) => { target._props[method] = args; return builder; };
    },
  });
  return builder;
}

function allNodes(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const child of value) allNodes(child, out);
  } else {
    out.push(value);
    allNodes(value._children, out);
  }
  return out;
}

function allText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(allText).join(" ");
  if (!value || typeof value !== "object") return "";
  return [value._children, value._props?.child].map(allText).join(" ");
}

const cardsSource = await readFile(new URL("../mods/chat/cards.js", import.meta.url), "utf8");
const proseCalls = [];
const cardsModule = new Function(
  "div", "v_flex", "h_flex", "absTime", "alpha", "baseName", "count", "duration", "fileChip", "icon", "money",
  "plural", "relTime", "shortPath", "skillsOf", "spinner", "thumbnail", "typedText", "unwrapHc", "PROVIDER_NAMES",
  "providerIcon", "blocks", "copyButton", "diffView", "outputBox", "prose", "textDiff", "cardLive", "defaultOpen",
  "groupCards", "groupSummary", "SPACE", "QUOTE_HEADER", "parseQuotedMessage", "quoteChipLabel",
  "commandChips", "fileTarget", "latestActionLabel", "searchChips", "stepLabel",
  `${cardsSource.replace(/^import .+\n/gm, "").replace(/^export /gm, "")}\nreturn { row, delegation: typeof delegation === "undefined" ? null : delegation };`,
) (
  fakeElement, fakeElement, fakeElement, () => "", () => "#000000", (s) => s, String, String, fakeElement,
  (name) => { const el = fakeElement(); el.child(`icon:${name}`); return el; }, String, (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`,
  String, String, () => [], () => {}, fakeElement, String, (s) => s, { codex: "Codex" },
  (provider) => { const el = fakeElement(); el.child(`provider-icon:${provider}`); return el; },
  () => fakeElement(), () => fakeElement(), () => fakeElement(), () => fakeElement(),
  (id, text) => { proseCalls.push([id, text]); const el = fakeElement(); el.child(text); return el; }, () => fakeElement(),
  () => [], () => false, () => [], () => ({}), { slot: 20, slotGap: 4, card: 6, lineH: 22 },
  QUOTE_HEADER, parseQuotedMessage, quoteChipLabel,
  commandChips, fileTarget, latestActionLabel, searchChips, stepLabel,
);

function renderDelegation(row, context) {
  assert.equal(typeof cardsModule.delegation, "function", "cards.js must implement delegation rows");
  return cardsModule.row(row, context);
}

test("a running Delegation Run card shows provider/progress and stops only its run", () => {
  const stopped = [];
  const cx = { stop_propagation() {} };
  const run = {
    id: "run-a", provider: "codex", label: "codex #1", text: "Inspect the changed files",
    status: "running", progress: { text: "Searching", tool: "Read src/main.js" },
  };
  const element = renderDelegation({ id: run.id, kind: "delegation", run }, {
    t: { border: "#ddd", surface: "#fff", muted: "#777", foreground: "#111", dim: "#999", working: "#0a0", hover: "#eee" },
    expanded: new Set(), toggle() {}, stopDelegation(id, eventCx) { stopped.push([id, eventCx]); },
  });

  const text = allText(element);
  assert.match(text, /provider-icon:codex/);
  assert.match(text, /codex #1/);
  assert.match(text, /Inspect the changed files/);
  assert.match(text, /Searching/);
  assert.match(text, /Read src\/main\.js/);
  const stop = allNodes(element).find((node) => node._id === "delegation-stop-run-a");
  assert.ok(stop?.onClick, "running runs have a Stop control");
  stop.onClick({}, cx);
  assert.deepEqual(stopped, [["run-a", cx]], "Stop targets the clicked run id");
});

test("Delegation Run results and failures stay folded until their card is expanded", () => {
  const toggled = [];
  const cx = { stop_propagation() {} };
  const theme = { border: "#ddd", surface: "#fff", muted: "#777", foreground: "#111", dim: "#999", working: "#0a0", hover: "#eee", ansi1: "#f00" };
  const run = { id: "run-b", provider: "claude", label: "claude #2", text: "Review this", status: "failed", error: "Provider exited", result: "Partial notes" };
  const context = (expanded) => ({ t: theme, expanded, toggle: (id) => toggled.push(id), stopDelegation() {} });
  proseCalls.length = 0;
  const collapsed = renderDelegation({ id: run.id, kind: "delegation", run }, context(new Set()));
  assert.doesNotMatch(allText(collapsed), /Provider exited|Partial notes/);
  assert.equal(proseCalls.length, 0, "folded result and error text should not allocate prose elements");
  const toggle = allNodes(collapsed).find((node) => node._id === "delegation-result-toggle-run-b");
  assert.ok(toggle?.onClick, "completed details can be expanded");
  toggle.onClick({}, cx);
  assert.deepEqual(toggled, ["delegation:run-b"]);

  const expanded = renderDelegation({ id: run.id, kind: "delegation", run }, context(new Set(["delegation:run-b"])));
  assert.match(allText(expanded), /Provider exited/);
  assert.match(allText(expanded), /Partial notes/);
  assert.equal(proseCalls.length, 2, "expanded result and error render as prose");
  assert.equal(allNodes(expanded).some((node) => node._id === "delegation-stop-run-b"), false,
    "a failed run cannot be stopped");
});

test("a Delegated Session card closes the whole session once and hides Close after it", () => {
  const t = { border: "#ddd", surface: "#fff", muted: "#777", foreground: "#111", dim: "#999", working: "#0a0", hover: "#eee", ansi1: "#f00", ansi2: "#0a0" };
  const closed = [];
  const cx = { stop_propagation() {} };
  const run = { id: "run-c", sessionId: "s-1", provider: "codex", label: "codex #1", text: "Inspect", status: "completed", result: "Done" };
  const context = (target) => ({ t, expanded: new Set(), toggle() {}, stopDelegation() {}, closeDelegation: (id, eventCx) => closed.push([id, eventCx]) });
  const element = renderDelegation({ id: run.id, kind: "delegation", run }, context(run));
  const close = allNodes(element).find((node) => node._id === "delegation-close-run-c");
  assert.ok(close?.onClick, "an open Delegated Session card offers Close on every run");
  close.onClick({}, cx);
  assert.deepEqual(closed, [["s-1", cx]], "Close targets the Delegated Session, not one run");

  const closedCard = renderDelegation({ id: run.id, kind: "delegation", run: { ...run, sessionClosed: true } }, context(run));
  assert.equal(allNodes(closedCard).some((node) => node._id === "delegation-close-run-c"), false,
    "a closed session no longer offers Close");
});

test("a Closed session with a saved conversation offers Reopen instead of Peek", () => {
  const hasClick = (node) => Object.prototype.hasOwnProperty.call(node, "onClick");
  const t = { border: "#ddd", surface: "#fff", muted: "#777", foreground: "#111", dim: "#999", working: "#0a0", hover: "#eee", ansi1: "#f00", ansi2: "#0a0", accent: "#06c" };
  const peeks = [];
  const cx = { stop_propagation() {} };
  const run = { id: "run-d", sessionId: "s-1", provider: "codex", label: "codex #1", text: "Inspect", status: "completed", result: "Done", sessionClosed: true };
  const context = (session) => ({
    t, expanded: new Set(), toggle() {}, stopDelegation() {}, closeDelegation() {},
    delegationSession: () => session,
    peekDelegation: (id, eventCx) => peeks.push([id, eventCx]),
  });

  const element = renderDelegation({ id: run.id, kind: "delegation", run }, context({
    status: "closed", reopenable: true, terminal: null, promoted: false, resumable: false, sessionFile: "/native/closed.jsonl",
  }));
  const reopen = allNodes(element).find((node) => node._id === "delegation-reopen-run-d");
  assert.ok(hasClick(reopen), "a closed card whose conversation is on disk offers Reopen");
  reopen.onClick({}, cx);
  assert.deepEqual(peeks, [["s-1", cx]]);
  assert.equal(allNodes(element).some((node) => node._id === "delegation-peek-run-d"), false, "Reopen replaces Peek on a closed card");

  const head = allNodes(element).find((node) => node._id === "delegation-run-d");
  assert.ok(hasClick(head), "the card's header reopens it too");
  head.onClick({}, cx);
  assert.equal(peeks.length, 2);

  const inert = renderDelegation({ id: run.id, kind: "delegation", run }, context({
    status: "closed", reopenable: false, terminal: null, promoted: false, resumable: false, sessionFile: null,
  }));
  assert.equal(allNodes(inert).some((node) => node._id === "delegation-reopen-run-d"), false,
    "a closed card with no saved conversation has nothing to reopen");
  const inertHead = allNodes(inert).find((node) => node._id === "delegation-run-d");
  assert.equal(hasClick(inertHead), false, "and its header stays inert");
});

test("each Delegation Run card of one session gets its own Close element id", () => {
  const t = { border: "#ddd", surface: "#fff", muted: "#777", foreground: "#111", dim: "#999", working: "#0a0", hover: "#eee", ansi1: "#f00", ansi2: "#0a0" };
  const context = { t, expanded: new Set(), toggle() {}, stopDelegation() {}, closeDelegation() {} };
  const first = renderDelegation({ id: "run-1", kind: "delegation", run: { id: "run-1", sessionId: "s-1", provider: "codex", label: "codex #1", text: "one", status: "completed", result: "1" } }, context);
  const second = renderDelegation({ id: "run-2", kind: "delegation", run: { id: "run-2", sessionId: "s-1", provider: "codex", label: "codex #1", text: "two", status: "running" } }, context);
  const ids = (el) => allNodes(el).map((node) => node._id).filter((id) => typeof id === "string" && id.startsWith("delegation-close-"));

  assert.deepEqual(ids(first), ["delegation-close-run-1"], "Close ids are unique per Delegation Run, not shared by session");
  assert.deepEqual(ids(second), ["delegation-close-run-2"]);
});

test("one Delegated Session folds all its turns into a single card showing the newest run", () => {
  const rows = buildRows([
    { id: "u1", kind: "user", ts: 1, text: "first" },
    { id: "a1", kind: "assistant", ts: 3, text: "reply" },
    { id: "u2", kind: "user", ts: 9, text: "later" },
  ], state(), [
    { id: "r1", ts: 4, sessionId: "s-1", provider: "codex", label: "codex #1", text: "First task", status: "completed", result: "one", anchorItemId: "a1" },
    { id: "r2", ts: 10, sessionId: "s-1", provider: "codex", label: "codex #1", text: "Second task", status: "running", anchorItemId: null },
    { id: "r3", ts: 11, sessionId: "s-2", provider: "claude", label: "claude #1", text: "Other session", status: "completed", result: "other", anchorItemId: null },
  ]);

  assert.deepEqual(rows.map((row) => row.id), ["u1", "a1", "r1", "u2", "r3"],
    "the session card stays at the first run's anchor; a second session keeps its own card");
  const card = rows.find((row) => row.id === "r1");
  assert.equal(card.kind, "delegation");
  assert.equal(card.run.id, "r2", "the folded card carries the newest turn");
  assert.equal(card.run.status, "running");
  assert.equal(card.turns, 2, "and counts the session's turns");
  assert.equal(rows.find((row) => row.id === "r3").turns, 1);
});

test("the folded session card shows its turn count and remembers Show result per session", () => {
  const t = { border: "#ddd", surface: "#fff", muted: "#777", foreground: "#111", dim: "#999", working: "#0a0", hover: "#eee", ansi1: "#f00", ansi2: "#0a0", accent: "#07c", blocked: "#e80", raised: "#f4f4f4", input: "#ccc", solid: "#111", solid_foreground: "#fff" };
  const toggled = [];
  const run = {
    id: "run-2", sessionId: "s-1", provider: "codex", label: "codex #1",
    text: "Second task", status: "completed", result: "the newest answer",
  };
  const context = { t, expanded: new Set(), toggle: (key) => toggled.push(key), stopDelegation() {}, closeDelegation() {}, quoteDelegation() {} };
  const element = renderDelegation({ id: "run-1", kind: "delegation", run, turns: 2 }, context);
  assert.match(allText(element), /2 turns/);
  assert.equal(allNodes(element).some((node) => node._id === "delegation-turns-run-2"), true);

  const toggle = allNodes(element).find((node) => node._id === "delegation-result-toggle-run-2");
  assert.ok(toggle?.onClick, "the newest turn's result can be expanded");
  toggle.onClick({}, { stop_propagation() {} });
  assert.deepEqual(toggled, ["delegation:s-1"], "Show result is remembered by session, not by turn");

  const expanded = renderDelegation({ id: "run-1", kind: "delegation", run, turns: 2 },
    { ...context, expanded: new Set(["delegation:s-1"]) });
  assert.match(allText(expanded), /the newest answer/);
});

test("the folded session card carries an approval served by an older running turn", () => {
  const dialog = { id: "dlg-1", title: "Run this command?", message: "", choices: [{ id: "allow", kind: "allow", label: "Allow" }] };
  const rows = buildRows([{ id: "u1", kind: "user", ts: 1, text: "go" }], state("working"), [
    { id: "r1", ts: 2, sessionId: "s-1", provider: "codex", label: "codex #1", text: "Run it", status: "running", dialog },
    { id: "r2", ts: 3, sessionId: "s-1", provider: "codex", label: "codex #1", text: "Then this", status: "starting" },
  ]);

  const card = rows.find((row) => row.id === "r1");
  assert.equal(card.run.id, "r2", "the card still shows the newest turn");
  assert.deepEqual(card.dialog, dialog, "and the session's approval, whichever turn carries it");
  assert.equal(card.turns, 2);
});
