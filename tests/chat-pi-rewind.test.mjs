import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadProviderFactories } from "../runtime/herdr-chat/host/providers-loader.js";
import {
  PI_REWIND_CONTROL_PREFIX,
  PI_REWIND_IMAGE_MARKER,
  PI_REWIND_LIST_CONTROL,
  enhancePiRewindAdapter,
} from "../runtime/herdr-chat/host/pi-rewind.js";
import registerPiRewindExtension from "../runtime/herdr-chat/host/pi-rewind-extension.mjs";
import { rewindImageDetails } from "../mods/chat/rewind.js";

function entry(id, parentId, role, text) {
  return {
    type: "message",
    id,
    parentId,
    message: { role, content: [{ type: "text", text }] },
  };
}

function activeIds(entries) {
  const byId = new Map(entries.filter((item) => typeof item.id === "string").map((item) => [item.id, item]));
  const result = [];
  let currentId = [...byId.keys()].at(-1);
  while (currentId) {
    result.push(currentId);
    currentId = byId.get(currentId)?.parentId ?? null;
  }
  return result.reverse();
}

function harness({
  entries,
  forkMessages,
  sessionFile = "/synthetic/pi.jsonl",
  onInternalPrompt = null,
  rewindCommand = "herdr-pi-rewind-00000000000000000000000000000001",
  enhance = true,
  imageCacheDir,
  temporaryImageTtlMs,
} = {}) {
  const requests = [];
  let nextRef = 0;
  let sessionEntries = [...entries];
  const proc = {
    async request(method, params = {}) {
      requests.push({ method, params });
      if (method === "get_state") return { sessionFile };
      if (method === "get_entries") return { entries: sessionEntries };
      if (method === "get_fork_messages") return { messages: forkMessages };
      if (method === "get_commands") return { commands: rewindCommand ? [{ name: rewindCommand }, { name: "help" }] : [{ name: "help" }] };
      if (method === "prompt") {
        await onInternalPrompt?.(params, sessionEntries, (next) => { sessionEntries = next; });
        return { success: true };
      }
      return {};
    },
  };
  const adapter = {
    opts: { command: "pi", cwd: "/synthetic", args: [] },
    capabilities: { fork: true },
    proc: null,
    async prompt(prompt) {
      requests.push({ method: "ordinary_prompt", params: prompt });
      return { disposition: "started" };
    },
    async forkPoints() {
      return forkMessages.map((message) => ({ id: message.entryId, text: message.text }));
    },
    async fork(point) {
      requests.push({ method: "fork", params: { point } });
      return { text: point };
    },
    async switchSession(path) {
      requests.push({ method: "switch_session", params: { path } });
      return { path };
    },
    async start() {
      requests.push({ method: "start" });
      adapter.proc = proc;
      return { streaming: false, hasHistory: sessionEntries.length > 1 };
    },
    async commands() {
      return [{ name: rewindCommand ?? "", description: "internal" }, { name: "help", description: "Help" }];
    },
  };
  if (enhance) enhancePiRewindAdapter(adapter, {
    createRef: () => String(++nextRef).padStart(32, "0"),
    ...(imageCacheDir ? { imageCacheDir } : {}),
    ...(temporaryImageTtlMs ? { temporaryImageTtlMs } : {}),
  });
  return { adapter, requests, entries: () => sessionEntries, replaceEntries: (next) => { sessionEntries = [...next]; } };
}

test("Pi rewind candidates include only user entries on the current persisted path", async () => {
  const firstUser = entry("user-1", "session-1", "user", "Continue");
  firstUser.message.timestamp = 1_760_000_123_456;
  const entries = [
    { type: "session", id: "session-1", parentId: null },
    firstUser,
    entry("assistant-1", "user-1", "assistant", "reply one"),
    entry("user-2", "assistant-1", "user", "Continue"),
    entry("assistant-2", "user-2", "assistant", "reply two"),
    entry("user-3", "assistant-2", "user", "removed prompt"),
    entry("assistant-3", "user-3", "assistant", "removed reply"),
    {
      type: "custom",
      id: "rewind-marker-1",
      parentId: "assistant-1",
      customType: "herdr-pi-rewind",
      data: { operationId: "prior-op", targetId: "user-2" },
    },
  ];
  const forkMessages = [
    { entryId: "user-1", text: "Continue" },
    { entryId: "user-2", text: "Continue" },
    { entryId: "user-3", text: "removed prompt" },
  ];
  const { adapter } = harness({ entries, forkMessages });

  await adapter.start();
  const prepared = await adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] });
  const points = await adapter.forkPoints();

  assert.equal(prepared.disposition, "handled");
  assert.deepEqual(points.map((point) => point.text), ["Continue"]);
  assert.equal(points[0].id, "00000000000000000000000000000001:1760000123456~user-1");
});

