import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  UNREAD_SHARED,
  attentionList,
  effectiveStatus,
  markUnread,
  nextAttention,
  otherSpaceAttention,
  settleUnread,
  unmark,
  unreadMarks,
} from "../mods/wb-agents/unread.js";

const agent = (address, overrides = {}) => ({ address, pane: `pane-${address}`, space: "s1", status: "idle", since: 100, ...overrides });
const term = (address, overrides = {}) => ({ address, state: "live", ...overrides });

test("a marked idle agent reads as done; only idle agents can be marked", () => {
  const marks = markUnread({}, "t1");
  assert.equal(effectiveStatus(agent("t1"), marks), "done");
  assert.equal(effectiveStatus(agent("t1", { status: "working" }), marks), "working");
  assert.equal(effectiveStatus(agent("t2"), marks), "idle");
  assert.deepEqual(unreadMarks(null), {});
  assert.deepEqual(unmark(marks, "t1"), {});
  assert.equal(unmark(marks, "t2"), marks, "unmarking an absent mark keeps the same object");
});

test("a mark clears when the agent works, disappears, or you come back after leaving", () => {
  const state = { focus: "pane-other" };
  let marks = markUnread({}, "t1");
  // Focus moves onto the marked agent from another pane: visited, so the mark clears.
  assert.deepEqual(settleUnread(state, { marks, agents: [agent("t1")], terminals: [term("t1")], focus: { pane: "pane-t1", agent: "t1" } }), {});

  // Marked while already focused: stays through the next settle, clears after leaving and returning.
  const focusedState = { focus: "pane-t1" };
  let focusedMarks = markUnread({}, "t1", { focused: true });
  assert.equal(settleUnread(focusedState, { marks: focusedMarks, agents: [agent("t1")], terminals: [term("t1")], focus: { pane: "pane-t1", agent: "t1" } }), focusedMarks);
  const left = settleUnread(focusedState, { marks: focusedMarks, agents: [agent("t1")], terminals: [term("t1")], focus: { pane: "pane-other" } });
  assert.equal(left.t1.left, true, "leaving marks the unread row as left");
  assert.deepEqual(settleUnread(focusedState, { marks: left, agents: [agent("t1")], terminals: [term("t1")], focus: { pane: "pane-t1", agent: "t1" } }), {});
  assert.equal(focusedState.focus, "pane-t1");

  assert.deepEqual(settleUnread({ focus: null }, { marks, agents: [agent("t1", { status: "working" })], terminals: [term("t1")], focus: null }), {}, "new work clears the mark");
  assert.deepEqual(settleUnread({ focus: null }, { marks, agents: [], terminals: [term("t1", { state: "lost" })], focus: null }), marks, "a lost terminal keeps its mark across restart");
  assert.deepEqual(settleUnread({ focus: null }, { marks, agents: [], terminals: [term("t1", { state: "exited" })], focus: null }), {}, "a lapsed terminal drops its mark");
});

test("attention order: blocked oldest first, then done newest first; stepping cycles with the reply cleared", () => {
  const agents = [
    agent("idle", { status: "idle", since: 900 }),
    agent("done-old", { status: "done", since: 100 }),
    agent("working", { status: "working", since: 500 }),
    agent("blocked-new", { status: "blocked", since: 300 }),
    agent("blocked-old", { status: "blocked", since: 200 }),
    agent("unread", { status: "idle", since: 400 }),
  ];
  const marks = { unread: {} };
  const list = attentionList(agents, marks);
  assert.deepEqual(list.map((a) => a.address), ["blocked-old", "blocked-new", "unread", "done-old"]);

  const cycle = {};
  assert.equal(nextAttention(list, "blocked-new", cycle)?.address, "unread");
  assert.equal(cycle.reply, "unread");
  const afterOpen = attentionList(agents.map((a) => (a.address === "unread" ? { ...a, status: "idle" } : a)), marks);
  assert.equal(nextAttention(afterOpen, "unread", cycle)?.address, "done-old");
  assert.equal(nextAttention([], null, cycle), null);
});

test("other-space attention counts blocked agents and unread/done replies outside the active space", () => {
  const agents = [
    agent("a", { space: "s1", status: "blocked" }),
    agent("b", { space: "s2", status: "blocked" }),
    agent("c", { space: "s2", status: "done" }),
    agent("d", { space: "s2", status: "idle" }),
    agent("e", { space: "s2", status: "working" }),
  ];
  assert.deepEqual(otherSpaceAttention(agents, { d: { left: true } }, "s1"), { need: 1, done: 2 });
});

test("the agents sidebar wires unread commands, timers and key bindings", async () => {
  const source = await readFile(new URL("../mods/wb-agents/main.js", import.meta.url), "utf8");
  assert.match(source, /cx\.timer\.every\(500, \(cx\) => this\.settleUnread\(cx\)\)/);
  assert.match(source, /cx\.timer\.every\(4000, \(cx\) => this\.pollTasks\(cx\)\)/);
  assert.match(source, /if \(command === "next-attention"\)/);
  assert.match(source, /if \(command === "toggle"\)/);
  assert.match(source, /UNREAD_SHARED/);

  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url), "utf8"));
  const loom = keys["layout:herdr-loom"];
  assert.equal(loom["cmd-alt-p"], "wb-agents.next-attention");
  assert.equal(loom["cmd-shift-m"], "wb-agents.toggle");
  for (let n = 1; n <= 9; n += 1) assert.equal(loom[`cmd-alt-${n}`], `agent.select:${n}`);
});
