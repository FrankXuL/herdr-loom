import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkGpuiFile,
  checkTestFilenames,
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
  const bad = checkTestFilenames(["autonomous-harness.mjs", "sub-session.test.mjs", "worker-chat.test.mjs"], avoid);
  assert.equal(bad.length, 3);
  const good = checkTestFilenames(["autonomous-test-fixture.mjs", "chat-delegation-controller.test.mjs"], avoid);
  assert.deepEqual(good, []);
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