test("repeated Pi inputs keep distinct native refs and image-bearing entries carry a local reattach hint", async () => {
  const imageEntry = entry("user-2", "assistant-1", "user", "Continue");
  imageEntry.message.content.push({ type: "image", data: "synthetic-image" });
  const { adapter } = harness({
    entries: [
      { type: "session", id: "session-1", parentId: null },
      entry("user-1", "session-1", "user", "Continue"),
      entry("assistant-1", "user-1", "assistant", "reply one"),
      imageEntry,
      entry("assistant-2", "user-2", "assistant", "reply two"),
    ],
    forkMessages: [
      { entryId: "user-2", text: "Continue" },
      { entryId: "user-1", text: "Continue" },
    ],
  });

  await adapter.start();
  await adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] });
  const points = await adapter.forkPoints();

  assert.equal(points.length, 2);
  assert.notEqual(points[0].id, points[1].id);
  assert.equal(points[0].id, "00000000000000000000000000000001~user-2#1:%5B%5D");
  assert.equal(points[1].id, "00000000000000000000000000000002~user-1");
  assert.equal(points[0].text, `Continue${PI_REWIND_IMAGE_MARKER}`);
});

test("Pi materializes only the confirmed native image after verifying its exact entry", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "herdr-pi-rewind-images-"));
  const imageCacheDir = path.join(tempRoot, "cache");
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const png = Buffer.from("synthetic verified Pi image");
  const imageContent = (data) => [{ type: "text", text: "inspect" }, { type: "image", data: data.toString("base64"), mimeType: "image/png" }];
  const user1 = entry("user-1", "session-1", "user", "kept image");
  user1.message.content = imageContent(Buffer.from("kept image bytes"));
  const user2 = entry("user-2", "assistant-1", "user", "Continue");
  user2.message.content = imageContent(png);
  user2.message.content.push({ type: "image", data: "not-base64!", mimeType: "image/png" });
  const { adapter } = harness({
    entries: [
      { type: "session", id: "session-1", parentId: null },
      user1,
      entry("assistant-1", "user-1", "assistant", "reply one"),
      user2,
      entry("assistant-2", "user-2", "assistant", "reply two"),
    ],
    forkMessages: [{ entryId: "user-2", text: "Continue" }, { entryId: "user-1", text: "kept image" }],
    imageCacheDir,
    temporaryImageTtlMs: 50,
    onInternalPrompt: async ({ message }, liveEntries) => {
      const match = /^\/herdr-pi-rewind-[a-f\d]{32} ([^ ]+) ([^ ]+)$/iu.exec(message);
      assert.ok(match);
      const operationId = decodeURIComponent(match[1]);
      const targetId = decodeURIComponent(match[2]);
      const target = liveEntries.find((item) => item.id === targetId);
      liveEntries.push({ type: "custom", id: `marker-${operationId}`, parentId: target.parentId,
        customType: "herdr-pi-rewind", data: { operationId, targetId } });
    },
  });

  await adapter.start();
  await adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] });
  const points = await adapter.forkPoints();
  const selected = points.find((point) => decodeURIComponent(point.id.slice(point.id.indexOf("~") + 1).split("#")[0]) === "user-2");
  const unselected = points.find((point) => decodeURIComponent(point.id.slice(point.id.indexOf("~") + 1).split("#")[0]) === "user-1");
  const selectedFile = rewindImageDetails(selected.id).imageFiles[0].path;
  const unselectedFile = rewindImageDetails(unselected.id).imageFiles[0].path;
  assert.equal(rewindImageDetails(selected.id).imageCount, 2);
  assert.equal(rewindImageDetails(selected.id).imageFiles.length, 1, "only the decodable embedded block gets a temporary path");
  assert.equal(existsSync(selectedFile), false, "listing allocates only an opaque path and writes no image file");
  assert.equal(existsSync(imageCacheDir), false, "listing does not create a cache directory");
  assert.equal(existsSync(unselectedFile), false);

  await adapter.prompt({ text: `${PI_REWIND_CONTROL_PREFIX}${selected.id}`, images: [] });
  assert.equal(existsSync(selectedFile), true);
  assert.equal(existsSync(unselectedFile), false, "unselected native images are never materialized");
  assert.deepEqual(await readFile(selectedFile), png);
  assert.equal(statSync(imageCacheDir).mode & 0o777, 0o700);
  assert.equal(statSync(selectedFile).mode & 0o777, 0o600);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(existsSync(selectedFile), false, "the unreferenced local copy is removed by its short timer");
});

