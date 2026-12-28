import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { openChatMarkdownLink, quartzOpenRequest } from "../mods/chat/file-links.js";
import { fileTabLabel } from "../mods/wb-tabs/file-label.js";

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
  const { filePathKey, sameFilePath } = new Function(`${source.slice(pathHelpersStart, pathHelpersEnd)}\nreturn { filePathKey, sameFilePath };`)();
  const start = source.indexOf("  files(cx) {");
  const nextMethod = source.indexOf("  findInActiveFile() {", start);
  const end = source.lastIndexOf("\n  }", nextMethod);
  assert.ok(start >= 0 && nextMethod > start && end > start);
  const editorCommand = (command, id = null) => setShared("ide.editor.cmd", { command, id, at: `editor-${requests.length + 1}` });
  const files = new Function(
    "shared", "spaces", "setShared", "activeSpace", "run", "SHORTCUTS",
    "FILETABS", "DIRTY", "OPEN", "GOTO", "CURSOR", "editorCommand", "filePathKey", "sameFilePath", "pageLabel", "notify",
    `return ({ ${source.slice(start, end + 4)} }).files;`,
  )(
    shared, () => [space], setShared, () => space, run, [],
    "ide.filetabs", "ide.dirty", "ide.open", "ide.goto", "ide.cursor", editorCommand, filePathKey, sameFilePath, () => "changes", () => {},
  );
  const findStart = source.indexOf("  findInActiveFile() {");
  const syncStart = source.indexOf("  syncActive() {", findStart);
  const findEnd = source.lastIndexOf("\n  }", syncStart);
  assert.ok(findStart >= 0 && syncStart > findStart && findEnd > findStart);
  const findInActiveFile = new Function(
    "shared", "activeSpace", "setShared", "OPEN", "FILETABS", "editorCommand",
    `return ({ ${source.slice(findStart, findEnd + 4)} }).findInActiveFile;`,
  )(shared, () => space, setShared, "ide.open", "ide.filetabs", editorCommand);
  const explorerSource = await readFile(new URL("../mods/ide-explorer/main.js", import.meta.url), "utf8");
  const activateStart = explorerSource.indexOf("  activate(item, cx, pin = false) {");
  const keyStart = explorerSource.indexOf("\n  key(e, cx) {", activateStart);
  const activateEnd = explorerSource.lastIndexOf("\n  }", keyStart);
  assert.ok(activateStart >= 0 && keyStart > activateStart && activateEnd > activateStart);
  let explorerOpenCount = 0;
  const activate = new Function(
    "openInEditor", `return ({ ${explorerSource.slice(activateStart, activateEnd + 4)} }).activate;`,
  )((what) => values.set("ide.open", {
    space: space.id, kind: "file", ...what, at: `explorer-${++explorerOpenCount}`,
  }));
  const instance = {
    lastOpen: null,
    opening: false,
    pendingFind: new Map(),
    syncActive() {},
    async doIt(name, args) {
      created.push([name, args]);
      const tab = `opened-${created.length}`;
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
  const openLink = (url, at = `chat-${requests.length + 1}`) => openChatMarkdownLink(url, {
    cwd: "/workspace/project", home: null,
  }, {
    openFile: (path, line, column) => {
      requests.push([path, line, column]);
      values.set("ide.open", quartzOpenRequest(path, line, column, {
        space, cwd: "/workspace/project", home: null, at,
      }));
    },
    openUrl: (href) => assert.fail(`file link unexpectedly opened as URL: ${href}`),
  });
  const openExplorer = (path) => activate.call({ cursor: null, on: null }, {
    dir: false,
    abs: path,
    path: path.startsWith(`${space.folder}/`) ? path.slice(space.folder.length + 1) : path,
  }, null);
  const request = (value) => values.set("ide.open", { space: space.id, kind: "file", on: null, ...value });
  return { values, space, commands, created, requests, flush, poll, openLink, openExplorer, findInActiveFile: () => findInActiveFile.call(instance), request };
}

test("Chat Markdown links without a line open a rendered preview through wb-tabs", async () => {
  const harness = await makeHarness();
  harness.openLink("./notes/README.MARKDOWN");
  await harness.flush();

  assert.deepEqual(harness.requests, [["/workspace/project/./notes/README.MARKDOWN", null, null]]);
  const creation = harness.created.find((item) => item[0] === "tab.new");
  assert.ok(creation);
  assert.equal(creation[1].mod, "wb-file-preview");
  assert.equal(creation[1].props.view, "rendered");
  assert.equal(creation[1].props.line, null);
});

test("Chat links with /./ reuse the Markdown preview first opened by Explorer", async () => {
  const harness = await makeHarness();
  harness.openExplorer("/workspace/project/notes/guide.md");
  await harness.flush();
  const preview = Object.values(harness.values.get("ide.filetabs"))[0];
  assert.equal(preview.view, "rendered");

  harness.openLink("./notes/guide.md");
  await harness.flush();

  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 1);
  assert.ok(harness.commands.some(([name, args]) => name === "tab.select" && args.id === preview.tab));
});

