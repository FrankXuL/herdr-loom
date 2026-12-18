import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  GROUP_ICON, GROUP_TITLE, liveGroups, groupTabPanes, isGroupTab, groupTabTitle, groupTabStatus, noteGroups,
} from "../mods/wb-tabs/groups.js";

// What the chat runtime publishes on `quartz.chat.groups` (spec #34 2C), keyed by group id.
const group = (groupId, { pane = `pane-${groupId}`, tab = "tab-1", space = "space-1", status = "idle", title = null, titleLocked = false, updatedAt = 1, blockedCount = 0, members = [] } = {}) => ({
  groupId, title, titleLocked, tab, pane, space, cwd: "/work/repo", status, blockedCount, members, updatedAt,
});
const panesOf = (...entries) => entries.map((entry) => ({ pane: entry.pane, tab: entry.tab, mod: "chat" }));

test("a tab that is only a Group Chat wears the group glyph; a mixed split keeps its agents' icons", () => {
  const only = group("g-1");
  const mixed = group("g-2", { pane: "pane-g2" });

  assert.equal(isGroupTab("tab-1", [only], panesOf(only)), true, "one group pane alone in its tab");
  assert.equal(isGroupTab("tab-1", [mixed], [{ pane: "pane-g2", tab: "tab-1" }, { pane: "pane-term", tab: "tab-1" }]), false,
    "a group split beside an agent is a mixed tab: its agent keeps the icon");
  assert.equal(isGroupTab("tab-1", [], [{ pane: "pane-term", tab: "tab-1" }]), false, "a plain terminal tab is nobody's group");
  assert.equal(isGroupTab("tab-2", [only], panesOf(only)), false, "another tab's group never leaks in");
  assert.equal(GROUP_ICON, "mods/chat/icons/providers/group.svg");
});

test("a group tab shows the store's title, clamped to what a tab strip can carry", () => {
  assert.equal(groupTabTitle("Group Chat", group("g-1")), GROUP_TITLE, "an untouched group keeps the default");
  assert.equal(groupTabTitle("tb7", group("g-1")), GROUP_TITLE, "an automatic tab number says nothing, so it is replaced");
  assert.equal(groupTabTitle("Group Chat", group("g-1", { title: "Design the store" })), "Design the store",
    "the first stripped instruction names the tab");
  assert.equal(groupTabTitle("Group Chat", group("g-1", { title: "  " })), GROUP_TITLE, "a blank title is no title");
  // 32 characters is what the Chat already gives a tab name (mods/chat/main.js renameTab).
  const long = "Refactor the whole Group Chat snapshot store today";
  const shown = groupTabTitle("Group Chat", group("g-1", { title: long }));
  assert.equal(shown.length, 32);
  assert.ok(shown.endsWith("…"), "an over-long title is cut, never silently overflowing");
  assert.equal(groupTabTitle("Group Chat", group("g-1", { title: "x".repeat(32) })), "x".repeat(32), "32 fits as it is");
});

test("a manual rename is never overwritten by the auto title", () => {
  const auto = group("g-1", { title: "fix the recall menu" });
  assert.equal(groupTabTitle("Design", auto), "Design",
    "a tab the person renamed by hand keeps that name over the title derived from the first instruction");

  const locked = group("g-1", { title: "Design review", titleLocked: true });
  assert.equal(groupTabTitle("Group Chat", locked), "Design review", "a locked rename is the person's own name");
  assert.equal(groupTabTitle("An older name", locked), "Design review", "and it wins over a stale tab name");
  assert.equal(groupTabTitle("tb4", locked), "Design review", "an automatic tab number never competes");
});

test("a group tab's status is its most urgent member's", () => {
  const idle = group("g-idle", { status: "idle" });
  const working = group("g-work", { pane: "pane-work", status: "working" });
  const blocked = group("g-block", { pane: "pane-block", status: "blocked" });
  const done = group("g-done", { pane: "pane-done", status: "done" });

  assert.equal(groupTabStatus([idle]), "idle");
  assert.equal(groupTabStatus([]), "idle", "a tab with no live group is quiet");
  assert.equal(groupTabStatus([working, idle]), "working");
  assert.equal(groupTabStatus([idle, blocked]), "blocked", "a member waiting on the person beats work in progress");
  assert.equal(groupTabStatus([blocked, working]), "blocked");
  assert.equal(groupTabStatus([done, working]), "working", "still-running work outranks a finished reply");
  assert.equal(groupTabStatus([working, done]), "working");
  assert.equal(groupTabStatus([done], new Set(["g-done"])), "done", "a finished group shows its dot until seen");
  assert.equal(groupTabStatus([done], new Set()), "idle", "once the tab was looked at, done goes quiet");
});

test("a group finished while nobody looked is unseen until its tab gets focus", () => {
  const seen = new Map(), unseen = new Set();
  const working = group("g-1", { status: "working" });
  const done = { ...working, status: "done" };

  noteGroups({ entries: [working], activeTab: "tab-other", seen, unseen });
  assert.deepEqual([...unseen], [], "work in progress is no news");

  noteGroups({ entries: [done], activeTab: "tab-other", seen, unseen });
  assert.deepEqual([...unseen], ["g-1"], "finishing arms the tab's done dot");

  noteGroups({ entries: [done], activeTab: "tab-other", seen, unseen });
  assert.deepEqual([...unseen], ["g-1"], "a group that stays done stays armed, not re-armed");

  noteGroups({ entries: [done], activeTab: "tab-1", seen, unseen });
  assert.deepEqual([...unseen], [], "looking at the tab clears it");

  noteGroups({ entries: [done, done], activeTab: "tab-1", seen: new Map(), unseen });
  assert.deepEqual([...unseen], [], "a group first seen already done (a mod reload) is not news");
});

test("stale published groups are dropped before anyone draws them", () => {
  const live = group("g-live");
  const closed = group("g-closed", { pane: "pane-closed" });
  const moved = group("g-moved", { pane: "pane-moved", tab: "tab-old" });

  const entries = liveGroups(
    { "g-live": live, "g-closed": closed, "g-moved": moved },
    [{ pane: "pane-g-live", tab: "tab-1" }, { pane: "pane-moved", tab: "tab-9" }],
  );

  assert.deepEqual(entries.map((e) => e.groupId), ["g-live", "g-moved"], "a closed pane's entry is dead weight");
  assert.equal(entries[1].tab, "tab-9", "a moved pane is read from the live pane, not the stale payload");
  assert.deepEqual(liveGroups(null, []), [], "nothing published yet");
  assert.deepEqual(groupTabPanes(entries, "tab-9").map((e) => e.groupId), ["g-moved"]);
});

test("the tab strip reads the published catalog through the tested helpers", async () => {
  const source = await readFile(new URL("../mods/wb-tabs/main.js", import.meta.url), "utf8");

  assert.match(source, /from "\.\/groups\.js";/, "wb-tabs owns its group helpers beside blocked.js");
  assert.match(source, /shared\("quartz\.chat\.groups"\)/, "the tab strip reads the published catalog");
  assert.match(source, /isGroupTab\(/, "a pure group tab is recognised as one");
  assert.match(source, /groupTabTitle\(/, "and titled by the tested rule");
  assert.match(source, /groupTabStatus\(/, "with its status aggregated from its members");
});
