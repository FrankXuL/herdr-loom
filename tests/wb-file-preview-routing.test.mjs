import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { openChatMarkdownLink, quartzOpenRequest } from "../mods/chat/file-links.js";

async function makeHarness({ onNewTab } = {}) {
  const values = new Map();
  const space = { id: "space-preview", machine: null, folder: "/workspace/project", active: false, tabs: [] };
  const commands = [], created = [], pending = [], requests = [];
  const shared = (key) => values.get(key);
  const setShared = (key, value) => values.set(key, value);
  const run = (name, args) => {
    commands.push([name, args]);
    if (name === "space.select") space.active = true;
    if (name === "tab.select") {
      space.active = true;
      for (const tab of space.tabs) tab.active = tab.id === args.id;
    }
    if (name === "tab.close") space.tabs = space.tabs.filter((tab) => tab.id !== args.id);
  };
  const source = await readFile(new URL("../mods/wb-tabs/main.js", import.meta.url), "utf8");
  const pathHelpersStart = source.indexOf("function filePathKey(");
  const pathHelpersEnd = source.indexOf("const WARN_AT", pathHelpersStart);
  assert.ok(pathHelpersStart >= 0 && pathHelpersEnd > pathHelpersStart);
  const { filePathKey, sameFilePath, isInlinePreviewFile } = new Function(
    source.slice(pathHelpersStart, pathHelpersEnd) + "\nreturn { filePathKey, sameFilePath, isInlinePreviewFile };",
  )();
  const filesStart = source.indexOf("  files(cx) {");
  const commandStart = source.indexOf("  editorCommandForActiveFile(command) {", filesStart);
  const findStart = source.indexOf("  findInActiveFile() {", filesStart);
  assert.ok(filesStart >= 0 && commandStart > filesStart && findStart > commandStart);
  const method = (start, next) => {
    const end = source.lastIndexOf("\n  }", next);
    assert.ok(start >= 0 && end > start);
    return source.slice(start, end + 4);
  };
  const editorCommand = (command, id = null) => setShared("ide.editor.cmd", { command, id, at: "editor-" + (requests.length + 1) });
  const files = new Function(
    "shared", "spaces", "setShared", "activeSpace", "run", "SHORTCUTS",
    "FILETABS", "DIRTY", "OPEN", "GOTO", "editorCommand", "filePathKey", "sameFilePath",
    "isInlinePreviewFile", "pageLabel", "notify",
    "return ({ " + method(filesStart, commandStart) + " }).files;",
  )(
    shared, () => [space], setShared, () => space, run, [],
    "ide.filetabs", "ide.dirty", "ide.open", "ide.goto", editorCommand,
    filePathKey, sameFilePath, isInlinePreviewFile, () => "changes", () => {},
  );
  const saveStart = source.indexOf("  saveInActiveFile() {", findStart);
  const syncStart = source.indexOf("  syncActive() {", saveStart);
  assert.ok(commandStart > filesStart && findStart > commandStart && saveStart > findStart && syncStart > saveStart);
  const editorCommandForActiveFile = new Function(
    "shared", "activeSpace", "FILETABS", "editorCommand",
    "return ({ " + method(commandStart, findStart) + " }).editorCommandForActiveFile;",
  )(shared, () => space, "ide.filetabs", editorCommand);
  const findInActiveFile = new Function(
    "shared", "activeSpace", "FILETABS", "editorCommand",
    "return ({ " + method(findStart, saveStart) + " }).findInActiveFile;",
  )(shared, () => space, "ide.filetabs", editorCommand);
  const saveInActiveFile = new Function(
    "shared", "activeSpace", "FILETABS", "editorCommand",
    "return ({ " + method(saveStart, syncStart) + " }).saveInActiveFile;",
  )(shared, () => space, "ide.filetabs", editorCommand);
  const explorerSource = await readFile(new URL("../mods/ide-explorer/main.js", import.meta.url), "utf8");
  const activateStart = explorerSource.indexOf("  activate(item, cx, pin = false) {");
  const keyStart = explorerSource.indexOf("\n  key(e, cx) {", activateStart);
  const activateEnd = explorerSource.lastIndexOf("\n  }", keyStart);
  assert.ok(activateStart >= 0 && keyStart > activateStart && activateEnd > activateStart);
  let explorerOpenCount = 0;
  const activate = new Function(
    "openInEditor", "return ({ " + explorerSource.slice(activateStart, activateEnd + 4) + " }).activate;",
  )((what) => values.set("ide.open", {
    space: space.id, kind: "file", ...what, at: "explorer-" + (++explorerOpenCount),
  }));
  const instance = {
    lastOpen: null,
    opening: false,
    editorCommandForActiveFile(command) { return editorCommandForActiveFile.call(this, command); },
    syncActive() {},
    async doIt(name, args) {
      created.push([name, args]);
      const tab = "opened-" + created.filter(([command]) => command === "tab.new").length;
      if (name === "tab.new") {
        onNewTab?.({ args, tab, values, setShared });
        space.tabs.push({ id: tab, active: false, name: args.name });
      }
      return { tab };
    },
  };
  const cx = { spawn: (task) => pending.push(task), notify() {} };
  const flush = async () => {
    await files.call(instance, cx);
    while (pending.length) await pending.shift()(cx);
  };
  const poll = () => files.call(instance, cx);
  const openLink = (url, at = "chat-" + (requests.length + 1)) => openChatMarkdownLink(url, {
    cwd: "/workspace/project", home: null,
  }, {
    openFile: (path, line, column) => {
      requests.push([path, line, column]);
      values.set("ide.open", quartzOpenRequest(path, line, column, {
        space, cwd: "/workspace/project", home: null, at,
      }));
    },
    openUrl: (href) => assert.fail("file link unexpectedly opened as URL: " + href),
  });
  const openExplorer = (path) => activate.call({ cursor: null, on: null }, {
    dir: false,
    abs: path,
    path: path.startsWith(space.folder + "/") ? path.slice(space.folder.length + 1) : path,
  }, null);
  const request = (value) => values.set("ide.open", { space: space.id, kind: "file", on: null, ...value });
  return {
    values, space, commands, created, requests, flush, poll, openLink, openExplorer, request,
    findInActiveFile: () => findInActiveFile.call(instance),
    saveInActiveFile: () => saveInActiveFile.call(instance),
  };
}