test("Chat line links with /./ reuse the source editor after Explorer's View Source flow", async () => {
  const harness = await makeHarness();
  harness.openExplorer("/workspace/project/notes/guide.md");
  await harness.flush();
  const preview = Object.values(harness.values.get("ide.filetabs"))[0];
  harness.request({ path: preview.path, view: "source", closeAfterOpenTab: preview.tab, at: "source-1" });
  await harness.flush();
  const [uid, source] = Object.entries(harness.values.get("ide.filetabs")).find(([, entry]) => entry.view === "source");

  harness.openLink("./notes/guide.md#L9");
  await harness.flush();

  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 2);
  assert.equal(harness.values.get("ide.goto").uid, uid);
  assert.equal(harness.values.get("ide.goto").line, 9);
  assert.ok(harness.commands.some(([name, args]) => name === "tab.select" && args.id === source.tab));
});

test("/./ is deduplicated only for local absolute paths while /../ and remote paths stay distinct", async () => {
  const harness = await makeHarness();
  harness.request({ path: "/workspace/project/a/../notes/guide.md", view: "source", at: "dot-dot-1" });
  await harness.flush();
  harness.request({ path: "/workspace/project/notes/guide.md", view: "source", at: "dot-dot-2" });
  await harness.flush();
  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 2);

  harness.request({ path: "/workspace/project/./notes/guide.md", view: "source", on: "devbox", at: "remote-dot-1" });
  await harness.flush();
  harness.request({ path: "/workspace/project/notes/guide.md", view: "source", on: "devbox", at: "remote-dot-2" });
  await harness.flush();
  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 4);
});

test("an explicit Markdown line link opens the source editor with its line", async () => {
  const harness = await makeHarness();
  harness.openLink("./notes/README.md#L9");
  await harness.flush();

  assert.deepEqual(harness.requests, [["/workspace/project/./notes/README.md", 9, null]]);
  const creation = harness.created.find((item) => item[0] === "tab.new");
  assert.equal(creation?.[1].mod, "ide-editor");
  assert.equal(creation?.[1].props.view, "source");
  assert.equal(creation?.[1].props.line, 9);
});

test("Find waits for the newly opened source editor's cursor-ready signal", async () => {
  const harness = await makeHarness();
  harness.request({ path: "/workspace/project/notes/guide.md", view: "source", afterOpenCommand: "find", at: "find-1" });
  await harness.flush();
  const uid = Object.keys(harness.values.get("ide.filetabs"))[0];

  assert.equal(harness.values.get("ide.editor.cmd"), undefined);
  harness.values.set("ide.cursor", { uid, line: 1, column: 1 });
  await harness.poll();

  assert.equal(harness.values.get("ide.editor.cmd").command, "find");
  assert.equal(harness.values.get("ide.editor.cmd").id, uid);
});

