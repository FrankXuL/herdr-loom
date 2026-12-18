import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { GROUP_ICON, agentOrder, groupMembers, groupParents, providerIconPath } from "../mods/wb-agents/groups.js";

// A Group Member host: `hc run --no-parent`, labelled by the chat runtime (spec #34 2C).
const member = (address, { groupId = "g-1a2b3c4d", status = "idle", state = "live", role = "group-member", provider = "codex", label = "codex #1" } = {}) => ({
  address, state, status, parent: null,
  labels: {
    "herdr-chat.chat": `s-${address}`,
    "herdr-chat.role": role,
    ...(role === "group-member" ? { "herdr-chat.group": groupId } : {}),
    "herdr-chat.provider": provider,
    "herdr-chat.session-label": label,
  },
});
const group = (groupId, { pane = `pane-${groupId}`, tab = "tab-1", status = "idle", title = null, space = "space-1", updatedAt = 7 } = {}) => ({
  groupId, title, tab, pane, space, cwd: "/work/repo", status, blockedCount: 0, members: [], updatedAt,
});
const pane = (tab, name) => ({ pane: name, tab });
const space = (id, name, tabs) => ({ id, name, tabs: tabs.map((tab) => ({ id: tab })) });

test("every open Group Chat becomes a sidebar parent, titled and ranked like an agent", () => {
  const parents = groupParents(
    { "g-1": group("g-1", { status: "blocked", title: "Design the store", updatedAt: 9 }), "g-2": group("g-2", { pane: "pane-gone", tab: "tab-1" }) },
    [pane("tab-1", "pane-g-1"), pane("tab-9", "pane-moved")],
    [space("space-1", "herdr-loom", ["tab-1"]), space("space-2", "other", ["tab-9"])],
  );

  assert.equal(parents.length, 1, "a group whose pane closed is not in the sidebar");
  assert.deepEqual(parents[0], {
    address: "g-1", group: true, title: "Design the store", pane: "pane-g-1", tab: "tab-1",
    space: "space-1", space_name: "herdr-loom", status: "blocked", seq: 9, pinned: false, program: null,
  }, "a parent carries what a row and the Priority/grouped views read from an agent");
  assert.equal(GROUP_ICON, "mods/chat/icons/providers/group.svg", "every surface draws the one glyph in the always-installed chat mod");
});

test("a parent takes its place from the live pane, not the stale payload", () => {
  const [parent] = groupParents(
    { "g-1": group("g-1", { pane: "pane-g-1", tab: "tab-1" }) },
    [pane("tab-9", "pane-g-1")],
    [space("space-1", "herdr-loom", ["tab-1"]), space("space-2", "other", ["tab-9"])],
  );

  assert.deepEqual([parent.tab, parent.space, parent.space_name], ["tab-9", "space-2", "other"],
    "a group pane dragged to another space follows the space it is in now");
  assert.equal(group("g-1").title, null);
  assert.equal(groupParents({ "g-1": group("g-1", { pane: "pane-g-1" }) }, [pane("tab-1", "pane-g-1")], [])[0].title, "Group Chat",
    "an untitled group says what it is");
});

test("only live warm unpromoted members nest under their group", () => {
  const terminals = [
    member("t-1", { status: "blocked" }),
    member("t-2", { status: "working", label: "codex #2" }),
    member("t-3", { state: "exited" }),
    member("t-4", { role: "host" }),
    member("t-5", { groupId: "g-99999999" }),
    { address: "t-6", state: "live", status: "idle", parent: null, labels: {} },
  ];

  assert.deepEqual(groupMembers("g-1a2b3c4d", terminals).map((t) => t.address), ["t-1", "t-2"],
    "a quit member, a promoted one, another group's and a plain terminal all stay out");
  assert.deepEqual(groupMembers("g-1a2b3c4d", []), []);
});

test("the sidebar's order carries only native agents: a group is not one", () => {
  const list = [
    { address: "t-agent-1" },
    { address: "g-1a2b3c4d", group: true },
    { address: "t-agent-2" },
  ];

  assert.deepEqual(agentOrder(list), ["t-agent-1", "t-agent-2"],
    "setAgentOrder() is what the core numbers terminals with: a group id would be meaningless there");
});

test("a member row draws its provider's own icon", () => {
  const registry = [
    { id: "codex", icon: "codex" },
    { id: "claude", icon: "mods/chat/icons/providers/claude.svg" },
    { id: "custom-acp", icon: null },
  ];

  assert.equal(providerIconPath("codex", registry), "mods/chat/icons/providers/codex.svg");
  assert.equal(providerIconPath("claude", registry), "mods/chat/icons/providers/claude.svg", "a full path stays as it is");
  assert.equal(providerIconPath("custom-acp", registry), "mods/chat/icons/terminal.svg", "a provider with no glyph gets the terminal's");
  assert.equal(providerIconPath("gone", registry), "mods/chat/icons/providers/gone.svg", "an unknown provider still names itself");
});

test("the sidebar reads the published groups through the tested helpers", async () => {
  const source = await readFile(new URL("../mods/wb-agents/main.js", import.meta.url), "utf8");

  assert.match(source, /from "\.\/groups\.js";/, "wb-agents owns its group helpers");
  assert.match(source, /shared\("quartz\.chat\.groups"\)/, "it reads the published catalog");
  assert.match(source, /groupParents\(/, "every open Group Chat becomes a parent row");
  assert.match(source, /groupMembers\(/, "with its live warm members nested under it");
  assert.match(source, /setAgentOrder\(agentOrder\(list\)\)/, "and the core's order stays native agents only");
});
