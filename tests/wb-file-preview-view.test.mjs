import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { findHeading, resolveLink } from "../mods/wb-file-preview/links.js";

async function loadView({ props, shared, setShared, readTextFile, openHtmlPreview, notify } = {}) {
  const source = await readFile(new URL("../mods/wb-file-preview/main.js", import.meta.url), "utf8");
  const code = source.replace(/^import .*;\s*$/gm, "").replace("export default class FilePreview", "class FilePreview");
  return new Function(
    "View", "div", "h_flex", "v_flex", "TextView", "props", "shared", "setShared",
    "readTextFile", "theme", "checking", "notify", "findHeading", "resolveLink",
    "htmlPreview", "openHtmlPreview",
    `${code}\nreturn FilePreview;`,
  )(
    class View {}, () => {}, () => {}, () => {}, {}, props ?? (() => ({})), shared ?? (() => null),
    setShared ?? (() => {}), readTextFile ?? (async () => ""), () => ({}), () => false,
    notify ?? (() => {}), findHeading, resolveLink, () => ({}), openHtmlPreview ?? (async () => ({ ok: true })),
  );
}

test("View Source opens the same path in source mode and identifies only its rendered tab", async () => {
  const values = new Map([[
    "ide.filetabs",
    { preview: { tab: "preview-tab", space: "space-1", view: "rendered", path: "/repo/docs/readme.md", on: null } },
  ]]);
  const FilePreview = await loadView({ shared: (key) => values.get(key), setShared: (key, value) => values.set(key, value) });
  const preview = Object.assign(new FilePreview(), {
    uid: "preview", path: "/repo/docs/readme.md", space: "space-1", on: null, root: "/repo", rel: "docs/readme.md",
  });

  preview.openSource();

  const request = values.get("ide.open");
  assert.deepEqual({ ...request, at: undefined }, {
    space: "space-1", kind: "file", path: "/repo/docs/readme.md", on: null, root: "/repo",
    rel: "docs/readme.md", view: "source", closeAfterOpenTab: "preview-tab", at: undefined,
  });
  assert.match(request.at, /^\d+-/);
});

test("Markdown file reads that return null become a readable error instead of a TextView body", async () => {
  const FilePreview = await loadView({ readTextFile: async () => null });
  const preview = Object.assign(new FilePreview(), {
    path: "/repo/missing.md", on: null, text: "previous body", loading: false, renderVersion: 4,
  });

  await preview.load({ notify() {} });

  assert.equal(preview.text, "previous body");
  assert.equal(preview.renderVersion, 4);
  assert.match(preview.error, /could not read this file/i);
});

test("the preview identifies a dirty source tab for its saved-version notice", async () => {
  const values = new Map([
    ["ide.filetabs", {
      preview: { tab: "preview-tab", space: "space-1", kind: "file", view: "rendered", path: "/repo/readme.md", on: null },
      source: { tab: "source-tab", space: "space-1", kind: "file", view: "source", path: "/repo/readme.md", on: null },
    }],
    ["ide.dirty", { source: true }],
  ]);
  const FilePreview = await loadView({ shared: (key) => values.get(key) });
  const preview = Object.assign(new FilePreview(), {
    uid: "preview", path: "/repo/readme.md", space: "space-1", on: null,
  });

  assert.equal(preview.sourceDirty(), true);
  preview.path = "/repo/other.md";
  assert.equal(preview.sourceDirty(), false);
});

test("Markdown links open web and relative targets and move same-page headings into view", async () => {
  const values = new Map();
  const calls = [];
  const FilePreview = await loadView({ setShared: (key, value) => values.set(key, value), notify: (value) => calls.push(value) });
  const preview = Object.assign(new FilePreview(), {
    uid: "preview", space: "space-1", path: "/repo/docs/readme.md", on: null, root: "/repo",
    text: "# Intro\n\n## Install\n\nRun it.", sectionAt: 0, renderVersion: 2,
  });
  const openedUrls = [];

  preview.followLink("https://example.com/docs", { open_url: (url) => openedUrls.push(url) });
  preview.followLink("#install", { open_url() {}, notify() {} });
  preview.followLink("../guide.md", { open_url() {}, notify() {} });

  assert.deepEqual(openedUrls, ["https://example.com/docs"]);
  assert.equal(preview.sectionAt, "# Intro\n\n".length);
  assert.equal(preview.renderVersion, 3);
  assert.equal(values.get("ide.open").path, "/repo/guide.md");
  assert.equal(values.get("ide.open").preview, true);

  preview.backToTop({ notify() {} });
  assert.equal(preview.sectionAt, 0);
  assert.equal(preview.renderVersion, 4);
});

test("opening remote HTML does not read it on the local machine", async () => {
  const reads = [], opened = [];
  const FilePreview = await loadView({
    props: () => ({ uid: "html-view", path: "/remote/page.html", space: "space-1", on: "devbox" }),
    readTextFile: async (...args) => { reads.push(args); return "<p>remote</p>"; },
    openHtmlPreview: async (...args) => { opened.push(args); return { ok: false, message: "remote unsupported" }; },
  });
  const preview = new FilePreview();
  const tasks = [];
  preview.init(null, { spawn: (task) => tasks.push(task) });
  await tasks[0]({ notify() {} });

  assert.deepEqual(reads, []);
  assert.deepEqual(opened, [["/remote/page.html", "devbox"]]);
  assert.equal(preview.htmlState.browserResult.message, "remote unsupported");
});
