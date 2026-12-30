import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DelegationController } from "../mods/chat/delegation.js";
import { DelegationSidecar, normalizeSidecar, sidecarFileName } from "../mods/chat/sidecar.js";

const BUILDS = Symbol.for("herdr-chat.builds");
const VIEWS = Symbol.for("herdr-chat.views");

async function coordinator() {
  return import(`../mods/chat/close-coordinator.js?test=${randomUUID()}`);
}

function withBuilds(build, run) {
  const previous = globalThis[BUILDS];
  globalThis[BUILDS] = build;
  return Promise.resolve(run()).finally(() => {
    if (previous === undefined) delete globalThis[BUILDS];
    else globalThis[BUILDS] = previous;
  });
}

test("a Chat view close is kept warm across a mod reload or a replacement view, not a real close", async () => {
  const { registerChatView, unregisterChatView, chatViewReplaced, closeKeepsHosts, CLOSE_GRACE_MS } = await coordinator();
  const oldViews = globalThis[VIEWS];
  globalThis[VIEWS] = new Map();
  try {
    await withBuilds(10, async () => {
      const handle = registerChatView("c-one");
      assert.equal(chatViewReplaced(handle), false);
      assert.equal(await closeKeepsHosts({ sleep: async () => {} }, handle), false, "no reload and no replacement means a real close");

      // Another build loading replaces the old one.
      globalThis[BUILDS] = 11;
      assert.equal(chatViewReplaced(handle), true);
      assert.equal(await closeKeepsHosts(null, handle), true, "no sleep needed once the build has changed");

      // A replacement view of the same Chat taking over during the grace keeps hosts too.
      globalThis[BUILDS] = 10;
      const original = registerChatView("c-two");
      globalThis[VIEWS] = new Map([[handle.token, { chat: "c-one", build: 10 }]]);
      let replacedDuringWait = false;
      const result = await closeKeepsHosts({
        sleep: async (ms) => {
          assert.equal(ms, CLOSE_GRACE_MS);
          registerChatView("c-one");
          replacedDuringWait = true;
        },
      }, handle);
      assert.equal(replacedDuringWait, true);
      assert.equal(result, true, "a replacement view registered during the grace keeps the hosts");
      unregisterChatView(handle);
      assert.equal(chatViewReplaced(original), false);

      // A replaced build's context refuses to sleep: that is itself the reload signal.
      const handle3 = registerChatView("c-three");
      assert.equal(await closeKeepsHosts({ sleep: async () => { throw new Error("stale build"); } }, handle3), true);
    });
  } finally {
    if (oldViews === undefined) delete globalThis[VIEWS];
    else globalThis[VIEWS] = oldViews;
  }
});

function realIo(dir) {
  return {
    read: async (file) => {
      try { return await readFile(file, "utf8"); } catch { return null; }
    },
    write: async (file, text) => {
      await mkdir(dir, { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
  };
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function warmHost(id) {
  return {
    address: `t-${id}`,
    sent: [],
    shuts: 0,
    closes: 0,
    async send(payload) { this.sent.push(payload); return { disposition: "started" }; },
    async stop() {},
    async shutdown() { this.shuts += 1; },
    close() { this.closes += 1; },
  };
}

test("detachForReload keeps Delegated Session hosts warm and a new controller reattaches the active run", async (t) => {
  const dir = await tempDir(t, "herdr-reload-close-");
  const primary = "/native/primary-reload.jsonl";
  const chatId = "c-reload";

  const firstHosts = new Map();
  const firstUpdates = new Map();
  const first = new DelegationController({
    installedProviders: async () => ["codex"],
    now: () => 1000,
    persist: new DelegationSidecar({ chatId, dir, io: realIo(dir) }),
    startHost: async ({ id, onUpdate }) => {
      firstUpdates.set(id, onUpdate);
      const host = warmHost(id);
      firstHosts.set(id, host);
      return host;
    },
  });
  await first.setPrimarySession(primary);
  const run = await first.dispatch({ provider: "codex", text: "Do the work", images: [] });
  firstUpdates.get(run.sessionId)({ sessionFile: `/native/${run.sessionId}.jsonl` }, null);
  await first.persist.flush();

  await first.detachForReload();
  const host = firstHosts.get(run.sessionId);
  assert.equal(host.shuts, 0, "a reload never asks a Delegated Session host to shut down");
  assert.equal(host.closes, 1, "only this build's client disconnects from the warm host");
  assert.equal(first.closed, true);

  const manifestFile = sidecarFileName(chatId, primary);
  const manifest = JSON.parse(await readFile(path.join(dir, manifestFile), "utf8"));
  assert.deepEqual(manifest.sessions.map(({ status, sessionFile }) => ({ status, sessionFile })), [{
    status: "open", sessionFile: `/native/${run.sessionId}.jsonl`,
  }]);
  assert.equal(manifest.runs.at(-1).status, "running", "the active run stays resumable rather than saved as stopped");

  const restored = normalizeSidecar(manifest, { chatId, sessionFile: primary });
  assert.equal(restored.runs.at(-1).interrupted, true, "the next build sees the active run as interrupted");

  const reattached = [];
  const restarted = [];
  const second = new DelegationController({
    installedProviders: async () => ["codex"],
    now: () => 2000,
    persist: new DelegationSidecar({ chatId, dir, io: realIo(dir) }),
    startHost: async (session) => { restarted.push(session); return warmHost(session.id); },
    reattachRun: async ({ id, sessionFile, run: pending, onUpdate }) => {
      reattached.push({ id, sessionFile, status: pending.status, interrupted: pending.interrupted });
      const host = warmHost(id);
      host.address = "t-reattached";
      return host;
    },
  });
  await second.setPrimarySession(primary);
  assert.deepEqual(reattached, [{
    id: run.sessionId,
    sessionFile: `/native/${run.sessionId}.jsonl`,
    status: "stopped",
    interrupted: true,
  }], "the new build reattaches the interrupted active run to its surviving host");
  assert.deepEqual(restarted, [], "reattachment never launches a duplicate host");
  const resumed = second.runs.at(-1);
  assert.equal(resumed.status, "running");
  assert.equal(resumed.terminal, "t-reattached");
  assert.equal(second.sessionState(run.sessionId).terminal, "t-reattached");
  await second.close();
});

test("the Chat view registers a primary view and chooses detachForReload on reload, close() on a real close", async () => {
  const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
  const init = source.slice(source.indexOf("export default class HerdrChat extends View"));
  assert.match(init, /if \(!this\.sub\) this\.viewRegistration = registerChatView\(this\.chat\)/);
  const close = source.match(/\n  close\(cx\) \{([\s\S]*?)\n  \}\n\n  \/\/ ---- a sub-agent's chat/)?.[1] ?? "";
  assert.match(close, /unregisterChatView\(this\.viewRegistration\)/);
  assert.match(close, /if \(await closeKeepsHosts\(cx, this\.viewRegistration\)\) \{[\s\S]*this\.delegation\.detachForReload\(\)/);
  assert.match(close, /return this\.delegation\.close\(\)/);
});
