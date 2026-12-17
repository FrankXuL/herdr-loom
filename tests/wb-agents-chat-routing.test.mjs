import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { routeSubagentClick } from "../mods/wb-agents/chat-routing.js";

const agentsSource = await readFile(new URL("../mods/wb-agents/main.js", import.meta.url), "utf8");
const chatSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

// A method's own source, lifted out so a real call exercises the production
// body without importing the GPUI module it lives in.
function extractMethod(source, signature, bindings = {}) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `could not find method ${signature}`);
  const open = source.indexOf("{", start);
  let depth = 0, quote = null, escaped = false;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > open, `could not find the end of method ${signature}`);
  const method = source.slice(start, end).trim();
  const name = /(?:async\s+)?([\w$]+)\s*\(/.exec(signature)?.[1];
  return new Function(...Object.keys(bindings), `return ({ ${method} }).${name};`)(...Object.values(bindings));
}

test("a promoted Delegated Session's own tab is focused instead of a second Peek", () => {
  const terminal = { address: "t-child", labels: { "herdr-chat.chat": "s-1a2b3c4d", "herdr-chat.provider": "codex" } };

  assert.deepEqual(routeSubagentClick(terminal, true, false, { tab: "tab-9", pane: "pane-3" }),
    { kind: "focusTab", tab: "tab-9", pane: "pane-3" });
  assert.deepEqual(routeSubagentClick(terminal, true, true, { tab: "tab-9", pane: "pane-3" }),
    { kind: "focusTab", tab: "tab-9", pane: "pane-3" }, "a listed tab is still focused in place");
  assert.deepEqual(routeSubagentClick(terminal, true, false, null), {
    kind: "chat",
    overlay: {
      mod: "chat",
      kind: "dialog",
      width: 0.8,
      height: 0.8,
      props: { chat: "s-1a2b3c4d", peek: "t-child", provider: "codex" },
    },
  }, "without a published tab the click opens Peek as before");
  assert.deepEqual(routeSubagentClick(terminal, true, false, { tab: "tab-9" }), {
    kind: "chat",
    overlay: {
      mod: "chat",
      kind: "dialog",
      width: 0.8,
      height: 0.8,
      props: { chat: "s-1a2b3c4d", peek: "t-child", provider: "codex" },
    },
  }, "a half-published entry is ignored");
  assert.deepEqual(routeSubagentClick(terminal, false, false, { tab: "tab-9", pane: "pane-3" }),
    { kind: "peek", terminal: "t-child" }, "Quartz Chat disabled keeps the plain peek");
});

test("the sidebar closes Peek and selects the promoted tab and its pane", () => {
  const calls = [];
  const closed = [];
  const terminal = { address: "t-child", labels: { "herdr-chat.chat": "s-1a2b3c4d" } };
  const openSubagent = extractMethod(agentsSource, "  openSubagent(addr) {", {
    terminals: () => [terminal],
    props: () => ({ quartzChat: true }),
    routeSubagentClick,
    panes: () => [{ pane: "pane-3", tab: "tab-9" }],
    shared: (key) => (key === "quartz.chat.promotedTabs"
      ? { "s-1a2b3c4d": { tab: "tab-9", pane: "pane-3", terminal: "t-child" } }
      : null),
    run: (name, args) => calls.push([name, args]),
    closeOverlay: (id) => closed.push(id),
    openOverlay: () => "overlay-new",
  });
  const view = {
    listed: new Set(["t-child"]),
    shownChat: "overlay-chat",
    peek: (addr) => calls.push(["peek", addr]),
  };

  openSubagent.call(view, "t-child");
  assert.deepEqual(closed, ["overlay-chat"], "the stale Peek overlay closes first");
  assert.equal(view.shownChat, null);
  assert.deepEqual(calls, [
    ["overlay.close", { id: "terminal-peek" }],
    ["tab.select", { id: "tab-9" }],
    ["pane.focus", { pane: "pane-3" }],
  ], "the click goes straight to the tab that already shows the session");
});

