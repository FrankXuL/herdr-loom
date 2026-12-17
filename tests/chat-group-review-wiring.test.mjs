import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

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

test("the group's rename control opens the rename field", () => {
  const groupControl = extract("  groupControl(name, cx) {", "name, cx", { PROVIDER_NAMES: {} });
  const opened = [];
  const view = { openGroupRename: () => opened.push("open"), closeGroupRename: () => opened.push("close"), debug: { mark() {} } };
  groupControl.call(view, "rename", fakeCx());
  groupControl.call(view, "rename:cancel", fakeCx());
  assert.deepEqual(opened, ["open", "close"], "the popover row and the header title reach the same field");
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

test("Peek on a closed member reopens it cold and says so", async () => {
  const { view, calls } = peekView({ member: { id: "s-2", label: "claude #1", promoted: false, status: "closed" } });
  await peekMember().call(view, "s-2", fakeCx());
  assert.deepEqual(calls.reopened, ["s-2"], "a closed member has no host to attach to: Reopen, never throw");
  assert.deepEqual(calls.flashed, ["@claude #1 is closed · reopened cold"]);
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

// ---- A3: the rename commits through the controller and republishes ------------

test("committing a rename asks the controller and republishes the group", async () => {
  const commit = extract("  commitGroupRename(cx) {", "cx");
  const renamed = [];
  const flashed = [];
  const published = [];
  const view = {
    groupRename: { open: true, input: { value: () => "  Design review  " } },
    group: { rename: async (title) => { renamed.push(title); return { title, titleLocked: true }; } },
    publishGroups: () => published.push(true),
    flash: (text) => flashed.push(text),
    composer: { focus() {} },
    debug: { mark() {} },
  };
  await commit.call(view, fakeCx());

  assert.deepEqual(renamed, ["Design review"], "the name is trimmed before it is stored");
  assert.deepEqual(published, [true], "the catalog publishes the locked title at once");
  assert.deepEqual(flashed, ["Renamed to Design review"]);
  assert.equal(view.groupRename.open, false);
});

test("a blank rename closes the field without touching the auto title", async () => {
  const commit = extract("  commitGroupRename(cx) {", "cx");
  const renamed = [];
  const view = {
    groupRename: { open: true, input: { value: () => "   " } },
    group: { rename: async (title) => { renamed.push(title); } },
    closeGroupRename: () => {},
    composer: { focus() {} },
    debug: { mark() {} },
  };
  await commit.call(view, fakeCx());
  assert.deepEqual(renamed, [], "an empty name is not a rename");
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
    flash: (text) => flashed.push(text),
    debug: { mark() {} },
  };
  peekDelegation.call(view, "s-1", fakeCx());
  assert.equal(peeked, 0, "clicking a closed card's header must not peek (or reopen) it");
  assert.deepEqual(flashed, ["This Delegated Session is closed · use Reopen to bring it back"]);
});

// ---- B2: a promote the controller refuses says why, and opens nothing --------

test("promoting a closed member explains itself instead of opening an empty tab", () => {
  const promoteMember = extract("  promoteMember(id, cx) {", "id, cx");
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
  const promoteMember = extract("  promoteMember(id, cx) {", "id, cx");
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
