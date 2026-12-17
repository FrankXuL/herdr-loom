import assert from "node:assert/strict";
import test from "node:test";

import {
  CLOSE_REQUEST,
  HOME_MODS,
  createCloseController,
  isHomePane,
  isHomeTab,
} from "../mods/wb-tabs/close-controller.js";

function makeHarness({ spaces = [], panes = [], shared = {}, focused = null, now = () => 1_000_000 } = {}) {
  const state = {
    spaces: structuredClone(spaces),
    panes: structuredClone(panes),
    shared: structuredClone(shared),
    focused,
    time: now(),
  };
  const calls = {
    run: [],
    doIt: [],
    openOverlay: [],
    editorCommand: [],
    notify: [],
  };
  let nextDoIt = null;

  const controller = createCloseController({
    spaces: () => state.spaces,
    panes: () => state.panes,
    focused: () => state.focused,
    shared: (key) => state.shared[key],
    setShared: (key, value) => {
      state.shared[key] = value;
    },
    run: (command, args) => {
      calls.run.push({ command, args });
      if (command === "tab.close") {
        const id = args?.id;
        for (const sp of state.spaces) {
          sp.tabs = sp.tabs.filter((t) => t.id !== id);
        }
        state.panes = state.panes.filter((p) => p.tab !== id);
      } else if (command === "pane.close") {
        const paneId = args?.pane;
        state.panes = state.panes.filter((p) => p.pane !== paneId);
      } else if (command === "tab.select") {
        const id = args?.id;
        for (const sp of state.spaces) {
          if (sp.tabs.some((t) => t.id === id)) {
            for (const t of sp.tabs) t.active = t.id === id;
          }
        }
      }
      return null;
    },
    doIt: async (command, args) => {
      calls.doIt.push({ command, args });
      if (nextDoIt) {
        const fn = nextDoIt;
        return await fn(command, args, state);
      }
      if (command === "tab.new") {
        const space = state.spaces.find((s) => s.id === args.space);
        const tabId = `home-${space?.tabs.length ?? 0}-${calls.doIt.length}`;
        const paneId = `pane-${tabId}`;
        if (space) {
          space.tabs.push({ id: tabId, name: args.name ?? "Welcome", active: false, panes: 1 });
        }
        if (args.mod) {
          state.panes.push({ pane: paneId, tab: tabId, mod: args.mod, terminal: null, focused: false });
        }
        return { tab: tabId, pane: paneId };
      }
      return {};
    },
    openOverlay: (overlay) => {
      calls.openOverlay.push(overlay);
      return null;
    },
    editorCommand: (command, uid) => {
      calls.editorCommand.push({ command, uid });
      return null;
    },
    notify: (msg) => {
      calls.notify.push(msg);
      return null;
    },
    now: () => state.time,
  });

  return {
    state,
    calls,
    controller,
    setDoIt(fn) {
      nextDoIt = fn;
    },
  };
}

test("home pane and home tab detection recognizes wb-home and ide-home only", () => {
  assert.deepEqual(HOME_MODS, ["wb-home", "ide-home"]);
  assert.equal(isHomePane({ pane: "p1", mod: "wb-home" }), true);
  assert.equal(isHomePane({ pane: "p2", mod: "ide-home" }), true);
  assert.equal(isHomePane({ pane: "p3", mod: "chat" }), false);
  assert.equal(isHomePane(null), false);

  const panes = [
    { pane: "p1", tab: "t-home", mod: "wb-home" },
    { pane: "p2", tab: "t-split", mod: "wb-home" },
    { pane: "p3", tab: "t-split", mod: "ide-editor" },
    { pane: "p4", tab: "t-term", mod: undefined },
  ];
  assert.equal(isHomeTab("t-home", panes), true);
  assert.equal(isHomeTab("t-split", panes), false);
  assert.equal(isHomeTab("t-term", panes), false);
  assert.equal(isHomeTab("t-missing", panes), false);
});

test("1. closing a non-last tab closes directly with confirmed: true without opening wb-home", async () => {
  const h = makeHarness({
    spaces: [
      { id: "s1", active: true, tabs: [{ id: "t1", active: true }, { id: "t2", active: false }] },
    ],
    panes: [
      { pane: "p1", tab: "t1", terminal: "term-1", focused: true },
      { pane: "p2", tab: "t2", terminal: "term-2", focused: false },
    ],
  });

  const res = await h.controller.closeTab("t1");
  assert.equal(res.action, "closed");
  assert.equal(h.calls.doIt.length, 0);
  assert.deepEqual(h.calls.run, [{ command: "tab.close", args: { id: "t1", confirmed: true } }]);
  assert.deepEqual(h.state.spaces[0].tabs.map((t) => t.id), ["t2"]);
});

