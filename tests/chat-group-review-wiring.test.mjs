import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { groupMemberOwner, registerGroupMember, unregisterGroupMember } from "../mods/chat/group-controller.js";
import { buildRows } from "../mods/chat/rows.js";

// The view's Group Chat wiring, run for real: each method's brace-balanced body
// is lifted out of main.js and called with fake Herdr bindings, so the branches
// (not a source regex) are what the assertions see.

const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

function bodyOf(signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `could not find ${signature}`);
  const open = source.indexOf(") {", start) + 2;
  assert.ok(open > 1, `${signature} must open a body`);
  let depth = 0, quote = null, escaped = false, lineComment = false, blockComment = false;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
    if (lineComment) { if (ch === "\n") lineComment = false; continue; }
    if (blockComment) { if (ch === "*" && next === "/") { blockComment = false; i++; } continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") { lineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { blockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = i; break; }
  }
  assert.ok(end > open, `could not find the end of ${signature}`);
  return source.slice(open + 1, end);
}

// Lift one method out with its module bindings as parameters, so the real body
// runs against stubs instead of the GPUI module it lives in.
const extract = (signature, params = "", bindings = {}) => new Function(
  ...Object.keys(bindings),
  `return function(${params}) {${bodyOf(signature)}};`,
)(...Object.values(bindings));