test("a promoted tab publishes its tab and pane and removes it on close", () => {
  const sharedValues = new Map();
  const setShared = (key, value) => sharedValues.set(key, value);
  const shared = (key) => sharedValues.get(key);
  const registerPromotedTab = extractMethod(chatSource, "  registerPromotedTab() {", {
    shared, setShared, PROMOTED_TABS_KEY: "quartz.chat.promotedTabs",
  });
  const unregisterPromotedTab = extractMethod(chatSource, "  unregisterPromotedTab() {", {
    shared, setShared, PROMOTED_TABS_KEY: "quartz.chat.promotedTabs",
  });

  const view = {
    sub: "t-child",
    peekMode: false,
    chat: "s-1a2b3c4d",
    pane: { pane: "pane-3", tab: "tab-9" },
    myPane() { this.moved = this.moved ?? 0; return this.moved ? { pane: "pane-4", tab: "tab-9" } : this.pane; },
  };
  registerPromotedTab.call(view);
  assert.deepEqual(shared("quartz.chat.promotedTabs"), {
    "s-1a2b3c4d": { tab: "tab-9", pane: "pane-3", terminal: "t-child" },
  });
  registerPromotedTab.call(view);
  assert.equal(shared("quartz.chat.promotedTabs")["s-1a2b3c4d"].pane, "pane-3", "an unchanged pane writes nothing new");

  view.moved = 1;
  registerPromotedTab.call(view);
  assert.equal(shared("quartz.chat.promotedTabs")["s-1a2b3c4d"].pane, "pane-4", "a moved pane republishes");

  unregisterPromotedTab.call(view);
  assert.deepEqual(shared("quartz.chat.promotedTabs"), {}, "closing the tab leaves no stale entry");

  const peek = { sub: "t-child", peekMode: true, chat: "s-1a2b3c4d", myPane() { return { pane: "pane-5", tab: "tab-2" }; } };
  registerPromotedTab.call(peek);
  assert.deepEqual(shared("quartz.chat.promotedTabs"), {}, "a Peek dialog never publishes itself");
});


test("a selected chat host opens its own chat overlay", () => {
  const terminal = {
    address: "t7",
    labels: {
      "herdr-chat.chat": "chat-42",
      "herdr-chat.provider": "codex",
    },
  };

  assert.deepEqual(routeSubagentClick(terminal, true, false), {
    kind: "chat",
    overlay: {
      mod: "chat",
      kind: "dialog",
      width: 0.8,
      height: 0.8,
      props: { chat: "chat-42", peek: "t7", provider: "codex" },
    },
  });
});

test("a chat host opens as chat even when it has a pane", () => {
  const terminal = { address: "t7", labels: { "herdr-chat.chat": "chat-42" } };

  assert.deepEqual(routeSubagentClick(terminal, true, true), {
    kind: "chat",
    overlay: {
      mod: "chat",
      kind: "dialog",
      width: 0.8,
      height: 0.8,
      props: { chat: "chat-42", peek: "t7" },
    },
  });
});

test("a labeled terminal uses its normal peek when Quartz Chat is disabled", () => {
  const terminal = { address: "t7", labels: { "herdr-chat.chat": "chat-42" } };

  assert.deepEqual(routeSubagentClick(terminal, false, false), { kind: "peek", terminal: "t7" });
  assert.deepEqual(routeSubagentClick(terminal, false, true), { kind: "focus", terminal: "t7" });
});

test("unlabeled subagents keep their normal pane focus or peek behavior", () => {
  const terminal = { address: "t7", labels: {} };

  assert.deepEqual(routeSubagentClick(terminal, true, true), { kind: "focus", terminal: "t7" });
  assert.deepEqual(routeSubagentClick(terminal, true, false), { kind: "peek", terminal: "t7" });
});

test("a blocked Delegated Session under its parent Chat opens its own Peek from the sidebar", () => {
  // What the delegated host advertises: a child of the parent Chat's host,
  // labelled the same way for every run, whatever status it reports.
  const terminal = {
    address: "t-child",
    parent: "t-parent",
    status: "blocked",
    labels: {
      "herdr-chat.chat": "s-1a2b3c4d",
      "herdr-chat.role": "subagent",
      "herdr-chat.provider": "codex",
      "herdr-chat.session-label": "codex #1",
    },
  };

  const route = routeSubagentClick(terminal, true, false);
  assert.deepEqual(route, {
    kind: "chat",
    overlay: {
      mod: "chat",
      kind: "dialog",
      width: 0.8,
      height: 0.8,
      props: { chat: "s-1a2b3c4d", peek: "t-child", provider: "codex" },
    },
  }, "clicking the blocked sidebar entry answers it in Peek instead of a bare shell peek");
  assert.equal(route.overlay.props.peek, terminal.address, "Peek attaches to the blocked session's own terminal");
  for (const status of ["working", "done", "idle", "error"]) {
    assert.deepEqual(routeSubagentClick({ ...terminal, status }, true, false), route,
      "the sidebar's status never changes where a click goes");
  }
});

test("a Group Chat's sidebar row focuses the group's pane, in its own tab", () => {
  const calls = [];
  const openGroup = extractMethod(agentsSource, "  openGroup(parent) {", {
    run: (name, args) => calls.push([name, args]),
  });

  openGroup.call({}, { address: "g-1a2b3c4d", group: true, pane: "pane-7", tab: "tab-4" });
  assert.deepEqual(calls, [
    ["tab.select", { id: "tab-4" }],
    ["pane.focus", { pane: "pane-7" }],
  ], "the click lands on the Group Chat, whichever tab is showing");

  openGroup.call({}, { address: "g-1a2b3c4d", group: true, tab: "tab-4" });
  assert.equal(calls.length, 2, "a row without a pane does nothing");
});