test("2. closing the last tab opens wb-home first, then closes the old tab, keeping the project alive", async () => {
  const h = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term-1", focused: true }],
  });

  const res = await h.controller.closeTab("t1");
  assert.equal(res.action, "replaced-with-home");
  assert.equal(h.calls.doIt.length, 1);
  assert.deepEqual(h.calls.doIt[0], {
    command: "tab.new",
    args: { name: "Welcome", space: "s1", mod: "wb-home", props: { space: "s1" } },
  });
  assert.deepEqual(h.calls.run, [{ command: "tab.close", args: { id: "t1", confirmed: true } }]);
  assert.equal(h.state.spaces[0].tabs.length, 1);
  assert.equal(isHomeTab(h.state.spaces[0].tabs[0].id, h.state.panes), true);
});

test("3. failed tab.new aborts close, notifies user, and keeps the last tab open", async () => {
  const h = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term-1", focused: true }],
  });
  h.setDoIt(async () => {
    throw new Error("tab.new failed");
  });

  const errRes = await h.controller.closeTab("t1");
  assert.equal(errRes.action, "error");
  assert.equal(h.calls.run.length, 0);
  assert.equal(h.calls.notify.length, 1);
  assert.equal(h.calls.notify[0].level, "error");
  assert.deepEqual(h.state.spaces[0].tabs.map((t) => t.id), ["t1"]);

  h.setDoIt(async () => ({}));
  const missingTabRes = await h.controller.closeTab("t1");
  assert.equal(missingTabRes.action, "error");
  assert.equal(h.calls.run.length, 0);
  assert.equal(h.calls.notify.length, 2);
});

test("4. concurrent second closeTab while tab.new is in flight returns busy and creates only one wb-home", async () => {
  const h = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term-1", focused: true }],
  });
  let resolveTabNew;
  h.setDoIt(
    () =>
      new Promise((resolve) => {
        resolveTabNew = () => {
          h.state.spaces[0].tabs.push({ id: "home-1", name: "Welcome", active: false });
          h.state.panes.push({ pane: "p-home", tab: "home-1", mod: "wb-home" });
          resolve({ tab: "home-1" });
        };
      }),
  );

  const first = h.controller.closeTab("t1");
  const second = await h.controller.closeTab("t1");
  assert.deepEqual(second, { action: "noop", reason: "busy" });
  resolveTabNew();
  const firstRes = await first;
  assert.equal(firstRes.action, "replaced-with-home");
  assert.equal(h.calls.doIt.length, 1);
});

test("5. retireHomes ignores closing/in-flight transitional state, then retires wb-home once a real tab opens", async () => {
  const h = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term-1", focused: true }],
  });
  let resolveTabNew;
  h.setDoIt(
    () =>
      new Promise((resolve) => {
        resolveTabNew = () => {
          h.state.spaces[0].tabs.push({ id: "home-1", name: "Welcome", active: false });
          h.state.panes.push({ pane: "p-home", tab: "home-1", mod: "wb-home" });
          resolve({ tab: "home-1" });
        };
      }),
  );
  // Keep run("tab.close") from immediately mutating state.spaces on t1 to test post-close window
  const origRun = h.controller;
  const delayedHarness = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [{ pane: "p1", tab: "t1", terminal: "term-1", focused: true }],
  });
  const delayedCalls = [];
  const c = createCloseController({
    spaces: () => delayedHarness.state.spaces,
    panes: () => delayedHarness.state.panes,
    focused: () => null,
    shared: (k) => delayedHarness.state.shared[k],
    setShared: (k, v) => {
      delayedHarness.state.shared[k] = v;
    },
    run: (cmd, args) => delayedCalls.push({ cmd, args }),
    doIt: () =>
      new Promise((resolve) => {
        resolveTabNew = () => {
          delayedHarness.state.spaces[0].tabs.push({ id: "home-1", name: "Welcome", active: false });
          delayedHarness.state.panes.push({ pane: "p-home", tab: "home-1", mod: "wb-home" });
          resolve({ tab: "home-1" });
        };
      }),
    openOverlay: () => {},
    editorCommand: () => {},
    notify: () => {},
    now: () => delayedHarness.state.time,
  });

  const pending = c.closeTab("t1");
  c.retireHomes();
  assert.equal(delayedCalls.length, 0, "in-flight space must not retire wb-home");

  resolveTabNew();
  await pending;
  assert.deepEqual(delayedCalls, [{ cmd: "tab.close", args: { id: "t1", confirmed: true } }]);

  // Even if spaces() still temporarily reports [t1, home-1] before t1 is removed, retireHomes spares home-1
  c.retireHomes();
  assert.equal(delayedCalls.length, 1, "closingTabIds prevents premature retire of home-1");

  // Complete removal of t1 and open a real tab t2
  delayedHarness.state.spaces[0].tabs = [
    { id: "home-1", name: "Welcome", active: false },
    { id: "t2", name: "Chat", active: true },
  ];
  delayedHarness.state.panes = [
    { pane: "p-home", tab: "home-1", mod: "wb-home" },
    { pane: "p2", tab: "t2", mod: "chat" },
  ];
  c.retireHomes();
  assert.deepEqual(delayedCalls.slice(1), [{ cmd: "tab.close", args: { id: "home-1", confirmed: true } }]);
});

