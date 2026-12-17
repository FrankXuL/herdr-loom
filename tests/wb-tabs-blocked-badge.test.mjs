import assert from "node:assert/strict";
import test from "node:test";

import { blockedCount } from "../mods/wb-tabs/blocked.js";

const agent = (address, status = "working") => ({ address, status, pane: "p1", tab: "t1" });
const terminal = (address, { parent = null, state = "live", status = "idle", labels = {} } = {}) => ({
  address, parent, state, status, labels,
});
// A Group Member host: `hc run --no-parent`, so it has no parent and never appears in agents().
const member = (address, status, { groupId = "g-1a2b3c4d", state = "live", role = "group-member" } = {}) => terminal(address, {
  parent: null, state, status,
  labels: {
    "herdr-chat.chat": `s-${address}`,
    "herdr-chat.role": role,
    ...(role === "group-member" ? { "herdr-chat.group": groupId } : {}),
    "herdr-chat.provider": "codex",
    "herdr-chat.session-label": "codex #1",
  },
});
const delegated = (address, parent, status, state = "live") => terminal(address, {
  parent, state, status,
  labels: {
    "herdr-chat.chat": `s-${address}`,
    "herdr-chat.role": "subagent",
    "herdr-chat.provider": "codex",
    "herdr-chat.session-label": "codex #1",
  },
});

test("the Dock badge counts every blocked agent", () => {
  assert.equal(blockedCount([agent("a1", "blocked"), agent("a2", "working"), agent("a3", "idle")], []), 1);
  assert.equal(blockedCount([agent("a1", "blocked"), agent("a2", "blocked")], []), 2);
  assert.equal(blockedCount([], []), 0);
  assert.equal(blockedCount(), 0, "a window with nothing running needs nobody");
});

test("a paneless delegated session under a blocked-too agent still counts its own approval", () => {
  const agents = [agent("t-parent", "blocked")];
  const terminals = [
    terminal("t-parent", { state: "live", status: "blocked" }),
    delegated("t-child", "t-parent", "blocked"),
  ];

  assert.equal(blockedCount(agents, terminals), 2,
    "the parent Chat's own block plus the Delegated Session it waits on");
});

test("a paneless delegated session that failed needs the person just like a blocked one", () => {
  const agents = [agent("t-parent", "working")];
  const terminals = [
    terminal("t-parent", { state: "live", status: "working" }),
    delegated("t-child", "t-parent", "error"),
  ];

  assert.equal(blockedCount(agents, terminals), 1);
});

test("a sub-agent that herdr adopted into a pane is counted once, by its agent entry", () => {
  const agents = [agent("t-parent", "working"), agent("t-child", "blocked")];
  const terminals = [
    terminal("t-parent", { state: "live", status: "working" }),
    delegated("t-child", "t-parent", "blocked"),
  ];

  assert.equal(blockedCount(agents, terminals), 1, "the sidebar already lists it: no second tally");
});

test("quiet sub-terminals and those outside an agent's tree are not counted", () => {
  const agents = [agent("t-parent", "working")];
  const terminals = [
    terminal("t-parent", { state: "live", status: "working" }),
    delegated("t-busy", "t-parent", "working"),
    delegated("t-idle", "t-parent", "idle"),
    delegated("t-done", "t-parent", "done"),
    delegated("t-dead", "t-parent", "blocked", "exited"),
    delegated("t-orphan", "t-unknown", "blocked"),
    terminal("t-shell", { state: "live", status: "blocked" }),
  ];

  assert.equal(blockedCount(agents, terminals), 0,
    "only a live sub-agent hanging under an agent is the person's business");
});

test("a deeper parent chain still reaches its agent", () => {
  const agents = [agent("t-agent", "working")];
  const terminals = [
    terminal("t-agent", { state: "live", status: "working" }),
    terminal("t-pane", { parent: "t-agent", state: "live", status: "idle" }),
    delegated("t-grandchild", "t-pane", "blocked"),
  ];

  assert.equal(blockedCount(agents, terminals), 1, "a grandchild of the agent is still under it");
});

