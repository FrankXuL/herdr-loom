import assert from "node:assert/strict";
import test from "node:test";

import { resolveWelcomeModel } from "../mods/wb-home/welcome.js";
import { buildDirtyConfirmPayload, buildTabMenuItems } from "../mods/wb-tab-menu/menu-model.js";

test("resolveWelcomeModel resolves project name, tilde path, git branch, and 5 shortcut actions", () => {
  const model = resolveWelcomeModel({
    space: { id: "s1", name: "herdr-quartz", folder: "/Users/dev/fallback", branch: "old-branch" },
    roots: { s1: { path: "/Users/dev/code/herdr-quartz/", on: null } },
    scmMap: { s1: { branch: "feat/welcome", ahead: 2, behind: 1 } },
    recentMap: {},
    homeDir: "/Users/dev",
  });

  assert.equal(model.spaceId, "s1");
  assert.equal(model.projectName, "herdr-quartz");
  assert.equal(model.projectPath, "/Users/dev/code/herdr-quartz");
  assert.equal(model.displayPath, "~/code/herdr-quartz");
  assert.equal(model.branch, "feat/welcome");
  assert.equal(model.ahead, 2);
  assert.equal(model.behind, 1);

  assert.deepEqual(
    model.actions.map((a) => [a.label, a.shortcut, a.command]),
    [
      ["New Chat", "⌘I", "mod.open"],
      ["New Terminal", "⌘T", "tab.new"],
      ["Find File", "⌘P", "wb-titlebar.search-files"],
      ["Search", "⌘⇧F", "wb-titlebar.search-content"],
      ["History", "⌘⇧H", "wb-tools.history"],
    ],
  );
  assert.deepEqual(model.actions[0].args, { name: "new-chat" });
  assert.deepEqual(model.actions[1].args, { space: "s1", folder: "/Users/dev/code/herdr-quartz" });
  assert.deepEqual(model.recentFiles, []);
});

test("resolveWelcomeModel handles remote spaces and deduplicates up to 5 recent files", () => {
  const model = resolveWelcomeModel({
    space: { id: "s2", name: "remote-box", folder: "/srv/app", machine: "devbox", branch: "main" },
    roots: { s2: { path: "/srv/app", on: "devbox" } },
    scmMap: {},
    recentMap: {
      s2: [
        { path: "/srv/app/src/a.js", on: "devbox", rel: "src/a.js" },
        { path: "/srv/app/src/a.js", on: "devbox", rel: "src/a.js" },
        { path: "/srv/app/b.js", on: "devbox", rel: "b.js" },
        { path: "/srv/app/src/c.js", on: "devbox", rel: "src/c.js" },
        { path: "/srv/app/src/d.js", on: "devbox", rel: "src/d.js" },
        { path: "/srv/app/src/e.js", on: "devbox", rel: "src/e.js" },
        { path: "/srv/app/src/f.js", on: "devbox", rel: "src/f.js" },
      ],
    },
    homeDir: "/Users/dev",
  });

  assert.equal(model.machine, "devbox");
  assert.deepEqual(model.actions[1].args, { space: "s2" });
  assert.equal(model.branch, "main");
  assert.equal(model.recentFiles.length, 5);
  assert.deepEqual(model.recentFiles[0], {
    path: "/srv/app/src/a.js",
    on: "devbox",
    rel: "src/a.js",
    name: "a.js",
    dir: "src",
  });
  assert.deepEqual(model.recentFiles[1], {
    path: "/srv/app/b.js",
    on: "devbox",
    rel: "b.js",
    name: "b.js",
    dir: "",
  });
});

test("buildTabMenuItems omits Rename and Close in home mode", () => {
  const items = buildTabMenuItems({ mode: "home", tab: "h1", space: "s1" });
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    id: "new-tab",
    label: "New tab",
    shortcut: "",
    action: { type: "run", command: "tab.new", args: { space: "s1" } },
  });
});