test("Markdown and HTML files open in one wb-file-preview route with rendered as the initial view", async () => {
  for (const ext of ["md", "markdown", "html", "htm"]) {
    const harness = await makeHarness();
    harness.request({ path: "/workspace/project/notes/guide." + ext, at: "open-" + ext });
    await harness.flush();

    const creation = harness.created.find(([name]) => name === "tab.new");
    assert.ok(creation, ext);
    assert.equal(creation[1].mod, "wb-file-preview", ext);
    assert.equal(creation[1].props.view, "rendered", ext);
    assert.equal(creation[1].props.line, null, ext);
    assert.equal(Object.values(harness.values.get("ide.filetabs")).length, 1, ext);
    assert.equal(Object.values(harness.values.get("ide.filetabs"))[0].view, undefined, ext);
  }
});

test("an explicit source or line request remains in wb-file-preview and keeps line and column", async () => {
  for (const ext of ["md", "markdown", "html", "htm"]) {
    const harness = await makeHarness();
    harness.request({
      path: "/workspace/project/notes/guide." + ext,
      view: "source",
      line: 9,
      column: 3,
      at: "source-" + ext,
    });
    await harness.flush();

    const creation = harness.created.find(([name]) => name === "tab.new");
    assert.ok(creation, ext);
    assert.equal(creation[1].mod, "wb-file-preview", ext);
    assert.equal(creation[1].props.view, "source", ext);
    assert.equal(creation[1].props.line, 9, ext);
    assert.equal(creation[1].props.column, 3, ext);
  }

  const otherFile = await makeHarness();
  otherFile.request({ path: "/workspace/project/src/main.ts", line: 9, at: "source-ts" });
  await otherFile.flush();
  assert.equal(otherFile.created.find(([name]) => name === "tab.new")[1].mod, "ide-editor");
});

test("Chat Markdown links open rendered previews, and /./ reuses the same tab", async () => {
  const harness = await makeHarness();
  harness.openLink("./notes/README.MARKDOWN");
  await harness.flush();

  assert.deepEqual(harness.requests, [["/workspace/project/./notes/README.MARKDOWN", null, null]]);
  const first = harness.created.find(([name]) => name === "tab.new");
  assert.ok(first);
  assert.equal(first[1].mod, "wb-file-preview");
  assert.equal(first[1].props.view, "rendered");

  const entry = Object.values(harness.values.get("ide.filetabs"))[0];
  harness.openExplorer("/workspace/project/notes/README.MARKDOWN");
  await harness.flush();
  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 1);
  assert.ok(harness.commands.some(([name, args]) => name === "tab.select" && args.id === entry.tab));
});