test("a parent chain that loops back on itself ends the walk", () => {
  const agents = [agent("t-agent", "working")];
  const terminals = [
    terminal("t-agent", { state: "live", status: "working" }),
    terminal("t-loop-a", { parent: "t-loop-b", state: "live", status: "idle" }),
    terminal("t-loop-b", { parent: "t-loop-a", state: "live", status: "idle" }),
    delegated("t-child", "t-loop-a", "blocked"),
  ];

  assert.equal(blockedCount(agents, terminals), 0);
});

test("every blocked or errored member of a Group Chat needs the person", () => {
  const agents = [];

  assert.equal(blockedCount(agents, [
    member("t1", "blocked"),
    member("t2", "error"),
    member("t3", "working"),
    member("t4", "idle"),
    member("t5", "done"),
  ]), 2, "each waiting member counts once, whatever its provider");
  assert.equal(blockedCount(agents, [
    member("t1", "blocked", { groupId: "g-11111111" }),
    member("t2", "blocked", { groupId: "g-22222222" }),
  ]), 2, "two groups' members are two people waiting");
  assert.equal(blockedCount(agents, [member("t1", "blocked", { state: "exited" })]), 0,
    "a member host that already quit is nobody's business");
  assert.equal(blockedCount(agents, [member("t1", "blocked", { role: "host" })]), 0,
    "a promoted member is a Primary Chat of its own, not a member of the group it left");
});

test("a member is never counted twice, and a group pane never at all", () => {
  const agents = [agent("t-parent", "working")];
  const terminals = [
    terminal("t-parent", { state: "live", status: "working" }),
    // A member that somehow also hangs under an agent tree is still one person.
    { ...member("t-member", "blocked"), parent: "t-parent" },
  ];

  assert.equal(blockedCount(agents, terminals), 1);
  assert.equal(blockedCount([], [terminal("t-group", { state: "live", status: "idle", labels: { "herdr-chat.group": "g-1a2b3c4d" } })]), 0,
    "the Group Chat itself is a mod pane, and its status is the members' - counted member by member");
});

const openGroup = (groupId, blockedCount) => ({ groupId, blockedCount, status: blockedCount ? "blocked" : "idle" });

test("a Group Chat's own published count is the authoritative one", () => {
  const terminals = [member("t1", "blocked"), member("t2", "error"), member("t3", "working")];

  assert.equal(blockedCount([], terminals, [openGroup("g-1a2b3c4d", 2)]), 2,
    "two waiting members count once each, from the group's aggregate");
  assert.equal(blockedCount([], terminals, [openGroup("g-1a2b3c4d", 0)]), 0,
    "a group that says nothing waits is not recounted from its terminals");
});

test("a group and its members are never summed twice", () => {
  const terminals = [member("t1", "blocked"), member("t2", "blocked")];

  assert.equal(blockedCount([], terminals, [openGroup("g-1a2b3c4d", 2)]), 2,
    "the group's 2 is the total, not 2 members plus 2 more");
  assert.equal(blockedCount([agent("a1", "blocked")], terminals, [openGroup("g-1a2b3c4d", 2)]), 3,
    "an agent's own block still adds to the groups'");
});

test("a member of a group the catalog does not know still counts on its terminal", () => {
  const terminals = [member("t1", "blocked", { groupId: "g-99999999" })];

  assert.equal(blockedCount([], terminals, [openGroup("g-1a2b3c4d", 1)]), 2,
    "the published group plus the member whose group has not published yet");
  assert.equal(blockedCount([], terminals, []), 1, "with an empty catalog every member falls back to its terminal");
  assert.equal(blockedCount([], terminals), 1, "and with no catalog at all the old terminal scan still holds");
});
