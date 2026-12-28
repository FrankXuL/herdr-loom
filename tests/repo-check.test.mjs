import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkAvoidIdentifiers,
  checkGpuiFile,
  checkTestFilenames,
  modsToCheck,
  parseAvoidTerms,
  runStaticChecks,
} from "../scripts/check.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("parseAvoidTerms extracts every _Avoid_ term from GLOSSARY.md", async () => {
  const glossary = await readFile(path.join(ROOT, "GLOSSARY.md"), "utf8");
  const terms = parseAvoidTerms(glossary);
  for (const expected of ["thread", "main agent", "sub-session", "subtask", "delegation card", "harness", "sub-agent"]) {
    assert.ok(terms.includes(expected), `expected _Avoid_ term "${expected}"`);
  }
});

test("checkTestFilenames rejects forbidden glossary terms and accepts canonical test names", () => {
  const avoid = ["harness", "sub-session", "subtask", "worker chat"];
  const bad = checkTestFilenames(["autonomous-harness.mjs", "helpers/cards-harness.mjs", "sub-session.test.mjs", "worker-chat.test.mjs"], avoid);
  assert.equal(bad.length, 4);
  const good = checkTestFilenames(["autonomous-test-fixture.mjs", "helpers/chat-cards-fixture.mjs", "chat-delegation-controller.test.mjs"], avoid);
  assert.deepEqual(good, []);
});

test("checkAvoidIdentifiers flags forbidden glossary terms in DOM IDs and declarations while allowing canonical and protocol names", async () => {
  const glossary = await readFile(path.join(ROOT, "GLOSSARY.md"), "utf8");
  const avoid = parseAvoidTerms(glossary);

  const violations = checkAvoidIdentifiers("mods/chat/sample.js", `
    const subSession = 1;
    function renderThread() {
      return div().id("delegation-card-1").child(div().id(\`thread-row-\${subSession}\`));
    }
    class HarnessRunner {}
    const groupRoom = "x";
  `, avoid);
  assert.equal(violations.length, 6);
  assert.ok(violations.some((msg) => msg.includes('identifier "subSession"')));
  assert.ok(violations.some((msg) => msg.includes('identifier "renderThread"')));
  assert.ok(violations.some((msg) => msg.includes('element id "delegation-card-1"')));
  assert.ok(violations.some((msg) => msg.includes('element id "thread-row-"')));
  assert.ok(violations.some((msg) => msg.includes('identifier "HarnessRunner"')));
  assert.ok(violations.some((msg) => msg.includes('identifier "groupRoom"')));

  const clean = checkAvoidIdentifiers("mods/chat/sample.js", `
    // comments may mention thread or delegation card without failing
    const room = 24;
    const dispatch = () => {};
    const delegatedSession = { id: "s-1" };
    const receiverThreadIds = args?.receiverThreadIds ?? [];
    function renderDelegationReply(run) {
      return div().id(\`delegation-bubble-\${run.id}\`);
    }
  `, avoid);
  assert.deepEqual(clean, []);
});

test("modsToCheck always includes mods/chat plus changed non-ide mods only", () => {
  const existing = ["mods/chat", "mods/new-chat", "mods/wb-search", "mods/wb-file-preview", "mods/ide-editor"];
  assert.deepEqual(
    modsToCheck(["README.md", "mods/ide-editor/main.js"], existing),
    ["mods/chat", "mods/wb-file-preview"],
  );
  assert.deepEqual(
    modsToCheck(["mods/wb-search/indexer.mjs", "mods/new-chat/main.js", "mods/wb-search/main.js", "mods/ide-editor/main.js"], existing),
    ["mods/chat", "mods/new-chat", "mods/wb-file-preview", "mods/wb-search"],
  );
  assert.deepEqual(
    modsToCheck(["mods/wb-file-preview/main.js"], existing),
    ["mods/chat", "mods/wb-file-preview"],
  );
  assert.deepEqual(
    modsToCheck(["mods/deleted-mod/main.js"], existing),
    ["mods/chat"],
  );
});

test("modsToCheck validates file preview when its editor, renderer, or assembler changes", () => {
  const existing = ["mods/chat", "mods/ide-editor", "mods/wb-file-preview"];
  for (const changed of [
    "mods/ide-editor/main.js",
    "runtime/mermaid/render.mjs",
    "scripts/assemble-file-preview.mjs",
  ]) {
    assert.deepEqual(
      modsToCheck([changed], existing),
      ["mods/chat", "mods/wb-file-preview"],
      `${changed} validates the assembled wb-file-preview dependency without checking ide-editor separately`,
    );
  }
});

test("checkGpuiFile flags ScrollHandle allocation inside render() and async GPUI event handlers", () => {
  const renderViolation = checkGpuiFile("mods/example/main.js", `
    export default class Example extends View {
      render(cx) {
        const s = ScrollHandle.new();
        return div().child("hi");
      }
    }
  `);
  assert.equal(renderViolation.length, 1);
  assert.match(renderViolation[0], /ScrollHandle inside render/);

  const virtualListViolation = checkGpuiFile("mods/example/main.js", `
    export default class Example extends View {
      render() {
        const s = VirtualListScrollHandle.new();
        return div();
      }
    }
  `);
  assert.equal(virtualListViolation.length, 1);

  const validInit = checkGpuiFile("mods/example/main.js", `
    export default class Example extends View {
      init() { this.scroll = ScrollHandle.new(); }
      render() { return div().child("ScrollHandle.new()"); }
    }
  `);
  assert.deepEqual(validInit, []);

  const secondaryRenderViolation = checkGpuiFile("mods/example/main.js", `
    export default class Example extends View {
      render() { return div(); }
      renderChat(cx) { const s = ScrollHandle.new(); return div(); }
    }
  `);
  assert.equal(secondaryRenderViolation.length, 1);
  assert.match(secondaryRenderViolation[0], /inside renderChat\(\)/);

  const asyncClick = checkGpuiFile("mods/example/main.js", `
    div().on_click(async (_e, cx) => { await something(); cx.notify(); });
  `);
  assert.equal(asyncClick.length, 1);
  assert.match(asyncClick[0], /on_click/);
});

test("checkGpuiFile flags async control/clientCommand targets in mods/chat/main.js while allowing cx.spawn()", () => {
  const badChat = checkGpuiFile("mods/chat/main.js", `
    export default class HerdrChat extends View {
      clientCommand(name, rest, cx) {
        if (name === "auto") return this.toggleAuto(true, cx);
      }
      control(name, cx) {
        if (name === "chip:auto") return this.toggleAuto(true, cx);
      }
      async toggleAuto(on, cx) {
        await Promise.resolve();
        cx.notify();
      }
    }
  `);
  assert.equal(badChat.length, 2);
  assert.match(badChat[0], /toggleAuto/);

  const goodChat = checkGpuiFile("mods/chat/main.js", `
    export default class HerdrChat extends View {
      control(name, cx) {
        if (name === "chip:auto") return this.toggleAuto(true, cx);
      }
      toggleAuto(on, cx) {
        cx.spawn(async (cx) => {
          await Promise.resolve();
          cx.notify();
        });
      }
    }
  `);
  assert.deepEqual(goodChat, []);
});

test("runStaticChecks passes on the current repository", () => {
  const result = runStaticChecks({ root: ROOT });
  assert.deepEqual(result, { ok: true, failures: [] });
});