test("the preview shortcut dispatches Find through View Source or the active source editor", async () => {
  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url), "utf8"));
  assert.equal(keys["mod:wb-file-preview"]["cmd-f"], "wb-tabs.find_in_file");

  const harness = await makeHarness();
  harness.request({ path: "/workspace/project/notes/guide.md", view: "source", at: "find-source" });
  await harness.flush();
  const [uid] = Object.entries(harness.values.get("ide.filetabs"))[0];
  harness.findInActiveFile();
  assert.equal(harness.values.get("ide.editor.cmd").command, "find");
  assert.equal(harness.values.get("ide.editor.cmd").id, uid);

  const previewHarness = await makeHarness();
  previewHarness.openExplorer("/workspace/project/notes/guide.md");
  await previewHarness.flush();
  const preview = Object.values(previewHarness.values.get("ide.filetabs"))[0];
  previewHarness.findInActiveFile();
  const request = previewHarness.values.get("ide.open");
  assert.equal(request.view, "source");
  assert.equal(request.closeAfterOpenTab, preview.tab);
  assert.equal(request.afterOpenCommand, "find");
});

test("Go to line is sent directly to the titlebar after the source tab opens", async () => {
  const harness = await makeHarness();
  harness.request({ path: "/workspace/project/notes/guide.md", view: "source", afterOpenCommand: "goto_line", at: "goto-line-1" });
  await harness.flush();

  assert.ok(harness.commands.some(([name]) => name === "wb-titlebar.search-line"));
  assert.equal(harness.values.get("ide.editor.cmd"), undefined);
});

test("temporary tab state stays separate from Markdown rendering and reopening reuses its tab", async () => {
  const harness = await makeHarness();
  const request = { path: "/workspace/project/notes/guide.md", preview: true, at: "tree-1" };
  harness.request(request);
  await harness.flush();
  const first = harness.created.find((item) => item[0] === "tab.new");

  harness.request({ ...request, at: "tree-2" });
  await harness.flush();

  assert.equal(first?.[1].mod, "wb-file-preview");
  assert.equal(first?.[1].props.view, "rendered");
  assert.equal(first?.[1].props.preview, true);
  assert.equal(harness.created.filter((item) => item[0] === "tab.new").length, 1);
  assert.ok(harness.commands.some(([name, args]) => name === "tab.select" && args.id === "opened-1"));
});

test("file tab labels reveal rendered content independently of temporary tab state", () => {
  assert.equal(fileTabLabel({ kind: "file", view: "rendered", preview: false, path: "/repo/guide.md" }, "guide.md"), "guide.md (Preview)");
  assert.equal(fileTabLabel({ kind: "file", view: "source", preview: true, path: "/repo/main.ts" }, "main.ts"), "main.ts");
});

test("switching to source creates or reuses the editor before closing a clean temporary preview", async () => {
  const harness = await makeHarness();
  harness.request({ path: "/workspace/project/notes/guide.md", preview: true, at: "preview-1" });
  await harness.flush();
  const preview = Object.values(harness.values.get("ide.filetabs"))[0];

  harness.request({ path: preview.path, view: "source", closeAfterOpenTab: preview.tab, at: "source-1" });
  await harness.flush();

  assert.equal(harness.created.filter((item) => item[0] === "tab.new").length, 2);
  assert.equal(harness.created[1][1].mod, "ide-editor");
  assert.ok(!harness.space.tabs.some((tab) => tab.id === preview.tab));
  assert.equal(harness.commands.filter(([name, args]) => name === "tab.close" && args.id === preview.tab).length, 1);
});