test("buildTabMenuItems routes Close through wb.close.request in tab mode", () => {
  const items = buildTabMenuItems({ mode: "tab", tab: "t1", space: "s1" });
  assert.deepEqual(
    items.map((x) => x.label),
    ["Rename", "New tab", "Close"],
  );
  assert.deepEqual(items[2].action, {
    type: "close-request",
    payload: { kind: "tab", tab: "t1" },
  });
  assert.equal(items[2].shortcut, "⌘W");
});

test("buildTabMenuItems handles clean/dirty file mode and batch close actions", () => {
  const fileTabs = [{ tab: "t1" }, { tab: "t2" }, { tab: "t3" }];
  const cleanItems = buildTabMenuItems(
    { mode: "file", uid: "u1", tab: "t1", space: "s1", kind: "file", path: "/repo/a.js", rel: "a.js", dirty: false },
    { fileTabs },
  );
  const closeClean = cleanItems.find((x) => x !== "-" && x.label === "Close");
  const closeOther = cleanItems.find((x) => x !== "-" && x.label === "Close other files");
  const closeAll = cleanItems.find((x) => x !== "-" && x.label === "Close all files");
  assert.deepEqual(closeClean.action, { type: "close-request", payload: { kind: "tab", tab: "t1" } });
  assert.deepEqual(closeOther.action, { type: "close-request", payload: { kind: "tabs", space: "s1", tabs: ["t2", "t3"] } });
  assert.deepEqual(closeAll.action, { type: "close-request", payload: { kind: "tabs", space: "s1", tabs: ["t1", "t2", "t3"] } });
  assert.equal(cleanItems.some((x) => x !== "-" && x.label === "Save"), false);

  const dirtyItems = buildTabMenuItems(
    { mode: "file", uid: "u2", tab: "t2", space: "s1", kind: "file", path: "/repo/b.js", rel: "b.js", dirty: true },
    { fileTabs },
  );
  const closeDirty = dirtyItems.find((x) => x !== "-" && x.label === "Close");
  assert.deepEqual(closeDirty.action, {
    type: "open-dirty-close",
    props: { mode: "close", uid: "u2", tab: "t2", space: "s1", name: "b.js" },
  });
  assert.equal(dirtyItems.some((x) => x !== "-" && x.label === "Save"), true);
  assert.equal(dirtyItems.some((x) => x !== "-" && x.label === "Revert"), true);
});

test("buildDirtyConfirmPayload passes pane/tab/space/uid and save or revert mode", () => {
  assert.deepEqual(
    buildDirtyConfirmPayload({ uid: "u1", tab: "t1", pane: "p1", space: "s1" }, "save"),
    { kind: "dirty-confirm", uid: "u1", tab: "t1", pane: "p1", space: "s1", mode: "save" },
  );
  assert.deepEqual(
    buildDirtyConfirmPayload({ uid: "u1", tab: "t1", space: "s1" }, "revert"),
    { kind: "dirty-confirm", uid: "u1", tab: "t1", pane: null, space: "s1", mode: "revert" },
  );
});

test("buildTabMenuItems falls back to projectPath for File history and Open changes when root is null", () => {
  const items = buildTabMenuItems(
    { mode: "file", uid: "u1", tab: "t1", space: "s1", kind: "file", path: "/repo/src/app.js", rel: "src/app.js", root: null, dirty: false },
    { fileTabs: [{ tab: "t1" }], projectPath: "/repo" },
  );
  const fileHistory = items.find((x) => x !== "-" && x.id === "file-history");
  const openChanges = items.find((x) => x !== "-" && x.id === "open-changes");
  assert.deepEqual(fileHistory.action, {
    type: "open-in-editor",
    args: { kind: "changes", path: "/repo", on: null, ref: "log:/repo/src/app.js" },
  });
  assert.deepEqual(openChanges.action, {
    type: "open-in-editor",
    args: { kind: "diff", path: "/repo/src/app.js", on: null, root: "/repo", rel: "src/app.js" },
  });
});
