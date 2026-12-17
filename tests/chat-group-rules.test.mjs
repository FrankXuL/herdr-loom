import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  GROUP_TITLE, GROUP_TITLE_MAX, MEMBER_WORD, STATUS_ORDER, byRecentActivity, groupDisplayTitle, groupTitleText,
  moreUrgent, statusRank,
} from "../mods/chat/group-rules.js";
import { groupFileName } from "../mods/chat/group-file.js";

test("a derived Group Chat title is one line, clamped to a tab's 32 characters", () => {
  assert.equal(GROUP_TITLE, "Group Chat");
  assert.equal(groupTitleText("  outline\n the   store  "), "outline the store", "whitespace collapses to one line");
  assert.equal(groupTitleText(""), "");
  assert.equal(groupTitleText(null), "");
  assert.equal(groupTitleText("x".repeat(GROUP_TITLE_MAX)), "x".repeat(GROUP_TITLE_MAX), "exactly at budget is untouched");

  const long = groupTitleText(`${"word ".repeat(20)}end`);
  assert.equal(long.length, GROUP_TITLE_MAX);
  assert.ok(long.endsWith("…"), "an overlong title is marked as cut");
  assert.equal(groupDisplayTitle("  "), GROUP_TITLE, "nothing named it, so it keeps the default");
});

test("every surface ranks a Group Chat's status the same way", () => {
  assert.deepEqual(STATUS_ORDER, { idle: 0, done: 1, working: 2, blocked: 3 });
  assert.equal(statusRank("blocked") > statusRank("working"), true);
  assert.equal(statusRank("working") > statusRank("done"), true);
  assert.equal(statusRank("done") > statusRank("idle"), true);
  assert.equal(statusRank("something new"), 0, "an unknown word is idle, never more urgent than one we know");
  assert.equal(moreUrgent("done", "working"), "working");
  assert.equal(moreUrgent("blocked", "blocked"), "blocked", "a tie keeps the left status");
  assert.equal(moreUrgent(null, "done"), "done");
});

test("the roster reads most recently active first, the roster's ordinals breaking a tie", () => {
  const member = (over) => ({ lastActiveAt: 0, ordinal: 1, ...over });
  const sorted = [
    member({ id: "s-old", lastActiveAt: 10 }),
    member({ id: "s-new", lastActiveAt: 30 }),
    member({ id: "s-mid", lastActiveAt: 20 }),
  ].sort(byRecentActivity);

  assert.deepEqual(sorted.map((entry) => entry.id), ["s-new", "s-mid", "s-old"]);
  assert.deepEqual([
    member({ id: "second", lastActiveAt: 5, ordinal: 2 }),
    member({ id: "first", lastActiveAt: 5, ordinal: 1 }),
  ].sort(byRecentActivity).map((entry) => entry.id), ["first", "second"]);
});

test("one word per member state, and a closed member is not a cold one", () => {
  assert.deepEqual(MEMBER_WORD, { working: "Working", blocked: "Needs you", idle: "Idle", cold: "Cold", closed: "Closed" });
  assert.notEqual(MEMBER_WORD.closed, MEMBER_WORD.cold,
    "the footer and the Members popover must not call two different states the same thing");
});

test("a snapshot file name is one rule, whether the Chat writes or session-restore reads it", () => {
  assert.equal(groupFileName("g-1a2b3c4d"), "g-1a2b3c4d.json");
  assert.equal(groupFileName("g/1 2"), "g_1_2.json", "a hostile id can never leave the groups directory");
  assert.equal(groupFileName(""), "group.json");
  assert.equal(groupFileName("x".repeat(120)), `${"x".repeat(80)}.json`);
});

test("the tab strip and the project rail pick the same most-urgent Group Chat", async () => {
  const { groupTabStatus } = await import("../mods/wb-tabs/groups.js");
  const { spaceDotStatus } = await import("../mods/wb-projects/groups.js");
  const pane = (paneId, tab) => ({ pane: paneId, tab });
  const panes = [pane("pane-blocked", "tab-1"), pane("pane-working", "tab-1"), pane("pane-done", "tab-1")];
  const space = { id: "space-1", status: "idle", tabs: [{ id: "tab-1" }] };
  const groups = {
    "g-blocked": { groupId: "g-blocked", pane: "pane-blocked", tab: "tab-1", status: "blocked" },
    "g-working": { groupId: "g-working", pane: "pane-working", tab: "tab-1", status: "working" },
    "g-done": { groupId: "g-done", pane: "pane-done", tab: "tab-1", status: "done" },
  };
  const entries = Object.values(groups);

  assert.equal(groupTabStatus(entries), "blocked");
  assert.equal(spaceDotStatus(space, groups, panes), "blocked");

  delete groups["g-blocked"];
  assert.equal(groupTabStatus(Object.values(groups)), "working");
  assert.equal(spaceDotStatus(space, groups, panes), "working");
});

test("every mod carries the same copy of the shared rules, byte for byte", async () => {
  const canonical = await readFile(new URL("../mods/chat/group-rules.js", import.meta.url), "utf8");
  for (const mod of ["wb-tabs", "wb-projects", "wb-agents", "new-chat"]) {
    const copy = await readFile(new URL(`../mods/${mod}/group-rules.js`, import.meta.url), "utf8");
    assert.equal(copy, canonical, `${mod}/group-rules.js drifted from mods/chat/group-rules.js`);
  }

  const canonicalFile = await readFile(new URL("../mods/chat/group-file.js", import.meta.url), "utf8");
  const restoreCopy = await readFile(new URL("../mods/wb-session-restore/group-file.js", import.meta.url), "utf8");
  assert.equal(restoreCopy, canonicalFile, "wb-session-restore/group-file.js drifted from mods/chat/group-file.js");
});