test("Pi rewind without an embedded image never touches the temporary image cache", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "herdr-pi-rewind-empty-"));
  const imageCacheDir = path.join(tempRoot, "cache");
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const { adapter } = harness({
    entries: [
      { type: "session", id: "session-1", parentId: null },
      entry("user-1", "session-1", "user", "text only"),
      entry("assistant-1", "user-1", "assistant", "reply"),
    ],
    forkMessages: [{ entryId: "user-1", text: "text only" }],
    imageCacheDir,
    onInternalPrompt: async ({ message }, liveEntries) => {
      const [, operationId, targetId] = /^\/herdr-pi-rewind-[a-f\d]{32} ([^ ]+) ([^ ]+)$/iu.exec(message);
      const target = liveEntries.find((item) => item.id === decodeURIComponent(targetId));
      liveEntries.push({ type: "custom", id: `marker-${operationId}`, parentId: target.parentId,
        customType: "herdr-pi-rewind", data: { operationId, targetId: target.id } });
    },
  });

  await adapter.start();
  await adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] });
  const [point] = await adapter.forkPoints();
  assert.equal(rewindImageDetails(point.id), null);
  assert.equal(existsSync(imageCacheDir), false);
  await adapter.prompt({ text: `${PI_REWIND_CONTROL_PREFIX}${point.id}`, images: [] });
  assert.equal(existsSync(imageCacheDir), false);
});

test("a confirmed Pi rewind navigates to the selected input and verifies its persisted active path", async () => {
  const entries = [{ type: "session", id: "session-1", parentId: null }];
  const forkMessages = [];
  let parentId = "session-1";
  for (let round = 1; round <= 6; round += 1) {
    const userId = `user-${round}`;
    const assistantId = `assistant-${round}`;
    const text = round === 2 || round === 4 ? "Continue" : `prompt ${round}`;
    entries.push(entry(userId, parentId, "user", text));
    entries.push(entry(assistantId, userId, "assistant", `reply ${round}`));
    forkMessages.push({ entryId: userId, text });
    parentId = assistantId;
  }
  forkMessages.reverse();
  const originalIds = entries.map((item) => item.id);
  const { adapter, requests, entries: currentEntries } = harness({
    entries,
    forkMessages,
    onInternalPrompt: async ({ message }, liveEntries) => {
      const match = /^\/herdr-pi-rewind-[a-f\d]{32} ([^ ]+) ([^ ]+)$/iu.exec(message);
      assert.ok(match, "Pi should receive only the adapter's private extension command");
      const operationId = decodeURIComponent(match[1]);
      const targetId = decodeURIComponent(match[2]);
      const target = liveEntries.find((item) => item.id === targetId);
      assert.ok(target, "the selected native entry should exist in the session tree");
      liveEntries.push({
        type: "custom",
        id: `marker-${operationId}`,
        parentId: target.parentId,
        customType: "herdr-pi-rewind",
        data: { version: 1, operationId, targetId },
      });
    },
  });

  await adapter.start();
  await adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] });
  const points = await adapter.forkPoints();
  const result = await adapter.prompt({ text: `${PI_REWIND_CONTROL_PREFIX}${points[2].id}`, images: [] });

  assert.equal(result.disposition, "handled");
  assert.equal(currentEntries().at(-1).customType, "herdr-pi-rewind");
  assert.deepEqual(currentEntries().slice(0, 13).map((item) => item.id), originalIds.slice(0, 13));
  assert.deepEqual(requests.filter((request) => request.method === "ordinary_prompt"), []);
  assert.equal(requests.filter((request) => request.method === "prompt").length, 1);
  await adapter.switchSession("/synthetic/pi.jsonl");
  assert.equal(requests.filter((request) => request.method === "switch_session").length, 1);
  await assert.rejects(adapter.prompt({ text: `${PI_REWIND_CONTROL_PREFIX}${points[2].id}`, images: [] }), /invalid or expired/i);
  assert.equal(requests.filter((request) => request.method === "prompt").length, 1);
});