test("6. retireHomes keeps a sole wb-home alive and deduplicates extra wb-home tabs", () => {
  const h = makeHarness({
    spaces: [
      { id: "s1", active: true, tabs: [{ id: "h1", active: true }] },
      { id: "s2", active: false, tabs: [{ id: "h2", active: true }, { id: "h3", active: false }] },
    ],
    panes: [
      { pane: "p1", tab: "h1", mod: "wb-home" },
      { pane: "p2", tab: "h2", mod: "wb-home" },
      { pane: "p3", tab: "h3", mod: "ide-home" },
    ],
  });

  h.controller.retireHomes();
  assert.deepEqual(h.calls.run, [{ command: "tab.close", args: { id: "h3", confirmed: true } }]);
  assert.deepEqual(h.state.spaces[0].tabs.map((t) => t.id), ["h1"]);
  assert.deepEqual(h.state.spaces[1].tabs.map((t) => t.id), ["h2"]);
});

test("7. closing a wb-home tab via closeTab, closeActiveTab, or closePane is a no-op", async () => {
  const h = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "h1", active: true }] }],
    panes: [{ pane: "p1", tab: "h1", mod: "wb-home", focused: true }],
  });

  assert.deepEqual(await h.controller.closeTab("h1"), { action: "noop", reason: "home" });
  assert.deepEqual(await h.controller.closeActiveTab(), { action: "noop", reason: "home" });
  assert.deepEqual(await h.controller.closePane("p1"), { action: "noop", reason: "home" });
  assert.deepEqual(await h.controller.closePane(null), { action: "noop", reason: "home" });
  assert.equal(h.calls.run.length, 0);
  assert.equal(h.calls.doIt.length, 0);
});

test("8. closePane closes only the pane in a split tab, and replaces last single-pane tab with wb-home", async () => {
  const h = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [
      { pane: "p1", tab: "t1", terminal: "term-1", focused: false },
      { pane: "p2", tab: "t1", terminal: "term-2", focused: true },
    ],
  });

  const splitRes = await h.controller.closePane(null);
  assert.deepEqual(splitRes, { action: "closed-pane", pane: "p2" });
  assert.deepEqual(h.calls.run, [{ command: "pane.close", args: { pane: "p2" } }]);
  assert.equal(h.calls.doIt.length, 0);

  const lastRes = await h.controller.closePane("p1");
  assert.equal(lastRes.action, "replaced-with-home");
  assert.equal(h.calls.doIt.length, 1);
  assert.equal(h.state.spaces[0].tabs.length, 1);
  assert.equal(isHomeTab(h.state.spaces[0].tabs[0].id, h.state.panes), true);
});

