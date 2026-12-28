import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { allNodes, allText, fakeElement } from "./helpers/chat-cards-fixture.mjs";

const repo = new URL("../", import.meta.url);
const theme = {
  accent: "#2476d2", background: "#fff", foreground: "#111", border: "#ddd", muted: "#666", dim: "#888",
  raised: "#f4f4f4", chrome: "#fafafa", solid: "#2476d2", solid_foreground: "#fff", selected: "#def",
  hover: "#eee", blocked: "#b33", input: "#ccc", canvas: "#fff", warning: "#a50",
  ansi1: "#a11", ansi2: "#2a2", ansi3: "#33a", ansi4: "#a3a", ansi5: "#aa3", ansi6: "#3aa",
};

function makeInput() {
  let value = "";
  const listeners = new Map();
  return {
    focused: false,
    on(event, callback) { listeners.set(event, callback); return this; },
    value() { return value; },
    set_value(next) { value = String(next); listeners.get("change")?.(null, cx); return this; },
    focus() { this.focused = true; },
  };
}

function makeEditorState(options, created) {
  let value = String(options.value ?? "");
  let selection = { start: 0, end: 0 };
  const listeners = new Map();
  const state = {
    options,
    released: false,
    history: [],
    reads: 0,
    on(event, callback) { listeners.set(event, callback); return this; },
    value() { this.reads++; return value; },
    set_value(next) {
      this.history.push(value);
      value = String(next);
      listeners.get("change")?.(null, cx);
    },
    selected_range() { return { ...selection }; },
    set_selected_range(next) { selection = { ...next }; },
    replace(next) {
      const start = selection.start;
      value = value.slice(0, start) + String(next) + value.slice(selection.end);
      selection = { start, end: start + String(next).length };
      listeners.get("change")?.(null, cx);
    },
    focus() { this.focused = true; },
    release() { this.released = true; },
  };
  created.push(state);
  return state;
}

const links = await readFile(new URL("../mods/ide-editor/links.js", import.meta.url), "utf8");
const { resolveLink, findHeading } = new Function(`${links.replace(/^export /gm, "")}\nreturn { resolveLink, findHeading };`)();

let cx;
async function loadView({ props = {}, values = new Map(), checking = true, readTextFile = async () => "", writeTextFile = async () => {}, exec = async () => ({ code: 0, stdout: "", stderr: "" }), openHtmlPreview = async () => ({ ok: true }), openInDefaultBrowser = async () => ({ ok: true }), openOverlay = () => {}, prepareMarkdown = async (source, key) => ({ source, key }), markdownBody = ({ id, text, prepared }) => fakeElement().id(id).child(prepared?.source ?? text), hasMarkdownImages = () => false, paneList = () => [], focusedPane = () => null, currentSpace = () => ({ id: "space-1", tabs: [] }) } = {}) {
  const created = [];
  const tasks = [];
  cx = {
    notify() {},
    stop_propagation() {},
    open_url() {},
    spawn(task) { tasks.push(task); return task; },
    timer: { every() {}, after() {} },
  };
  const Buffer = { new: (options) => makeEditorState(options, created) };
  const InputState = { new: makeInput };
  const baseSource = await readFile(new URL("../mods/ide-editor/main.js", import.meta.url), "utf8");
  const baseCode = baseSource.replace(/^import .*;\s*$/gm, "").replace("export default class IdeEditor", "class IdeEditor");
  const IdeEditor = new Function(
    "View", "div", "svg", "image", "v_flex", "h_flex", "Editor", "EditorState", "TextView", "Scrollbar", "v_virtual_list", "InputState", "Input", "fs",
    "props", "shared", "setShared", "exec", "notify", "openOverlay", "agents", "appHome", "readTextFile", "writeTextFile", "nextCommand", "theme", "settings", "checking", "run", "spaces", "panes", "focused",
    "FS", "CMD", "FILETABS", "DIRTY", "GOTO", "CURSOR", "REVEAL", "activeSpace", "project", "relTo", "openInEditor", "closeTab", "paper", "resolveLink", "findHeading", "symbols", "fromCtags",
    `${baseCode}\nreturn IdeEditor;`,
  )(
    class View {}, fakeElement, fakeElement, fakeElement, fakeElement, fakeElement,
    { new: (state) => fakeElement().id("editor").child(state.value()) }, Buffer, { markdown: (id, value) => fakeElement().id(id).child(value) },
    { vertical: () => fakeElement() }, () => fakeElement(), InputState, fakeElement, { unlink: async () => {} },
    () => props, (key) => values.get(key), (key, value) => values.set(key, value), exec, () => {}, () => {}, () => [], () => "/tmp/herdr",
    readTextFile, writeTextFile, async () => new Promise(() => {}), () => theme, () => ({ font_family: "mono", ui_font: "sans" }), () => checking,
    () => {}, () => [], paneList, focusedPane,
    "ide.fs", "ide.editor.cmd", "ide.filetabs", "ide.dirty", "ide.goto", "ide.cursor", "ide.reveal", currentSpace,
    () => ({ path: props.root ?? "/repo" }), (root, path) => path.slice((root ?? "/repo").length + 1), (what) => values.set("ide.open", { space: props.space ?? "space-1", ...what }), () => {}, () => "#fff", resolveLink, findHeading, {}, () => [],
  );
  const source = await readFile(new URL("../mods/wb-file-preview/main.js", import.meta.url), "utf8");
  const code = source.replace(/^import .*;\s*$/gm, "").replace("export default class FilePreview", "class FilePreview");
  const FilePreview = new Function(
    "IdeEditor", "div", "props", "checking", "panes", "focused", "theme", "openInEditor", "project", "relTo", "activeSpace", "resolveLink",
    "openHtmlPreview", "openInDefaultBrowser", "openOverlay", "prepareMarkdown", "markdownBody", "hasMarkdownImages",
    `${code}\nreturn FilePreview;`,
  )(
    IdeEditor, fakeElement, () => props, () => checking, paneList, focusedPane, () => theme,
    (what) => values.set("ide.open", { space: props.space ?? "space-1", ...what }),
    () => ({ path: props.root ?? "/repo" }), (root, path) => path.slice((root ?? "/repo").length + 1), currentSpace, resolveLink,
    openHtmlPreview, openInDefaultBrowser, openOverlay, prepareMarkdown, markdownBody, hasMarkdownImages,
  );
  return { FilePreview, IdeEditor, created, tasks, values, cx };
}