test("Chat #L9 links reuse the preview UID and publish a real GOTO", async () => {
  const harness = await makeHarness();
  harness.openExplorer("/workspace/project/notes/guide.md");
  await harness.flush();
  const [uid, entry] = Object.entries(harness.values.get("ide.filetabs"))[0];
  assert.equal(harness.created[0][1].mod, "wb-file-preview");

  harness.openLink("./notes/guide.md#L9");
  await harness.flush();

  assert.deepEqual(harness.requests, [["/workspace/project/./notes/guide.md", 9, null]]);
  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 1);
  assert.equal(harness.values.get("ide.goto").uid, uid);
  assert.equal(harness.values.get("ide.goto").line, 9);
  assert.equal(harness.values.get("ide.goto").column, 1);
  assert.ok(harness.commands.some(([name, args]) => name === "tab.select" && args.id === entry.tab));
});

test("/./ is equivalent only for local absolute paths; /../ and remote paths stay distinct", async () => {
  const harness = await makeHarness();
  harness.request({ path: "/workspace/project/a/../notes/guide.md", at: "dot-dot-1" });
  await harness.flush();
  harness.request({ path: "/workspace/project/notes/guide.md", at: "dot-dot-2" });
  await harness.flush();
  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 2);

  harness.request({ path: "/workspace/project/./notes/remote.md", on: "devbox", at: "remote-dot-1" });
  await harness.flush();
  harness.request({ path: "/workspace/project/notes/remote.md", on: "devbox", at: "remote-dot-2" });
  await harness.flush();
  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 4);
});

test("a source-preference request does not split a preview tab", async () => {
  const harness = await makeHarness();
  const path = "/workspace/project/notes/guide.md";
  harness.request({ path, preview: true, at: "preview-1" });
  await harness.flush();
  const [uid, preview] = Object.entries(harness.values.get("ide.filetabs"))[0];

  harness.request({ path, view: "source", at: "source-1" });
  await harness.flush();

  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 1);
  assert.equal(Object.keys(harness.values.get("ide.filetabs")).length, 1);
  assert.equal(harness.values.get("ide.filetabs")[uid].tab, preview.tab);
  assert.ok(harness.space.tabs.some((tab) => tab.id === preview.tab));
  assert.equal(harness.commands.filter(([name]) => name === "tab.close").length, 0);
});

test("Find and Save shortcuts dispatch to the active preview UID through ide.editor.cmd", async () => {
  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url), "utf8"));
  const tabsSource = await readFile(new URL("../mods/wb-tabs/main.js", import.meta.url), "utf8");
  assert.deepEqual(keys["mod:wb-file-preview"], {
    "cmd-f": "wb-tabs.find_in_file",
    "cmd-s": "wb-tabs.save_file",
  });
  assert.equal(keys["layout:herdr-loom"]["cmd-s"], "ide-editor.save");
  assert.match(tabsSource, /c === "find_in_file"\) this\.findInActiveFile\(\)/);
  assert.match(tabsSource, /c === "save_file"\) this\.saveInActiveFile\(\)/);

  const harness = await makeHarness();
  harness.openExplorer("/workspace/project/notes/guide.md");
  await harness.flush();
  const [uid] = Object.entries(harness.values.get("ide.filetabs"))[0];
  harness.findInActiveFile();
  assert.deepEqual(harness.values.get("ide.editor.cmd"), { command: "find", id: uid, at: "editor-1" });
  harness.saveInActiveFile();
  assert.deepEqual(harness.values.get("ide.editor.cmd"), { command: "save", id: uid, at: "editor-1" });

  const noFile = await makeHarness();
  noFile.space.tabs.push({ id: "terminal", active: true });
  noFile.findInActiveFile();
  noFile.saveInActiveFile();
  assert.equal(noFile.values.get("ide.editor.cmd"), undefined);
});

