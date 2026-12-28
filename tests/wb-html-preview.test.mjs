import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { allNodes, allText, fakeElement } from "./helpers/chat-cards-fixture.mjs";

const sourceUrl = new URL("../mods/wb-file-preview/html.js", import.meta.url);

async function loadHtmlPreview(overrides = {}) {
  const source = (await readFile(sourceUrl, "utf8"))
    .replace(/^import .*?;\s*$/gm, "")
    .replace(/^export /gm, "");
  const bindings = {
    div: fakeElement,
    h_flex: fakeElement,
    v_flex: fakeElement,
    theme: () => ({ accent: "#2476d2", background: "#fff", foreground: "#111", border: "#ddd", muted: "#666", dim: "#888", solid: "#2476d2", solid_foreground: "#fff" }),
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    ...overrides,
  };
  const names = Object.keys(bindings);
  return new Function(...names, `${source}\nreturn { openHtmlPreview, htmlPreview };`)(...names.map((name) => bindings[name]));
}

const nodeWithId = (tree, id) => allNodes(tree).find((node) => node._id === id);

test("opening a local HTML file passes its encoded file URL to Herdr Browser", async () => {
  const calls = [];
  const html = await loadHtmlPreview({
    exec: async (...args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  const result = await html.openHtmlPreview("/Users/ana/Space # 中文/Index?100%\\Draft.html", null);

  assert.deepEqual(result, { ok: true, message: "Opened in Herdr Browser." });
  assert.deepEqual(calls, [[
    "herdr-web-browser",
    ["open", "file:///Users/ana/Space%20%23%20%E4%B8%AD%E6%96%87/Index%3F100%25%5CDraft.html", "--show"],
    { on: null },
  ]]);
});

test("a remote HTML path never reaches the local browser command", async () => {
  const calls = [];
  const html = await loadHtmlPreview({
    exec: async (...args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  const result = await html.openHtmlPreview("/workspace/report.html", "build-host");

  assert.equal(result.ok, false);
  assert.deepEqual(calls, []);
});

test("a nonzero Herdr Browser exit gives a concise status and keeps the default-browser action", async () => {
  const html = await loadHtmlPreview({
    exec: async () => ({ code: 127, stdout: "", stderr: "command not found" }),
  });

  const result = await html.openHtmlPreview("/Users/ana/report.html", null);
  const view = html.htmlPreview("/Users/ana/report.html", null, { browserResult: result });

  assert.deepEqual(result, { ok: false, message: "Herdr Browser could not open this file." });
  assert.match(allText(view), /Herdr Browser could not open this file/);
  assert.ok(nodeWithId(view, "html-preview-open-default"));
});

test("a rejected Herdr Browser launch returns a fallback result", async () => {
  const html = await loadHtmlPreview({
    exec: async () => { throw new Error("command not found"); },
  });

  const result = await html.openHtmlPreview("/Users/ana/report.html", null);

  assert.deepEqual(result, { ok: false, message: "Herdr Browser is unavailable." });
});

test("dirty HTML opens in the default browser without saving the source", async () => {
  const calls = [];
  const html = await loadHtmlPreview({
    exec: async (...args) => {
      calls.push(args);
      return calls.length === 1
        ? { code: 0, stdout: "/Applications/Default Browser.app\n", stderr: "" }
        : { code: 0, stdout: "", stderr: "" };
    },
  });
  let work;
  let changes = 0;
  let notifications = 0;
  const state = {
    dirty: true,
    onChange: (result, cx) => {
      changes++;
      state.browserResult = result;
      cx.notify();
    },
  };
  const view = html.htmlPreview("/Users/ana/Space # 中文/Index?Draft.html", null, state);
  const button = nodeWithId(view, "html-preview-open-default");

  assert.match(allText(view), /saved HTML file/i);
  assert.match(allText(view), /Save the source first to include unsaved changes/);
  assert.match(allText(button), /Open in Default Browser/);
  button.onClick(null, {
    spawn: (task) => { work = task({ notify: () => { notifications++; } }); },
  });
  await work;

  assert.deepEqual(calls, [
    ["/usr/bin/osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); ObjC.unwrap($.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com")).path)'], { on: null }],
    ["/usr/bin/open", ["-a", "/Applications/Default Browser.app", "file:///Users/ana/Space%20%23%20%E4%B8%AD%E6%96%87/Index%3FDraft.html"], { on: null }],
  ]);
  assert.deepEqual(state.browserResult, { ok: true, message: "Opened in Default Browser." });
  assert.equal(changes, 1, "the completed browser result is handed back once");
  assert.equal(notifications, 1, "the owner notifies the view once after storing the result");
});

test("a failed default-browser lookup leaves the button available for a successful retry", async () => {
  let lookupCount = 0;
  const html = await loadHtmlPreview({
    exec: async () => {
      lookupCount++;
      if (lookupCount === 1) return { code: 1, stdout: "", stderr: "No handler" };
      if (lookupCount === 2) return { code: 0, stdout: "/Applications/Default Browser.app\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const state = {
    onChange(result, cx) {
      state.browserResult = result;
      cx.notify();
    },
  };
  const click = async (view) => {
    let work;
    nodeWithId(view, "html-preview-open-default").onClick(null, {
      spawn: (task) => { work = task({ notify() {} }); },
    });
    await work;
  };

  await click(html.htmlPreview("/Users/ana/report.html", null, state));
  assert.deepEqual(state.browserResult, { ok: false, message: "No default browser is set for web pages." });
  const retry = html.htmlPreview("/Users/ana/report.html", null, state);
  assert.match(allText(retry), /No default browser is set for web pages/);
  assert.ok(nodeWithId(retry, "html-preview-open-default"), "the action remains available after an error");

  await click(retry);
  assert.deepEqual(state.browserResult, { ok: true, message: "Opened in Default Browser." });
  assert.match(allText(html.htmlPreview("/Users/ana/report.html", null, state)), /Opened in Default Browser/);
});

test("a rejected default-browser launch is reported through the latest browser result", async () => {
  let calls = 0;
  const html = await loadHtmlPreview({
    exec: async () => {
      calls++;
      if (calls === 1) return { code: 0, stdout: "/Applications/Default Browser.app", stderr: "" };
      throw new Error("open failed");
    },
  });
  const state = {
    onChange(result, cx) {
      state.browserResult = result;
      cx.notify();
    },
  };
  let work;
  const view = html.htmlPreview("/Users/ana/report.html", null, state);
  nodeWithId(view, "html-preview-open-default").onClick(null, {
    spawn: (task) => { work = task({ notify() {} }); },
  });
  await work;

  assert.deepEqual(state.browserResult, { ok: false, message: "The default browser could not open this file." });
  assert.match(allText(html.htmlPreview("/Users/ana/report.html", null, state)), /The default browser could not open this file/);
});