test("Pi keeps the exact first and last cutpoints on the native session path", async () => {
  for (const targetRound of [1, 6]) {
    const entries = [{ type: "session", id: "session-1", parentId: null }];
    const forkMessages = [];
    let parentId = "session-1";
    for (let round = 1; round <= 6; round += 1) {
      const userId = `user-${round}`;
      const assistantId = `assistant-${round}`;
      entries.push(entry(userId, parentId, "user", `prompt ${round}`));
      entries.push(entry(assistantId, userId, "assistant", `reply ${round}`));
      forkMessages.push({ entryId: userId, text: `prompt ${round}` });
      parentId = assistantId;
    }
    forkMessages.reverse();
    const { adapter, entries: currentEntries } = harness({
      entries,
      forkMessages,
      onInternalPrompt: async ({ message }, liveEntries) => {
        const [, operationId, targetId] = /^\/herdr-pi-rewind-[a-f\d]{32} ([^ ]+) ([^ ]+)$/iu.exec(message);
        const target = liveEntries.find((item) => item.id === decodeURIComponent(targetId));
        liveEntries.push({
          type: "custom",
          id: `marker-${operationId}`,
          parentId: target.parentId,
          customType: "herdr-pi-rewind",
          data: { version: 1, operationId, targetId: target.id },
        });
      },
    });

    await adapter.start();
    await adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] });
    const point = (await adapter.forkPoints()).find((item) => item.id.endsWith(`~user-${targetRound}`));
    assert.ok(point, `user ${targetRound} should have a native candidate`);
    await adapter.prompt({ text: `${PI_REWIND_CONTROL_PREFIX}${point.id}`, images: [] });

    const path = activeIds(currentEntries());
    assert.equal(path.filter((id) => /^user-\d+$/u.test(id)).length, targetRound - 1);
    assert.equal(path.includes(`user-${targetRound}`), false);
  }
});

test("Pi blocks sends after a rewind marker cannot be verified, then recovers on session reload", async () => {
  const { adapter, requests } = harness({
    entries: [
      { type: "session", id: "session-1", parentId: null },
      entry("user-1", "session-1", "user", "first"),
      entry("assistant-1", "user-1", "assistant", "reply"),
    ],
    forkMessages: [{ entryId: "user-1", text: "first" }],
  });

  await adapter.start();
  await adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] });
  const [point] = await adapter.forkPoints();
  await assert.rejects(
    adapter.prompt({ text: `${PI_REWIND_CONTROL_PREFIX}${point.id}`, images: [] }),
    /did not persist the rewind position/i,
  );
  await assert.rejects(adapter.prompt({ text: "correction", images: [] }), /must be reloaded before sending/i);
  assert.equal(requests.filter((request) => request.method === "ordinary_prompt").length, 0);

  await adapter.switchSession("/synthetic/pi.jsonl");
  assert.deepEqual(await adapter.prompt({ text: "correction", images: [] }), { disposition: "started" });
  assert.equal(requests.filter((request) => request.method === "ordinary_prompt").length, 1);
});

test("a Pi path that changes after listing cannot apply the selected cutpoint", async () => {
  const entries = [
    { type: "session", id: "session-1", parentId: null },
    entry("user-1", "session-1", "user", "first"),
    entry("assistant-1", "user-1", "assistant", "reply"),
    entry("user-2", "assistant-1", "user", "second"),
  ];
  const { adapter, requests, entries: currentEntries, replaceEntries } = harness({
    entries,
    forkMessages: [
      { entryId: "user-1", text: "first" },
      { entryId: "user-2", text: "second" },
    ],
  });

  await adapter.start();
  await adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] });
  const [point] = await adapter.forkPoints();
  replaceEntries([...currentEntries(), entry("user-3", "user-2", "user", "new turn")]);

  await assert.rejects(adapter.prompt({ text: `${PI_REWIND_CONTROL_PREFIX}${point.id}`, images: [] }), /history changed/i);
  assert.equal(requests.filter((request) => request.method === "prompt").length, 0);
});