function fakeElement() {
  const node = { _children: [], _props: {} };
  const builder = new Proxy(node, {
    get(target, property) {
      if (property in target) return target[property];
      if (property === "id") return (value) => { target._id = value; return builder; };
      if (property === "child") return (value) => { target._children.push(value); return builder; };
      if (property === "children") return (values) => { target._children.push(...values); return builder; };
      if (property === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (property === "on_click") return (callback) => { target.onClick = callback; return builder; };
      if (property === "toJSON") return undefined;
      return (...args) => { target._props[property] = args; return builder; };
    },
  });
  return builder;
}

function allText(value, out = "") {
  if (typeof value === "string") return `${out}${value}`;
  if (!value || typeof value !== "object") return out;
  return (value._children ?? []).reduce((acc, child) => allText(child, acc), out);
}

const theme = {
  border: "#ddd", surface: "#fff", muted: "#777", foreground: "#111", dim: "#999", blocked: "#e80",
  hover: "#eee", ansi1: "#f00", raised: "#f4f4f4", input: "#ccc", background: "#fff", accent: "#07c",
};

function fakeCx() {
  const cx = {
    notifies: 0, copied: [], timers: 0, spawned: [],
    notify() { cx.notifies++; },
    write_to_clipboard(text) { cx.copied.push(text); },
    timer: { after(_ms, fn) { cx.timers++; cx.lastTimer = fn; } },
    spawn(fn) { cx.spawned.push(fn); return fn(cx); },
  };
  return cx;
}

// ---- A1: the branch control copies the branch the group derived ----------------

test("the group's branch control copies the branch its folder is on", () => {
  const groupControl = extract("  groupControl(name, cx) {", "name, cx", { PROVIDER_NAMES: {} });
  const cx = fakeCx();
  const flashed = [];
  const view = {
    branchInfo: () => ({ name: "feat/spec34-review-fix2", detached: false }),
    flash: (text) => flashed.push(text),
    debug: { mark() {} },
    group: null,
  };
  groupControl.call(view, "branch", cx);

  assert.deepEqual(cx.copied, ["feat/spec34-review-fix2"], "the chip copies the branch, like a Chat's does");
  assert.deepEqual(flashed, ["Copied feat/spec34-review-fix2"]);
  assert.deepEqual(view.lastCopy, { id: "branch", len: 23, text: "feat/spec34-review-fix2" });

  const bare = { ...view, branchInfo: () => null, lastCopy: null };
  groupControl.call(bare, "branch", fakeCx());
  assert.equal(bare.lastCopy, null, "no branch, nothing copied");
});

test("the in-page rename control is removed (renaming lives on the tab)", () => {
  const groupControl = extract("  groupControl(name, cx) {", "name, cx", { PROVIDER_NAMES: {} });
  const opened = [];
  const view = { openGroupRename: () => opened.push("open"), log: () => {}, debug: { mark() {} } };
  groupControl.call(view, "rename", fakeCx());
  assert.deepEqual(opened, [], "groupControl no longer opens an in-page rename field");
});

// ---- C3: Peek routes a promoted member to its tab, a closed one to Reopen ------

function peekView({ member }) {
  const calls = { tabs: [], reopened: [], overlays: [], flashed: [] };
  const view = {
    group: {
      member: () => member,
      reopenMember: (id) => calls.reopened.push(id),
      warmMember: async () => assert.fail("a promoted or closed member must never be warmed"),
    },
    openMemberTab: async (m) => calls.tabs.push(m.id),
    flash: (text) => calls.flashed.push(text),
    debug: { mark() {} },
  };
  return { view, calls };
}

const peekMember = () => extract("  peekMember(id, cx) {", "id, cx", {
  openOverlay: () => assert.fail("a promoted or closed member opens no Peek dialog"),
  MOD: "chat",
  message: (error) => error?.message ?? String(error),
});

test("Peek on a promoted member focuses its own tab instead of warming nothing", async () => {
  const { view, calls } = peekView({ member: { id: "s-1", label: "codex #1", promoted: true, status: "open" } });
  await peekMember().call(view, "s-1", fakeCx());
  assert.deepEqual(calls.tabs, ["s-1"], "the member's Chat tab is the only place its conversation lives");
  assert.deepEqual(calls.flashed, []);
});

test("Peek on a closed member never silently reopens it", async () => {
  const { view, calls } = peekView({ member: { id: "s-2", label: "claude #1", promoted: false, status: "closed" } });
  await peekMember().call(view, "s-2", fakeCx());
  assert.deepEqual(calls.reopened, [], "Peek is not a door back into a closed member");
  assert.deepEqual(calls.flashed, ["@claude #1 is closed · use Reopen to bring it back"]);
  assert.deepEqual(calls.tabs, []);
});

// ---- A5: the read-only banner names the file and the reason -------------------

test("the group's read-only banner shows the file it cannot write and why", () => {
  const groupBanner = extract("  groupBanner(t) {", "t", {
    h_flex: fakeElement, v_flex: fakeElement, alpha: () => "rgba", icon: fakeElement, div: fakeElement,
  });
  const banner = groupBanner.call({
    groupPersist: { error: () => ({ path: "/state/groups/g-1.json", reason: "version" }) },
  }, theme);

  const shown = allText(banner);
  assert.match(shown, /a newer Herdr Loom/, "the reason is still explained in words");
  assert.match(shown, /version/, "the raw reason is in the detail line");
  assert.match(shown, /\/state\/groups\/g-1\.json/, "the person can find the file");
  assert.equal(banner._props.tooltip?.length ?? 0, 0, "the detail line carries its own tooltip");
});

// ---- A6: `@member /cmd` completes the member's own builtins -------------------

function updateView({ pill, menu = null }) {
  const commands = [
    { name: "compact", description: "Compact the conversation", source: "builtin" },
    { name: "model", description: "Choose a model", source: "builtin" },
    { name: "skill:review", description: "Review it", source: "skill" },
  ];
  const composer = {
    menu,
    delegationPill: () => pill,
    wanted: () => ({ kind: "slash", query: "co", start: 0, skillsOnly: true }),
    value: "",
  };
  return {
    composer,
    groupMode: true,
    commandList: () => commands,
    debug: { mark() {} },
    filesToken: 0,
  };
}

const updateMenu = () => extract("  updateMenu(cx, forced = null) {", "cx, forced", {
  // The real slash ranking lives in menus.js (a GPUI module): prefix order is enough here.
  slashItems: (list, query) => list.filter((command) => command.name.startsWith(query)),
});

test("a slash after a member pill completes the member's builtins, not skills only", () => {
  const view = updateView({ pill: { range: { start: 0, end: 10 }, token: { id: "delegation:session:s-1" } } });
  updateMenu().call(view, fakeCx(), null);
  assert.deepEqual(view.composer.menu.items.map((item) => item.name), ["compact"],
    "`@codex #1 /co` offers the host's /compact");
  assert.equal(view.composer.menu.skillsOnly, false);

  const typed = updateView({ pill: null });
  typed.groupMode = false;
  typed.composer.wanted = () => ({ kind: "slash", query: "", start: 4, skillsOnly: true });
  updateMenu().call(typed, fakeCx(), null);
  assert.deepEqual(typed.composer.menu.items.map((item) => item.name), ["skill:review"],
    "a mid-message / in a Chat with no pill stays skills-only");
  assert.equal(typed.composer.menu.skillsOnly, true);
});

// ---- A3: a manual tab rename persists, and a second one is not blocked --------

test("every manual tab rename is persisted, including one that changes a locked title again", async () => {
  const world = { tab: "First instruction", title: "First instruction", titleLocked: false };
  const renamed = [];
  const published = [];
  const syncGroupTitle = extract("  syncGroupTitle() {", "", {
    spaces: () => [{ id: "space-1", tabs: [{ id: "tab-1", name: world.tab }] }],
    GROUP_TITLE: "Group Chat",
  });
  const view = {
    groupMode: true,
    place: { space: "space-1", tab: "tab-1" },
    group: { state: () => ({ title: world.title, titleLocked: world.titleLocked }) },
    groupPersist: {
      rename: async (name) => {
        renamed.push(name);
        world.title = name;
        world.titleLocked = true;
        return { title: name, titleLocked: true };
      },
    },
    publishGroups: () => published.push(true),
  };

  assert.equal(syncGroupTitle.call(view), false, "the first tick only remembers the tab's name");

  world.tab = "Design review";
  assert.equal(syncGroupTitle.call(view), true, "the first hand rename persists");
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(renamed, ["Design review"]);

  world.tab = "Second design";
  assert.equal(syncGroupTitle.call(view), true,
    "the first rename's lock is not a gate: renaming again is the same act");
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(renamed, ["Design review", "Second design"]);
  assert.equal(published.length, 2, "each rename republishes the catalog");
});

// ---- a Group Member's Peek routes its promote back to the Group Chat -----------

test("the Group Member registry maps a Peek's terminal back to its owner", () => {
  const promote = () => {};
  try {
    assert.equal(registerGroupMember("s-1", { terminal: "t-member", promote }), true);
    assert.deepEqual(groupMemberOwner("t-member"), { memberId: "s-1", promote });
    assert.equal(groupMemberOwner("t-other"), null);
    assert.equal(groupMemberOwner(null), null);
  } finally {
    unregisterGroupMember("s-1");
  }
  assert.equal(groupMemberOwner("t-member"), null, "unregistering leaves no stale owner");
  assert.equal(registerGroupMember("s-2", { terminal: "t-2" }), false, "a member is only registered with a promote");
});

test("Open as tab in a Group Member's Peek promotes through the owning Group Chat", () => {
  let promoteArgs = null;
  registerGroupMember("s-1", { terminal: "t-member", promote: (...args) => { promoteArgs = args; } });
  try {
    const openAsTab = extract("  openAsTab(cx) {", "cx", { groupMemberOwner });
    let closed = 0;
    const view = { groupMode: false, peekMode: true, sub: "t-member", closePeek: () => { closed++; } };
    const cx = fakeCx();

    openAsTab.call(view, cx);

    assert.equal(promoteArgs?.[0], "s-1", "the member is promoted by the Group Chat that owns it");
    assert.equal(promoteArgs?.[1], cx, "with the click's own context");
    assert.equal(closed, 0, "the Peek stays until the owner's promote settles");
    promoteArgs[2]();
    assert.equal(closed, 1, "then the Peek closes over the tab that replaced it");
  } finally {
    unregisterGroupMember("s-1");
  }
});

// ---- A2: a recall whose member is gone returns the words and opens @ ----------

const recallPrompt = () => extract("  recallPrompt(dir, cx) {", "dir, cx");

function recallView({ entry }) {
  const calls = { set: [], menus: 0, flashed: [] };
  const view = {
    groupMode: true,
    composer: {
      history: { entry },
      recall() { return true; },
      set(value) { calls.set.push(value); this.value = value; },
      ta: { set_selected_range(range) { calls.selected = range; } },
    },
    promptHistory: () => [entry],
    updateMenu: () => { calls.menus++; },
    flash: (text) => calls.flashed.push(text),
    debug: { mark() {} },
  };
  return { view, calls };
}

test("a recall with no usable member restores the words alone and opens the @ menu", () => {
  const { view, calls } = recallView({ entry: { text: "outline the store", memberId: "s-2", label: "claude #1", target: null } });
  recallPrompt().call(view, -1, fakeCx());

  assert.deepEqual(calls.set, ["@outline the store"], "the @ the person would type leads the draft");
  assert.equal(view.composer.cursor, 1, "the caret sits right after it, ready for the member");
  assert.deepEqual(calls.selected, { start: 1, end: 1 });
  assert.equal(calls.menus, 1, "the member menu opens on the recall");
  assert.deepEqual(calls.flashed, ["@claude #1 can't take this prompt · @ a member to resend"]);
});

test("a recall that restored a live member's pill stays silent", () => {
  const { view, calls } = recallView({ entry: { text: "outline the store", memberId: "s-1", label: "codex #1", target: { kind: "session" } } });
  recallPrompt().call(view, -1, fakeCx());
  assert.deepEqual(calls.set, [], "the pill is already in place");
  assert.equal(calls.menus, 0);
  assert.deepEqual(calls.flashed, []);
});

// ---- C2: a closed Delegated Session never reopens from its card header --------

test("a closed session's card header says to use Reopen instead of reopening silently", () => {
  const peekDelegation = extract("  peekDelegation(sessionId, cx) {", "sessionId, cx");
  const flashed = [];
  let peeked = 0;
  const view = {
    delegation: {
      sessionState: () => ({ status: "closed", reopenable: true, promoted: false }),
      peek() { peeked++; return { chat: "s-1", terminal: "t-1" }; },
    },
    guardRewindPending: () => true,
    flash: (text) => flashed.push(text),
    debug: { mark() {} },
  };
  peekDelegation.call(view, "s-1", fakeCx());
  assert.equal(peeked, 0, "clicking a closed card's header must not peek (or reopen) it");
  assert.deepEqual(flashed, ["This Delegated Session is closed · use Reopen to bring it back"]);
});

// ---- B2: a promote the controller refuses says why, and opens nothing --------

test("promoting a closed member explains itself instead of opening an empty tab", () => {
  const promoteMember = extract("  promoteMember(id, cx, done = null) {", "id, cx, done");
  const flashed = [];
  const opened = [];
  const view = {
    group: { member: () => ({ id: "s-2", label: "claude #1", status: "closed" }), promoteMember: () => null },
    openMemberTab: async (member) => opened.push(member.id),
    flash: (text) => flashed.push(text),
    debug: { mark() {} },
  };
  promoteMember.call(view, "s-2", fakeCx());
  assert.deepEqual(opened, [], "no tab is opened for a member that stayed closed");
  assert.deepEqual(flashed, ["@claude #1 is closed · Reopen it before opening a tab"]);
});

// ---- Promote and the debug dump ----------------------------------------------

test("Promote opens the member's tab exactly once, from the view", async () => {
  const promoteMember = extract("  promoteMember(id, cx, done = null) {", "id, cx, done", { unregisterGroupMember });
  const opened = [];
  const released = [];
  const view = {
    group: {
      member: (id) => ({ id, label: "codex #1" }),
      promoteMember: (id) => ({ id, label: "codex #1", warm: true }),
    },
    memberContext: { release: (id) => released.push(id) },
    flash() {},
    debug: { mark() {} },
    async openMemberTab(target) { opened.push(target.id); return null; },
  };
  const tasks = [];
  const cx = { spawn: (fn) => tasks.push(fn({ notify() {} })), notify() {} };

  promoteMember.call(view, "s-1", cx);
  await Promise.all(tasks);

  assert.deepEqual(opened, ["s-1"], "one tab, one open: the controller hands the member over, it does not open");
  assert.deepEqual(released, ["s-1"], "its context bar belongs to the new tab");
});

test("the group dump names each Member Turn's member with the field runs() publishes", () => {
  const dump = extract("  groupDump() {", "", { props: () => ({}), space: (rows) => rows });
  const view = {
    chat: "g-1", cwd: "/work", renders: 1,
    group: {
      roster: () => [],
      runs: () => [{ id: "t-1", sessionId: "s-1", provider: "codex", label: "codex #1", status: "completed", result: "ok", error: null }],
    },
    isEmpty: () => false,
    composer: { menu: null, value: "", tokens: () => [], message: () => "", chips: [], context: () => ({}) },
    chatRows: () => [],
    timeline: { sticky: true, top: 0, viewH: 0 },
  };

  assert.deepEqual(dump.call(view).turns,
    [{ id: "t-1", memberId: "s-1", provider: "codex", label: "codex #1", status: "completed", result: "ok", error: null }],
    "a dump that says undefined hides which member answered");
});

// ---- Edit and resend names a Group Member, never a Delegated Session -----------

test("Edit and resend on a Group Member flash says Group Member, not Delegated Session", () => {
  const editResendRun = extract("  editResendRun(run, cx) {", "run, cx", {
    envelopeText: (text) => String(text ?? ""), QUOTE_HEADER: "\u0000QUOTE\u0000", parseQuotedMessage: () => null,
  });
  const flashed = [];
  const makeView = (groupMode) => ({
    groupMode,
    group: { sessionState: () => ({ status: "closed", promoted: false, resumable: false, terminal: null }) },
    delegation: { sessionState: () => ({ status: "closed", promoted: false, resumable: false, terminal: null }) },
    composer: { set() {}, cursor: 0, ta: { set_selected_range() {} }, focus() {} },
    updateMenu() {},
    flash: (text) => flashed.push(text),
    debug: { mark() {} },
  });
  const run = { text: "review the diff", sessionId: "s-1", provider: null, label: null };

  editResendRun.call(makeView(true), run, fakeCx());
  assert.deepEqual(flashed, ["That Group Member can't take this prompt · @ the member to resend"]);

  flashed.length = 0;
  editResendRun.call(makeView(false), run, fakeCx());
  assert.deepEqual(flashed, ["That Delegated Session can't take this prompt · @ the member to resend"]);
});

// ---- a Group Chat reads the same timeline for its jump pill and its rows --------

function jumpFunctions() {
  const jumpKind = new Function(`return function jumpKind(run) {${bodyOf("function jumpKind(run) {")}};`)();
  const jumpNotice = new Function("jumpKind", "JUMP_ORDER", `return function jumpNotice(runs, state, { sticky, visible }) {${bodyOf("function jumpNotice(runs, state, { sticky, visible }) {")}};`)
    (jumpKind, { blocked: 0, error: 1, done: 2 });
  return { jumpNotice };
}

test("a Group Chat's finished Member Turn raises the off-screen jump pill", () => {
  const { jumpNotice } = jumpFunctions();
  const updateJump = extract("  updateJump() {", "", { jumpNotice });
  const view = {
    timelineRuns: () => [{ id: "t-1", label: "codex #1", status: "completed", result: "ok" }],
    delegation: { runs: [] },
    jumpState: { seen: new Map(), arrived: new Set() },
    timeline: { sticky: false },
    rowVisible: () => false,
  };

  const jump = updateJump.call(view);
  assert.equal(jump?.kind, "done", "the Group Chat's own runs feed the pill, not the absent Delegation controller");
  assert.equal(jump.rowId, "reply-t-1", "it points at the reply row the timeline draws");
});

test("a Group Chat's rows and jump pill come from the same timelineRuns()", () => {
  const chatRows = extract("  chatRows() {", "", { buildRows, space: (rows) => rows });
  const view = {
    groupMode: true,
    // A real Group Chat has no Primary host: its own host items are empty.
    timelineItems: () => [],
    store: { state: { phase: "idle", dialog: null } },
    timelineRuns: () => [{ id: "t-1", label: "codex #1", provider: "codex", status: "completed", result: "ok", ts: 10 }],
    group: { runs: () => assert.fail("chatRows must reuse timelineRuns(), not group.runs()") },
  };

  const rows = chatRows.call(view);
  assert.deepEqual(rows.map((row) => row.id), ["t-1", "reply-t-1"],
    "the Member Turn's prompt and reply are the rows the jump pill targets");
});