test("a restored preview UID is reused for opens, Find, and Save", async () => {
  const harness = await makeHarness();
  const path = "/workspace/project/notes/restored.md";
  harness.space.tabs.push({ id: "restored-tab", active: true, name: "restored.md" });
  harness.values.set("ide.filetabs", {
    restoredUid: {
      tab: "restored-tab", space: harness.space.id, kind: "file", path, on: null,
      rel: "notes/restored.md", root: harness.space.folder, ref: "", preview: false,
    },
  });
  harness.request({ path, at: "reopen-restored" });
  await harness.flush();

  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 0);
  assert.equal(Object.keys(harness.values.get("ide.filetabs")).length, 1);
  assert.ok(harness.commands.some(([name, args]) => name === "tab.select" && args.id === "restored-tab"));
  harness.findInActiveFile();
  assert.equal(harness.values.get("ide.editor.cmd").id, "restoredUid");
  harness.saveInActiveFile();
  assert.deepEqual(harness.values.get("ide.editor.cmd"), { command: "save", id: "restoredUid", at: "editor-1" });
});

test("command palette Find, Replace, Save, and Toggle Markdown preview use the current editor UID", async () => {
  const source = await readFile(new URL("../mods/wb-commands/main.js", import.meta.url), "utf8");
  const start = source.indexOf("function commands() {");
  const end = source.indexOf("\nfunction match(query", start);
  assert.ok(start >= 0 && end > start);
  const calls = [], opens = [];
  const active = { uid: "inline-uid", kind: "file", path: "/repo/guide.md", dirty: true };
  const space = { id: "space" };
  const makeNoop = () => () => {};
  const entries = new Function(
    "activeSpace", "project", "shared", "ACTIVE", "openInEditor", "editorCommand", "view",
    "search", "popup", "setRoot", "setShared", "REVEAL", "run", "exec", "notify",
    "panes", "focused", "pickFolder",
    source.slice(start, end) + "\nreturn commands();",
  )(
    () => space, () => ({ path: "/repo" }), (key) => key === "ide.active" ? { space: active } : undefined, "ide.active",
    (...args) => opens.push(args), (command, uid) => calls.push({ command, uid }),
    makeNoop, makeNoop, makeNoop, () => {}, () => {}, "ide.reveal", () => {}, async () => {}, () => {}, () => [], () => null, async () => null,
  );

  for (const label of ["Find in file", "Replace in file", "Save file", "Toggle Markdown preview"]) {
    const entry = entries.find(([name]) => name === label);
    assert.ok(entry, label);
    entry[2]();
  }

  assert.deepEqual(calls, [
    { command: "find", uid: "inline-uid" },
    { command: "find_replace", uid: "inline-uid" },
    { command: "save", uid: "inline-uid" },
    { command: "preview", uid: "inline-uid" },
  ]);
  assert.deepEqual(opens, []);
});

test("a replacement preview closes only a clean temporary tab and pins a dirty one", async () => {
  const clean = await makeHarness();
  clean.request({ path: "/workspace/project/notes/first.md", preview: true, at: "preview-1" });
  await clean.flush();
  const first = Object.values(clean.values.get("ide.filetabs"))[0];
  clean.request({ path: "/workspace/project/notes/second.md", preview: true, at: "preview-2" });
  await clean.flush();
  assert.ok(!clean.space.tabs.some((tab) => tab.id === first.tab));
  assert.equal(clean.commands.filter(([name, args]) => name === "tab.close" && args.id === first.tab).length, 1);

  const dirty = await makeHarness({ onNewTab: ({ values, setShared }) => {
    const [uid] = Object.entries(values.get("ide.filetabs") ?? {})[0] ?? [];
    if (uid) setShared("ide.dirty", { [uid]: true });
  } });
  dirty.request({ path: "/workspace/project/notes/first.md", preview: true, at: "dirty-preview-1" });
  await dirty.flush();
  const firstDirty = Object.values(dirty.values.get("ide.filetabs"))[0];
  dirty.request({ path: "/workspace/project/notes/second.md", preview: true, at: "dirty-preview-2" });
  await dirty.flush();
  await dirty.poll();
  assert.ok(dirty.space.tabs.some((tab) => tab.id === firstDirty.tab));
  assert.equal(Object.values(dirty.values.get("ide.filetabs")).find((entry) => entry.tab === firstDirty.tab).preview, false);
  assert.equal(dirty.commands.filter(([name, args]) => name === "tab.close" && args.id === firstDirty.tab).length, 0);
});