test("the Pi fork path still creates its native fork from the exact selected entry", async () => {
  const entries = [
    { type: "session", id: "session-1", parentId: null },
    entry("user-1", "session-1", "user", "first"),
    entry("assistant-1", "user-1", "assistant", "reply"),
  ];
  const { adapter, requests } = harness({
    entries,
    forkMessages: [{ entryId: "user-1", text: "first" }],
  });

  await adapter.start();
  await adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] });
  const [point] = await adapter.forkPoints();
  const fork = await adapter.fork(point.id);

  assert.deepEqual(fork, { text: "user-1" });
  assert.deepEqual(requests.filter((request) => request.method === "fork"), [{ method: "fork", params: { point: "user-1" } }]);
  assert.equal(requests.filter((request) => request.method === "prompt").length, 0);
});

test("the Pi extension validates active user entries, navigates without summarizing, and appends a private marker", async () => {
  const entries = [
    { type: "session", id: "session-1", parentId: null },
    entry("user-1", "session-1", "user", "first"),
    entry("assistant-1", "user-1", "assistant", "reply one"),
    entry("user-2", "assistant-1", "user", "second"),
    entry("assistant-2", "user-2", "assistant", "reply two"),
  ];
  let command = null;
  let navigation = null;
  const appended = [];
  registerPiRewindExtension({
    registerCommand(name, definition) { command = { name, ...definition }; },
    appendEntry(type, data) {
      const marker = { type: "custom", id: `marker-${data.operationId}`, parentId: "assistant-1", customType: type, data };
      appended.push(marker);
      entries.push(marker);
    },
  });

  assert.match(command.name, /^herdr-pi-rewind-[a-f\d]{32}$/iu);
  const operationId = "11111111111111111111111111111111";
  await command.handler(`${operationId} ${encodeURIComponent("user-2")}`, {
    sessionManager: { getEntries: () => entries },
    async navigateTree(entryId, options) { navigation = { entryId, options }; },
  });

  assert.deepEqual(navigation, { entryId: "user-2", options: { summarize: false } });
  assert.equal(appended.length, 1);
  assert.deepEqual(appended[0].data, { version: 1, operationId, targetId: "user-2" });
  await assert.rejects(command.handler(`${operationId} user-2`, {
    sessionManager: { getEntries: () => entries },
    async navigateTree() { assert.fail("a repeated operation must not navigate"); },
  }), /already used/i);
});

test("the registered Pi factory loads the Loom extension and advertises only its native rewind capability", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-pi-rewind-loader-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const native = harness({
    entries: [{ type: "session", id: "session-1", parentId: null }],
    forkMessages: [],
    enhance: false,
  }).adapter;
  const providers = await loadProviderFactories({
    appHome,
    nativeHooks: { pi: { create: () => native, tuiSession: () => ({}) } },
  });

  const adapter = providers.pi.create({ cwd: "/synthetic", args: [] });
  const extensionIndex = adapter.opts.args.indexOf("--extension");

  assert.equal(adapter.herdrPiRewind, true);
  assert.equal(adapter.capabilities.piRewind, undefined);
  assert.ok(extensionIndex >= 0);
  assert.ok(existsSync(adapter.opts.args[extensionIndex + 1]));
  await adapter.start();
  assert.equal(adapter.capabilities.piRewind, true);
  assert.deepEqual((await adapter.commands()).map((command) => command.name), ["help"]);
});

test("ordinary Pi Chat stays available when its extension is missing and private commands never reach the model", async () => {
  const { adapter, requests } = harness({
    entries: [{ type: "session", id: "session-1", parentId: null }],
    forkMessages: [],
    rewindCommand: null,
  });

  await adapter.start();
  assert.equal(adapter.capabilities.piRewind, undefined);
  assert.deepEqual(await adapter.prompt({ text: "ordinary Pi message", images: [] }), { disposition: "started" });
  await assert.rejects(adapter.prompt({ text: PI_REWIND_LIST_CONTROL, images: [] }), /extension is not loaded/i);
  await assert.rejects(
    adapter.prompt({ text: "/herdr-pi-rewind-00000000000000000000000000000001 arbitrary target", images: [] }),
    /internal to Loom/i,
  );
  await assert.rejects(adapter.prompt({ text: "/herdr-pi-rewind", images: [] }), /internal to Loom/i);
  assert.equal(requests.filter((request) => request.method === "ordinary_prompt").length, 1);
  assert.equal(requests.filter((request) => request.method === "prompt").length, 0);
});
