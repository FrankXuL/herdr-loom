import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sourceUrl = new URL("../mods/wb-file-preview/html.js", import.meta.url);

async function loadHtml(overrides = {}) {
  const source = (await readFile(sourceUrl, "utf8"))
    .replace(/^import .*?;\s*$/gm, "")
    .replace(/^export /gm, "");
  const bindings = {
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    ...overrides,
  };
  const names = Object.keys(bindings);
  return new Function(...names, `${source}\nreturn { openHtmlPreview, openInDefaultBrowser };`)(...names.map((name) => bindings[name]));
}

test("opening a local HTML file passes its encoded file URL to Herdr Browser", async () => {
  const calls = [];
  const html = await loadHtml({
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

test("remote and non-absolute HTML paths never run Herdr Browser locally", async () => {
  const calls = [];
  const html = await loadHtml({ exec: async (...args) => { calls.push(args); return { code: 0 }; } });

  assert.equal((await html.openHtmlPreview("/workspace/report.html", "build-host")).ok, false);
  assert.equal((await html.openHtmlPreview("relative/report.html", null)).ok, false);
  assert.deepEqual(calls, []);
});

test("an unavailable Herdr Browser returns a concise result without affecting source mode", async () => {
  const html = await loadHtml({ exec: async () => ({ code: 127, stdout: "", stderr: "command not found" }) });

  assert.deepEqual(await html.openHtmlPreview("/Users/ana/report.html", null), {
    ok: false,
    message: "Herdr Browser could not open this file.",
  });
});

test("the explicit default-browser action uses the registered browser and saved file path", async () => {
  const calls = [];
  const html = await loadHtml({
    exec: async (...args) => {
      calls.push(args);
      return calls.length === 1
        ? { code: 0, stdout: "/Applications/Default Browser.app\n", stderr: "" }
        : { code: 0, stdout: "", stderr: "" };
    },
  });

  const result = await html.openInDefaultBrowser("/Users/ana/Space # 中文/Index?Draft.html", null);

  assert.deepEqual(calls, [
    ["/usr/bin/osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); ObjC.unwrap($.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com")).path)'], { on: null }],
    ["/usr/bin/open", ["-a", "/Applications/Default Browser.app", "file:///Users/ana/Space%20%23%20%E4%B8%AD%E6%96%87/Index%3FDraft.html"], { on: null }],
  ]);
  assert.deepEqual(result, { ok: true, message: "Opened in Default Browser." });
});

test("remote HTML cannot invoke the default browser and a missing handler stays recoverable", async () => {
  const calls = [];
  const html = await loadHtml({
    exec: async (...args) => {
      calls.push(args);
      return { code: 1, stdout: "", stderr: "No handler" };
    },
  });

  assert.equal((await html.openInDefaultBrowser("/workspace/report.html", "devbox")).ok, false);
  assert.deepEqual(await html.openInDefaultBrowser("/Users/ana/report.html", null), {
    ok: false,
    message: "No default browser is set for web pages.",
  });
  assert.equal(calls.length, 1, "the remote request is rejected before any local process is run");
});

test("rejected browser commands are returned as errors instead of losing the source pane", async () => {
  const html = await loadHtml({ exec: async () => { throw new Error("command not found"); } });

  assert.deepEqual(await html.openHtmlPreview("/Users/ana/report.html", null), {
    ok: false,
    message: "Herdr Browser is unavailable.",
  });
  assert.deepEqual(await html.openInDefaultBrowser("/Users/ana/report.html", null), {
    ok: false,
    message: "The default browser could not open this file.",
  });
});