const init = (view, context) => view.init(null, context);
const allNodeWithId = (tree, id) => allNodes(tree).find((node) => node._id === id);

test("Markdown starts rendered and Preview/Source keep one EditorState and its undo history", async () => {
  const rendered = [];
  const { FilePreview, IdeEditor, created, cx } = await loadView({
    props: { uid: "md-1", path: "/repo/readme.md", root: "/repo", rel: "readme.md" },
    markdownBody: (args) => { rendered.push(args); return fakeElement().id(args.id).child(args.text); },
  });
  const view = new FilePreview();
  init(view, cx);
  assert.ok(view instanceof IdeEditor);
  view.show(view.b, "# Heading\n\nOriginal");
  view.b.state = "ready";
  const state = view.b.code;

  assert.equal(view.b.mdPreview, true);
  view.body(view.b, theme);
  assert.equal(rendered.at(-1).text, "# Heading\n\nOriginal");

  const sourceButton = allNodeWithId(view.breadcrumb(view.b, theme), "ed-md");
  assert.match(allText(sourceButton), /View Source/);
  sourceButton.onClick(null, cx);
  assert.equal(view.b.mdPreview, false);
  assert.equal(state.focused, true, "View Source returns focus to the same editor state");

  state.set_value("# Heading\n\nEdited but not saved");
  assert.equal(view.b.dirty, true);
  assert.match(allText(view.body(view.b, theme)), /Edited but not saved/);
  view.command("preview", cx);
  view.body(view.b, theme);

  assert.equal(view.b.code, state);
  assert.equal(created.length, 1, "switching modes never constructs another EditorState");
  assert.deepEqual(state.history, ["# Heading\n\nOriginal"], "the existing undo history remains attached to the same state");
  assert.equal(rendered.at(-1).text, "# Heading\n\nEdited but not saved");
  assert.equal(view.b.dirty, true);
});

