import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { spaceGroupStatus, spaceDotStatus } from "../mods/wb-projects/groups.js";

const space = (id, status = "idle", tabs = ["tab-1"]) => ({ id, name: id, status, tabs: tabs.map((tab) => ({ id: tab })) });
const pane = (tab, name) => ({ pane: name, tab });
const group = (groupId, { pane: name = `pane-${groupId}`, tab = "tab-1", status = "idle", space: spaceId = "space-1" } = {}) => ({
  groupId, title: null, tab, pane: name, space: spaceId, cwd: "/work/repo", status, blockedCount: 0, members: [], updatedAt: 1,
});

test("a Group Chat's status reaches the project's space dot", () => {
  const panes = [pane("tab-1", "pane-g-1")];

  assert.equal(spaceGroupStatus(space("space-1"), { "g-1": group("g-1", { status: "working" }) }, panes), "working");
  assert.equal(spaceGroupStatus(space("space-1"), { "g-1": group("g-1", { status: "blocked" }) }, panes), "blocked",
    "a member waiting on the person reaches the rail");
  assert.equal(spaceGroupStatus(space("space-1"), { "g-1": group("g-1", { status: "done" }) }, panes), "done");
  assert.equal(spaceGroupStatus(space("space-1"), {}, panes), null, "no Group Chat, nothing to overlay");
});

test("only the space that holds the group's pane lights up", () => {
  const panes = [pane("tab-1", "pane-g-1"), pane("tab-9", "pane-other")];

  assert.equal(spaceGroupStatus(space("space-1"), { "g-1": group("g-1", { status: "blocked" }) }, panes), "blocked");
  assert.equal(spaceGroupStatus(space("space-2", "idle", ["tab-9"]), { "g-1": group("g-1", { status: "blocked" }) }, panes), null,
    "another project's busy group is not this project's news");
});

test("a stale group neither lights a dot nor keeps one alive", () => {
  assert.equal(spaceGroupStatus(space("space-1"), { "g-1": group("g-1", { status: "blocked" }) }, []), null,
    "the group's pane closed: the published entry is dead weight");
  assert.equal(spaceGroupStatus(space("space-1"), { "g-1": group("g-1", { status: "blocked", pane: "pane-moved", tab: "tab-1" }) },
    [pane("tab-9", "pane-moved")]), null, "a moved pane is read where it actually is");
});

test("the dot is the more urgent of the space's own status and its groups'", () => {
  const panes = [pane("tab-1", "pane-g-1")];

  assert.equal(spaceDotStatus(space("space-1", "idle"), { "g-1": group("g-1", { status: "working" }) }, panes), "working",
    "a group at work is work in this project");
  assert.equal(spaceDotStatus(space("space-1", "blocked"), { "g-1": group("g-1", { status: "done" }) }, panes), "blocked",
    "a finished group never hides work still needing the person");
  assert.equal(spaceDotStatus(space("space-1", "working"), { "g-1": group("g-1", { status: "blocked" }) }, panes), "blocked",
    "and a member waiting outranks the space's agents");
  assert.equal(spaceDotStatus(space("space-1", "done"), {}, panes), "done", "with no Group Chat the dot is the space's own");
  assert.equal(spaceDotStatus(space("space-1", "idle"), {}, panes), "idle");
  assert.equal(spaceDotStatus(null, {}, panes), null);
});

test("the project rail draws the dot from the tested merge", async () => {
  const source = await readFile(new URL("../mods/wb-projects/main.js", import.meta.url), "utf8");

  assert.match(source, /from "\.\/groups\.js";/, "the rail owns its overlay beside common.js");
  assert.match(source, /shared\("quartz\.chat\.groups"\)/, "it reads the published catalog");
  assert.match(source, /spaceDotStatus\(/, "and merges it into the dot");
});
