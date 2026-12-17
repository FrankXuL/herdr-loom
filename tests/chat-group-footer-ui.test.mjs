import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { GROUP_TITLE, MEMBER_WORD, byRecentActivity } from "../mods/chat/group-rules.js";

// chrome.js is a GPUI module: load its pure roster models with stub bindings.
const chromeSource = await readFile(new URL("../mods/chat/chrome.js", import.meta.url), "utf8");
const body = chromeSource.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
const { footerMembers, memberSections, groupEmptyStateText } = new Function(
  "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money", "providerIcon", "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps",
  "GROUP_TITLE", "MEMBER_WORD", "byRecentActivity",
  `${body}\nreturn { footerMembers, memberSections, groupEmptyStateText };`,
)(
  () => ({}), () => ({}), () => ({}), () => ({}), { new: () => ({}) }, "chat", () => "", String,
  () => ({}), String, () => ({}), () => ({}), () => "", () => ({}), (x) => x, () => ({}), () => ({}),
  GROUP_TITLE, MEMBER_WORD, byRecentActivity,
);

const member = (over = {}) => ({
  id: "s-1", provider: "codex", ordinal: 1, label: "codex #1", status: "open", promoted: false,
  lastActiveAt: 10, state: "idle", warm: true, model: null, usage: null, ...over,
});

test("the Group Chat footer is an MRU bar of members and folds the rest into +N", () => {
  const members = [
    member({ id: "s-1", label: "codex #1", lastActiveAt: 30 }),
    member({ id: "s-2", label: "claude #1", provider: "claude", lastActiveAt: 20 }),
    member({ id: "s-3", label: "myflicker #1", provider: "myflicker", lastActiveAt: 10 }),
  ];
  const wide = footerMembers(members, { width: 900 });
  assert.deepEqual(wide.chips.map((chip) => chip.label), ["codex #1", "claude #1", "myflicker #1"]);
  assert.equal(wide.overflow, 0);

  const narrow = footerMembers(members, { width: 260 });
  assert.ok(narrow.chips.length >= 1 && narrow.chips.length < 3, "a narrow column keeps what fits");
  assert.equal(narrow.chips.length + narrow.overflow, 3);
  assert.deepEqual(narrow.chips.map((chip) => chip.id), members.slice(0, narrow.chips.length).map((m) => m.id));
});

test("a footer chip says which member and what it is doing, and never offers Auto", () => {
  const [chip] = footerMembers([member({ state: "working", model: "GPT-5", usage: { percent: 42 } })], { width: 600 }).chips;
  assert.equal(chip.id, "s-1");
  assert.equal(chip.state, "working");
  assert.equal(chip.model, "GPT-5");
  assert.equal(chip.usage.percent, 42);
  assert.equal(chip.auto, undefined);
});

test("the Members popover holds active members, new members, and history", () => {
  const sections = memberSections({
    providers: ["codex", "claude"],
    members: [
      member({ id: "s-1", state: "working" }),
      member({ id: "s-2", provider: "claude", label: "claude #1", state: "blocked" }),
      member({ id: "s-3", label: "codex #3", status: "closed", state: "closed", sessionFile: "/s/3.jsonl" }),
      member({ id: "s-4", label: "codex #4", promoted: true, state: "closed" }),
    ],
  });
  assert.deepEqual(sections.map((section) => section.kind), ["active", "new", "history"]);

  const [active, fresh, history] = sections;
  assert.deepEqual(active.rows.map((row) => row.label), ["codex #1", "claude #1"]);
  assert.deepEqual(active.rows[0].actions, ["peek", "tab", "stop", "close"], "a working member can be stopped");
  assert.deepEqual(active.rows[1].actions, ["peek", "tab", "stop", "close"], "a blocked member's turn can be stopped from its host");
  assert.deepEqual(fresh.rows.map((row) => row.label), ["Codex", "Claude"]);
  assert.deepEqual(fresh.rows[0].actions, [], "adding a member never spawns a host");
  assert.deepEqual(history.rows.map((row) => [row.label, row.actions]), [
    // A closed member has no host, so Open tab could never work for it: Reopen only.
    ["codex #3", ["reopen"]],
    ["codex #4", ["tab"]],
  ]);
});

test("the empty Group Chat says what it is and where it runs", () => {
  assert.equal(groupEmptyStateText({ cwd: "/work/tree", members: [] }), "Group Chat · /work/tree");
  assert.equal(groupEmptyStateText({ cwd: "/work/tree", members: [member(), member({ id: "s-2", ordinal: 2, label: "codex #2" })] }),
    "Group Chat · @codex #1, @codex #2 · /work/tree");
  assert.equal(groupEmptyStateText({ cwd: "", members: [] }), "Group Chat");
});


test("a closed member and a cold one are told apart with the shared words", () => {
  const sections = memberSections({
    providers: [],
    members: [
      member({ id: "s-1", status: "closed", state: "closed", sessionFile: "/s/1.jsonl" }),
      member({ id: "s-2", label: "codex #2", ordinal: 2, warm: false, state: "cold" }),
    ],
  });
  const active = sections.find((section) => section.kind === "active");
  const history = sections.find((section) => section.kind === "history");
  assert.deepEqual(active.rows.map((row) => row.state), ["cold"], "a cold member has no host but still belongs to the Group Chat");
  assert.deepEqual(history.rows.map((row) => row.state), ["closed"]);
  assert.equal(MEMBER_WORD.closed, "Closed");
  assert.equal(MEMBER_WORD.cold, "Cold");
});