test("9. dirty file tab prompts wb-tab-menu, handles save/revert completion, and preserves tab if save fails", async () => {
  const h = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }] }],
    panes: [{ pane: "p1", tab: "t1", mod: "ide-editor", focused: true }],
    shared: {
      "ide.filetabs": { u1: { tab: "t1", space: "s1", kind: "file", path: "/repo/a.js" } },
      "ide.dirty": { u1: true },
    },
  });

  const promptRes = await h.controller.closeTab("t1");
  assert.deepEqual(promptRes, { action: "prompt-dirty", uid: "u1", tabId: "t1" });
  assert.equal(h.calls.openOverlay.length, 1);
  assert.deepEqual(h.calls.openOverlay[0], {
    mod: "wb-tab-menu",
    kind: "dialog",
    width: 400,
    props: { mode: "close", uid: "u1", tab: "t1", space: "s1", name: "a.js" },
  });
  assert.equal(h.calls.run.length, 0);

  // Confirm save -> editorCommand("save", "u1"), then once dirty clears, replaces with wb-home
  h.state.shared[CLOSE_REQUEST] = { kind: "dirty-confirm", uid: "u1", tab: "t1", space: "s1", mode: "save", at: "1" };
  await h.controller.tick();
  assert.deepEqual(h.calls.editorCommand, [{ command: "save", uid: "u1" }]);
  assert.equal(h.calls.run.length, 0);

  // Simulate save failure timeout (>8000ms) while still dirty -> entry dropped, tab preserved
  h.state.time += 8500;
  await h.controller.tick();
  assert.equal(h.calls.run.length, 0);
  assert.deepEqual(h.state.spaces[0].tabs.map((t) => t.id), ["t1"]);

  // Confirm revert -> editorCommand("revert", "u1"), then dirty clears -> replaced with wb-home
  h.state.shared[CLOSE_REQUEST] = { kind: "dirty-confirm", uid: "u1", tab: "t1", space: "s1", mode: "revert", at: "2" };
  await h.controller.tick();
  assert.deepEqual(h.calls.editorCommand[1], { command: "revert", uid: "u1" });
  h.state.shared["ide.dirty"] = { u1: false };
  await h.controller.tick();
  assert.equal(h.calls.doIt.length, 1);
  assert.equal(h.state.spaces[0].tabs.length, 1);
  assert.equal(isHomeTab(h.state.spaces[0].tabs[0].id, h.state.panes), true);
});

test("10. batch closeTabs creates wb-home when closing all tabs and handles mixed clean+dirty files", async () => {
  const allClean = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }, { id: "t2", active: false }] }],
    panes: [
      { pane: "p1", tab: "t1", mod: "ide-editor" },
      { pane: "p2", tab: "t2", mod: "ide-editor" },
    ],
  });
  await allClean.controller.closeTabs(["t1", "t2", "t1"], "s1");
  assert.equal(allClean.calls.doIt.length, 1);
  assert.deepEqual(allClean.calls.run, [
    { command: "tab.close", args: { id: "t1", confirmed: true } },
    { command: "tab.close", args: { id: "t2", confirmed: true } },
  ]);
  assert.equal(allClean.state.spaces[0].tabs.length, 1);
  assert.equal(isHomeTab(allClean.state.spaces[0].tabs[0].id, allClean.state.panes), true);

  const mixed = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }, { id: "t2", active: false }] }],
    panes: [
      { pane: "p1", tab: "t1", mod: "ide-editor" },
      { pane: "p2", tab: "t2", mod: "ide-editor" },
    ],
    shared: {
      "ide.filetabs": {
        u1: { tab: "t1", space: "s1", kind: "file", path: "/repo/clean.js" },
        u2: { tab: "t2", space: "s1", kind: "file", path: "/repo/dirty.js" },
      },
      "ide.dirty": { u2: true },
    },
  });
  await mixed.controller.closeTabs(["t1", "t2"], "s1");
  assert.equal(mixed.calls.doIt.length, 0);
  assert.deepEqual(mixed.calls.run, [
    { command: "tab.close", args: { id: "t1", confirmed: true } },
    { command: "tab.select", args: { id: "t2" } },
  ]);
  assert.equal(mixed.calls.openOverlay.length, 1);
  assert.equal(mixed.calls.openOverlay[0].props.uid, "u2");
});

test("11. CLOSE_REQUEST dispatches once per unique `at` timestamp", async () => {
  const h = makeHarness({
    spaces: [{ id: "s1", active: true, tabs: [{ id: "t1", active: true }, { id: "t2", active: false }] }],
    panes: [
      { pane: "p1", tab: "t1", terminal: "term-1" },
      { pane: "p2", tab: "t2", terminal: "term-2" },
    ],
    shared: {
      [CLOSE_REQUEST]: { kind: "tab", tab: "t1", at: "req-1" },
    },
  });

  await h.controller.tick();
  await h.controller.tick();
  assert.deepEqual(h.calls.run, [{ command: "tab.close", args: { id: "t1", confirmed: true } }]);

  h.state.shared[CLOSE_REQUEST] = { kind: "pane", pane: "p2", at: "req-2" };
  await h.controller.tick();
  assert.equal(h.calls.doIt.length, 1);
  assert.equal(h.state.spaces[0].tabs.length, 1);
  assert.equal(isHomeTab(h.state.spaces[0].tabs[0].id, h.state.panes), true);
});