test("switching to an existing dirty source editor preserves its draft and avoids another editor tab", async () => {
  const harness = await makeHarness();
  const path = "/workspace/project/notes/guide.md";
  harness.space.tabs.push({ id: "dirty-source", active: false, name: "guide.md" });
  harness.values.set("ide.filetabs", {
    dirtySource: { tab: "dirty-source", space: harness.space.id, kind: "file", view: "source", path, on: null, preview: false },
  });
  harness.values.set("ide.dirty", { dirtySource: true });
  harness.request({ path, preview: true, at: "preview-dirty-1" });
  await harness.flush();
  const preview = Object.values(harness.values.get("ide.filetabs")).find((entry) => entry.view === "rendered");

  harness.request({ path, view: "source", closeAfterOpenTab: preview.tab, at: "source-dirty-1" });
  await harness.flush();

  assert.equal(harness.created.filter(([name]) => name === "tab.new").length, 1);
  assert.ok(harness.space.tabs.some((tab) => tab.id === "dirty-source"));
  assert.ok(!harness.space.tabs.some((tab) => tab.id === preview.tab));
  assert.equal(harness.values.get("ide.dirty").dirtySource, true);
});

test("a preview pinned while its replacement opens is not closed as a temporary tab", async () => {
  let pinOldTab = false;
  const harness = await makeHarness({ onNewTab: ({ values, setShared }) => {
    if (!pinOldTab) return;
    const reg = values.get("ide.filetabs") ?? {};
    const [uid, entry] = Object.entries(reg)[0] ?? [];
    if (uid) setShared("ide.filetabs", { ...reg, [uid]: { ...entry, preview: false } });
  } });
  harness.request({ path: "/workspace/project/notes/first.md", preview: true, at: "preview-1" });
  await harness.flush();
  const first = Object.values(harness.values.get("ide.filetabs"))[0];
  pinOldTab = true;

  harness.request({ path: "/workspace/project/notes/second.md", preview: true, at: "preview-2" });
  await harness.flush();

  assert.ok(harness.space.tabs.some((tab) => tab.id === first.tab));
  assert.equal(harness.values.get("ide.filetabs")[Object.keys(harness.values.get("ide.filetabs"))[0]].preview, false);
});

test("a temporary source tab edited while its replacement opens is not closed", async () => {
  let dirtyOldTab = false;
  const harness = await makeHarness({ onNewTab: ({ values, setShared }) => {
    if (!dirtyOldTab) return;
    const reg = values.get("ide.filetabs") ?? {};
    const [uid] = Object.entries(reg)[0] ?? [];
    if (uid) setShared("ide.dirty", { [uid]: true });
  } });
  harness.request({ path: "/workspace/project/notes/first.ts", preview: true, at: "source-preview-1" });
  await harness.flush();
  const first = Object.values(harness.values.get("ide.filetabs"))[0];
  dirtyOldTab = true;

  harness.request({ path: "/workspace/project/notes/second.md", preview: true, at: "markdown-preview-1" });
  await harness.flush();

  assert.ok(harness.space.tabs.some((tab) => tab.id === first.tab));
  assert.equal(harness.values.get("ide.dirty")[Object.keys(harness.values.get("ide.filetabs"))[0]], true);
  assert.equal(harness.commands.filter(([name, args]) => name === "tab.close" && args.id === first.tab).length, 0);
});

test("a preview pinned while opening source stays open beside the source tab", async () => {
  let pinOldTab = false;
  const harness = await makeHarness({ onNewTab: ({ values, setShared }) => {
    if (!pinOldTab) return;
    const reg = values.get("ide.filetabs") ?? {};
    const [uid, entry] = Object.entries(reg).find(([, value]) => value.view === "rendered") ?? [];
    if (uid) setShared("ide.filetabs", { ...reg, [uid]: { ...entry, preview: false } });
  } });
  const path = "/workspace/project/notes/pinned.md";
  harness.request({ path, preview: true, at: "preview-1" });
  await harness.flush();
  const preview = Object.values(harness.values.get("ide.filetabs"))[0];
  pinOldTab = true;

  harness.request({ path, view: "source", closeAfterOpenTab: preview.tab, at: "source-1" });
  await harness.flush();

  assert.ok(harness.space.tabs.some((tab) => tab.id === preview.tab));
  assert.ok(harness.space.tabs.some((tab) => tab.id === "opened-2"));
  assert.equal(harness.commands.filter(([name, args]) => name === "tab.close" && args.id === preview.tab).length, 0);
});