test("source preference and line jumps switch the same Markdown buffer to editable source", async () => {
  const { FilePreview, created, cx } = await loadView({
    props: { uid: "md-source", path: "/repo/readme.md", root: "/repo", rel: "readme.md", view: "source", line: 2, column: 3 },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "# Heading\nSecond line\nThird");
  view.b.state = "ready";
  const state = view.b.code;
  assert.equal(view.b.mdPreview, false);

  view.tick(cx);

  assert.equal(view.b.mdPreview, false);
  assert.equal(view.b.line, null);
  assert.deepEqual(state.selected_range(), { start: "# Heading\nSe".length, end: "# Heading\nSe".length });
  view.command("preview", cx);
  assert.equal(view.b.mdPreview, true);
  assert.equal(view.b.code, state);
  assert.equal(created.length, 1);
});

test("an incoming GOTO switches a rendered Markdown tab to source and keeps its column", async () => {
  const values = new Map();
  const { FilePreview, created, cx } = await loadView({
    props: { uid: "md-goto", path: "/repo/readme.md", root: "/repo", rel: "readme.md" },
    values,
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "# Heading\nSecond line\nThird");
  view.b.state = "ready";
  const state = view.b.code;
  assert.equal(view.b.mdPreview, true);
  values.set("ide.goto", { uid: "md-goto", line: 2, column: 3, at: "goto-1" });

  view.tick(cx);

  assert.equal(view.b.mdPreview, false);
  assert.equal(view.b.line, null);
  assert.deepEqual(state.selected_range(), { start: "# Heading\nSe".length, end: "# Heading\nSe".length });
  assert.equal(view.b.code, state);
  assert.equal(created.length, 1);
});

test("Find and Replace open source in place and edits appear in the next preview", async () => {
  const { FilePreview, created, cx } = await loadView({
    props: { uid: "md-find", path: "/repo/readme.md", root: "/repo", rel: "readme.md" },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "# Heading\nneedle needle");
  view.b.state = "ready";
  const state = view.b.code;

  view.command("find_replace", cx);
  assert.equal(view.b.mdPreview, false);
  assert.equal(view.find.open, true);
  assert.equal(view.find.replaceOpen, true);
  view.find.input.set_value("needle");
  view.find.replace.set_value("changed");
  view.replaceAll(cx);
  assert.equal(state.value(), "# Heading\nchanged changed");
  view.command("preview", cx);
  assert.match(allText(view.body(view.b, theme)), /# Heading\nchanged changed/);
  assert.equal(view.b.code, state);
  assert.equal(created.length, 1);
});

test("saved drafts, dirty state, save errors, and revert remain on the inherited editor buffer", async () => {
  const { FilePreview, created, cx, tasks } = await loadView({
    props: { uid: "md-draft", path: "/repo/readme.md", root: "/repo", rel: "readme.md" },
    writeTextFile: async () => { throw new Error("disk changed"); },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "disk text", { value: "recovered draft", disk: "old disk" });
  view.b.state = "ready";
  const state = view.b.code;
  assert.equal(state.value(), "recovered draft");
  assert.equal(view.b.dirty, true);
  assert.equal(view.b.changed, true);

  view.command("save", cx);
  const saveTask = tasks.at(-1);
  await saveTask(cx);
  assert.equal(view.b.code, state);
  assert.equal(view.b.dirty, true);
  assert.match(view.b.saveError, /disk changed/);
  view.command("revert", cx);
  assert.equal(view.b.dirty, false);
  assert.equal(state.value(), "old disk");
  assert.equal(created.length, 1);
});

test("HTML stays editable source and its toolbar keeps an explicit default-browser action", async () => {
  const defaultCalls = [];
  const writes = [];
  const { FilePreview, created, cx, tasks } = await loadView({
    props: { uid: "html-1", path: "/repo/index.html", root: "/repo", rel: "index.html" },
    openInDefaultBrowser: async (...args) => { defaultCalls.push(args); return { ok: true }; },
    writeTextFile: async (...args) => { writes.push(args); },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "<main>draft</main>");
  view.b.state = "ready";
  const state = view.b.code;
  state.set_value("<main>unsaved edit</main>");
  const toolbar = view.breadcrumb(view.b, theme);
  const button = allNodeWithId(toolbar, "file-preview-open-default");

  assert.ok(button, "local HTML always has a default-browser toolbar action");
  assert.match(allText(view.body(view.b, theme)), /<main>unsaved edit<\/main>/);
  assert.match(button._props.tooltip?.[0] ?? "", /saved HTML file.*Save first/);
  assert.equal(view.b.code, state);
  assert.equal(defaultCalls.length, 0, "building the toolbar never launches the default browser");
  button.onClick(null, cx);
  await tasks.at(-1)(cx);
  assert.deepEqual(defaultCalls, [["/repo/index.html", null]]);
  assert.deepEqual(writes, [], "opening the saved page never writes the editor buffer");
  assert.equal(view.b.dirty, true);
  assert.equal(created.length, 1);
});

test("local HTML tries Herdr Browser once on open; remote HTML never runs a local browser", async () => {
  const attempts = [];
  const { FilePreview, tasks, cx } = await loadView({
    props: { uid: "html-auto", path: "/repo/index.html", root: "/repo" },
    checking: false,
    openHtmlPreview: async (...args) => { attempts.push(args); return { ok: false, message: "unavailable" }; },
  });
  const view = new FilePreview();
  init(view, cx);
  const auto = tasks.at(-1);
  await auto(cx);
  assert.deepEqual(attempts, [["/repo/index.html", null]]);
  assert.equal(view.herdrBrowserOpened, false);
  assert.equal(allNodeWithId(view.breadcrumb(view.b, theme), "file-preview-refresh-herdr"), undefined);
  assert.ok(allNodeWithId(view.breadcrumb(view.b, theme), "file-preview-open-default"));
  view.tick(cx);
  assert.equal(attempts.length, 1);

  const remoteCalls = [];
  const remote = await loadView({
    props: { uid: "html-remote", path: "/remote/index.html", on: "devbox" },
    checking: false,
    openHtmlPreview: async (...args) => { remoteCalls.push(args); return { ok: false }; },
  });
  init(new remote.FilePreview(), remote.cx);
  assert.deepEqual(remoteCalls, []);
});

test("a successful local Herdr Browser open leaves a refresh action after saving HTML edits", async () => {
  const attempts = [];
  const writes = [];
  const setup = await loadView({
    props: { uid: "html-refresh", path: "/repo/index.html", root: "/repo", rel: "index.html" },
    checking: false,
    openHtmlPreview: async (...args) => { attempts.push(args); return { ok: true }; },
    writeTextFile: async (...args) => { writes.push(args); },
  });
  const view = new setup.FilePreview();
  init(view, setup.cx);
  view.show(view.b, "<main>saved version</main>");
  view.b.state = "ready";
  await setup.tasks.at(-1)(setup.cx);
  assert.equal(view.herdrBrowserOpened, true);

  view.b.code.set_value("<main>updated version</main>");
  const pendingRefresh = allNodeWithId(view.breadcrumb(view.b, theme), "file-preview-refresh-herdr");
  assert.match(pendingRefresh._props.tooltip?.[0] ?? "", /saved HTML file.*Save first/);
  view.command("save", setup.cx);
  await setup.tasks.at(-1)(setup.cx);
  assert.equal(view.b.dirty, false);
  assert.equal(writes.length, 1);
  const refresh = allNodeWithId(view.breadcrumb(view.b, theme), "file-preview-refresh-herdr");
  assert.ok(refresh);
  assert.match(refresh._props.tooltip?.[0] ?? "", /Refresh in Herdr Browser/);

  refresh.onClick(null, setup.cx);
  await setup.tasks.at(-1)(setup.cx);
  assert.deepEqual(attempts, [["/repo/index.html", null], ["/repo/index.html", null]]);
});

test("line, source preference, and restore key suppress automatic HTML browser launch", async () => {
  for (const extra of [{ line: 4 }, { view: "source" }, { restoreKey: "restore-1" }]) {
    const attempts = [];
    const setup = await loadView({
      props: { uid: `html-${Object.keys(extra)[0]}`, path: "/repo/index.html", root: "/repo", ...extra },
      checking: false,
      openHtmlPreview: async (...args) => { attempts.push(args); return { ok: true }; },
    });
    const view = new setup.FilePreview();
    init(view, setup.cx);
    assert.deepEqual(attempts, []);
    assert.equal(setup.tasks.length, 1, "only the inherited command listener is scheduled");
  }
});

test("the preview pane is the editor command target and publishes dirty cursor state", async () => {
  const values = new Map([["ide.filetabs", { target: { tab: "tab-1", space: "space-1" } }]]);
  let focused = "preview-pane";
  const paneList = () => [
    { pane: "preview-pane", mod: "wb-file-preview", tab: "tab-1" },
    { pane: "editor-pane", mod: "ide-editor", tab: "tab-1" },
  ];
  const setup = await loadView({
    props: { uid: "target", pane: "preview-pane", path: "/repo/readme.md", root: "/repo", rel: "readme.md" },
    values,
    paneList,
    focusedPane: () => ({ pane: focused }),
    currentSpace: () => ({ id: "space-1", tabs: [{ id: "tab-1", active: true }] }),
  });
  const view = new setup.FilePreview();
  init(view, setup.cx);
  view.show(view.b, "# Heading");
  view.b.state = "ready";
  assert.equal(view.isTarget(), true);
  view.b.code.set_value("# Changed");
  view.tick(setup.cx);
  assert.equal(values.get("ide.dirty").target, true);
  assert.deepEqual(values.get("ide.cursor"), { uid: "target", line: 1, column: 1 });

  focused = "editor-pane";
  assert.equal(view.isTarget(), false);
});

test("preview preparation runs outside render and uses current Markdown text", async () => {
  const prepared = [];
  const requests = [];
  const { FilePreview, cx, tasks } = await loadView({
    props: { uid: "md-mermaid", path: "/repo/diagram.md", root: "/repo", rel: "diagram.md" },
    prepareMarkdown: async (source, key) => { requests.push({ source, key }); return { source, key }; },
    markdownBody: (args) => { prepared.push(args); return fakeElement().id(args.id).child(args.prepared?.source ?? args.text); },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "# diagram\n\n```mermaid\ngraph TD\n A-->B\n```");
  view.b.state = "ready";
  view.body(view.b, theme);
  assert.deepEqual(requests, [], "rendering does not launch asynchronous diagram work");

  view.tick(cx);
  view.tick(cx);
  await Promise.all(tasks.slice(-1).map((task) => task(cx)));
  view.body(view.b, theme);

  assert.equal(requests.length, 1);
  assert.equal(requests[0].key, "md-mermaid");
  assert.equal(prepared.at(-1).text, view.b.code.value());
  assert.equal(prepared.at(-1).prepared.key, "md-mermaid");
  const taskCount = tasks.length;
  view.command("preview", cx);
  view.command("preview", cx);
  view.body(view.b, theme);
  assert.equal(tasks.length, taskCount, "a completed model is reused when returning to the same source");
  assert.equal(requests.length, 1);
});

test("stale Mermaid preparation cannot replace the model for edited source", async () => {
  const requests = [];
  const resolvers = [];
  const { FilePreview, tasks, cx } = await loadView({
    props: { uid: "md-stale", path: "/repo/diagram.md", root: "/repo", rel: "diagram.md" },
    prepareMarkdown: (source, key) => {
      requests.push({ source, key });
      return new Promise((resolve) => resolvers.push(resolve));
    },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "```mermaid\ngraph TD\n A-->B\n```");
  view.b.state = "ready";
  view.tick(cx);
  const oldTask = tasks.at(-1)(cx);

  view.command("preview", cx);
  view.b.code.set_value("```mermaid\ngraph TD\n A-->C\n```");
  view.command("preview", cx);
  const currentTask = tasks.at(-1)(cx);
  assert.equal(requests.length, 2);

  resolvers[1]({ marker: "current" });
  await currentTask;
  resolvers[0]({ marker: "stale" });
  await oldTask;

  assert.deepEqual(view.markdownPrepared, { marker: "current" });
  assert.equal(view.markdownPreparedSource, "```mermaid\ngraph TD\n A-->C\n```");
});

test("ordinary Markdown avoids rescanning its buffer on every editor tick", async () => {
  const requests = [];
  const { FilePreview, cx } = await loadView({
    props: { uid: "md-plain", path: "/repo/readme.md", root: "/repo", rel: "readme.md" },
    prepareMarkdown: async (...args) => { requests.push(args); return null; },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "# Plain Markdown\n\nNo diagram fence here.");
  view.b.state = "ready";
  view.tick(cx);
  const readsAfterFirstCheck = view.b.code.reads;
  for (let i = 0; i < 10; i++) view.tick(cx);

  assert.equal(view.b.code.reads, readsAfterFirstCheck);
  assert.deepEqual(requests, []);
});

test("Markdown image preparation resolves relative paths inside the current project only", async () => {
  let options;
  const { FilePreview, cx, tasks } = await loadView({
    props: { uid: "md-images", path: "/repo/docs/readme.md", root: "/repo" },
    hasMarkdownImages: () => true,
    prepareMarkdown: async (_source, _key, next) => { options = next; return null; },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "![chart](images/chart.svg)");
  view.b.state = "ready";
  view.tick(cx);
  await tasks.at(-1)(cx);
  assert.equal(options.resolveImage("images/chart.svg"), "/repo/docs/images/chart.svg");
  assert.equal(options.resolveImage("../../../outside.svg"), null);
  assert.equal(options.resolveImage("https://example.test/chart.svg"), null);
});

test("remote Markdown image paths never enter the local image copier", async () => {
  let options;
  const { FilePreview, cx, tasks } = await loadView({
    props: { uid: "md-remote-images", path: "/srv/project/docs/readme.md", root: "/srv/project", on: "ssh://host" },
    hasMarkdownImages: () => true,
    prepareMarkdown: async (_source, _key, next) => { options = next; return null; },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "![chart](images/chart.svg)");
  view.b.state = "ready";
  view.tick(cx);
  await tasks.at(-1)(cx);
  assert.equal(options.projectRoot, null);
  assert.equal(options.resolveImage("images/chart.svg"), null);
});

test("local image previews can open the shared zoom viewer", async () => {
  const opened = [];
  const { FilePreview, cx } = await loadView({ openOverlay: (overlay) => opened.push(overlay) });
  const view = new FilePreview();
  init(view, cx);
  view.b.path = "/repo/assets/diagram.svg";
  view.b.name = "diagram.svg";
  view.b.viewer = "image";
  view.b.on = null;
  view.b.pages = [];
  assert.equal(allNodeWithId(view.breadcrumb(view.b, theme), "file-preview-enlarge"), undefined);
  view.b.pages = [{ src: "data/ide-preview/diagram.svg", w: 640, h: 320 }];
  const button = allNodeWithId(view.breadcrumb(view.b, theme), "file-preview-enlarge");
  assert.ok(button);
  button.onClick({}, cx);
  assert.deepEqual(opened, [{
    mod: "chat", kind: "dialog", width: 0.85, height: 0.85,
    props: { viewer: { path: "data/ide-preview/diagram.svg", w: 640, h: 320 } },
  }]);
});

test("Markdown keeps web and anchor links and sends local file links to the workbench", async () => {
  const values = new Map();
  const openedCommands = [];
  const { FilePreview, cx } = await loadView({
    props: { uid: "md-links", space: "space-2", path: "/repo/docs/readme.md", root: "/repo", rel: "docs/readme.md", on: null },
    values,
    exec: async (...args) => { openedCommands.push(args); return { code: 0 }; },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "# Intro\n\n## Install\n\nRun it.");
  view.b.state = "ready";
  const openedUrls = [];

  view.followLink(view.b, "https://example.com/docs", { open_url: (url) => openedUrls.push(url) });
  view.followLink(view.b, "#install", cx);
  view.followLink(view.b, "../guide.md", cx);

  assert.deepEqual(openedUrls, ["https://example.com/docs"]);
  assert.equal(view.b.sectionAt, "# Intro\n\n".length);
  assert.deepEqual(values.get("ide.open"), {
    space: "space-2", kind: "file", path: "/repo/guide.md", on: null, root: "/repo", rel: "guide.md", preview: true,
  });

  view.followLink(view.b, "./assets/report.pdf", cx);
  assert.deepEqual(values.get("ide.open"), {
    space: "space-2", kind: "file", path: "/repo/docs/assets/report.pdf", on: null, root: "/repo", rel: "docs/assets/report.pdf", preview: true,
  });
  assert.deepEqual(openedCommands, [], "PDF and image links do not launch macOS open");
});

test("remote Markdown file links keep their machine and project root in the preview request", async () => {
  const values = new Map();
  const openedCommands = [];
  const { FilePreview, cx } = await loadView({
    props: { uid: "md-remote-links", space: "space-3", path: "/repo/docs/readme.md", root: "/repo", rel: "docs/readme.md", on: "build-host" },
    values,
    exec: async (...args) => { openedCommands.push(args); return { code: 0 }; },
  });
  const view = new FilePreview();
  init(view, cx);
  view.show(view.b, "# Guide");
  view.b.state = "ready";

  view.followLink(view.b, "../assets/report.pdf", cx);

  assert.deepEqual(values.get("ide.open"), {
    space: "space-3", kind: "file", path: "/repo/assets/report.pdf", on: "build-host", root: "/repo", rel: "assets/report.pdf", preview: true,
  });
  assert.deepEqual(openedCommands, []);
});
