import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadProviderFactories } from "../runtime/herdr-chat/host/providers-loader.js";
import {
  CODEX_REWIND_CONTROL_PREFIX,
  CODEX_REWIND_IMAGE_MARKER,
  CODEX_REWIND_LIST_CONTROL,
  enhanceCodexRewindAdapter,
} from "../runtime/herdr-chat/host/codex-rewind.js";
import { rewindImageDetails, codexRewindTurnId } from "../mods/chat/rewind.js";

function turn(id, text, reply = `reply:${id}`) {
  return {
    id,
    status: "completed",
    items: [
      { type: "userMessage", content: [{ type: "text", text }] },
      { type: "agentMessage", text: reply },
    ],
  };
}

function harness(initialTurns, { busy = false, enhance = true, imageCacheDir } = {}) {
  let turns = [...initialTurns];
  let nextRef = 0;
  const requests = [];
  const prompts = [];
  const adapter = {
    thread: "thread-current",
    threadFile: "/sessions/codex-old.jsonl",
    settings: {
      model: "gpt-5.1-codex",
      modelProvider: "openai",
      effort: "high",
      serviceTier: "fast",
      approvalPolicy: { mode: "on-request" },
      sandboxPolicy: { type: "workspace-write" },
      collaborationMode: "default",
    },
    fresh: false,
    activeTurn: busy ? "turn-active" : null,
    runOpen: busy,
    compacting: null,
    turnsOf: async (threadId) => {
      assert.equal(threadId, adapter.thread);
      return { turns: [...turns], more: false };
    },
    forkPoints: async () => [{ id: "legacy-id", text: "Legacy page" }],
    fork: async (point) => ({ text: `fork:${point}` }),
    prompt: async (prompt) => {
      prompts.push(prompt);
      return { disposition: "started" };
    },
    proc: {
      async request(method, params) {
        requests.push({ method, params });
        if (method === "thread/revert") {
          const index = turns.findIndex((item) => item.id === params.beforeTurnId);
          if (index < 0) throw new Error("Unknown turn");
          turns = turns.slice(0, index);
          return { thread: { id: params.threadId }, turns: [] };
        }
        if (method === "thread/read") return { thread: { id: params.threadId, path: "/sessions/codex-rewound.jsonl" } };
        return {};
      },
    },
    applyThread(result) {
      adapter.thread = result.thread.id;
      adapter.threadFile = result.thread.path;
      adapter.settings = {
        model: result.model,
        modelProvider: result.modelProvider,
        effort: result.reasoningEffort,
        serviceTier: result.serviceTier,
        approvalPolicy: result.approvalPolicy,
        sandboxPolicy: result.sandbox,
        collaborationMode: result.collaborationMode.mode,
      };
    },
    async switchSession(path) {
      requests.push({ method: "switchSession", path });
      adapter.threadFile = path;
    },
  };
  if (enhance) enhanceCodexRewindAdapter(adapter, {
    createRef: () => `opaque-${++nextRef}`,
    ...(imageCacheDir ? { imageCacheDir } : {}),
  });
  return {
    adapter,
    requests,
    prompts,
    currentTurns: () => turns,
    replaceTurns: (value) => { turns = [...value]; },
  };
}

test("rewind listing keeps unique opaque refs bound to their native cutpoint IDs", async () => {
  const turns = Array.from({ length: 201 }, (_, index) => {
    const number = index + 1;
    return turn(`turn-${number}`, number === 2 || number === 4 ? "Continue" : `prompt ${number}`);
  });
  const { adapter } = harness(turns);

  const prepared = await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] });
  const points = (await adapter.forkPoints()).map(({ id, text }) => ({ id, text }));

  assert.equal(prepared.disposition, "handled");
  assert.equal(points.length, 201);
  assert.equal(points[1].text, "Continue");
  assert.equal(points[3].text, "Continue");
  assert.notEqual(points[1].id, "turn-2");
  assert.notEqual(points[1].id, points[3].id);
  assert.equal(points[1].id, "opaque-2~turn-2", "missing native timestamps keep the existing ref shape");
  assert.equal(decodeURIComponent(points[1].id.slice(points[1].id.indexOf("~") + 1)), "turn-2");
  assert.equal(decodeURIComponent(points[3].id.slice(points[3].id.indexOf("~") + 1)), "turn-4");
  assert.ok(points.every((point) => !point.text.includes("reply:")));
});

test("rewind refs carry Codex turn start time in milliseconds without changing the native cutpoint", async () => {
  const selected = turn("turn-2", "selected prompt");
  selected.startedAt = 1_700_000_000.456;
  const { adapter, requests, currentTurns } = harness([turn("turn-1", "first"), selected, turn("turn-3", "later")]);

  await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] });
  const [, point] = await adapter.forkPoints();

  assert.equal(point.id, "opaque-2:1700000000456~turn-2");
  await adapter.prompt({ text: `${CODEX_REWIND_CONTROL_PREFIX}${point.id}`, images: [] });

  assert.deepEqual(requests.filter((request) => request.method === "thread/revert").map(({ params }) => params), [
    { threadId: "thread-current", beforeTurnId: "turn-2" },
  ]);
  assert.deepEqual(currentTurns().map(({ id }) => id), ["turn-1"]);
});

test("rewind listing marks image-bearing user turns for a local re-attach hint", async () => {
  const image = turn("turn-image", "look at this");
  image.items[0].content.push({ type: "image", data: "synthetic" });
  const { adapter } = harness([image]);
  await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] });
  const [point] = await adapter.forkPoints();
  assert.equal(point.text, `look at this${CODEX_REWIND_IMAGE_MARKER}`);
});

test("real localImage turn content stays bound to exact native IDs when equal prompts share a start second", async (t) => {
  const imageCacheDir = await mkdtemp(path.join(os.tmpdir(), "herdr-codex-rewind-images-"));
  t.after(() => rm(imageCacheDir, { recursive: true, force: true }));
  await writeFile(path.join(imageCacheDir, "turn-2.png"), Buffer.from("synthetic png two"));
  await writeFile(path.join(imageCacheDir, "turn-4.png"), Buffer.from("synthetic png four"));
  const turn2 = turn("turn-2", "Continue");
  const turn4 = turn("turn-4", "Continue");
  turn2.startedAt = 1_798_567_679;
  turn4.startedAt = 1_798_567_679;
  turn2.items[0].content.push({ type: "localImage", path: path.join(imageCacheDir, "turn-2.png"), detail: "low" });
  turn4.items[0].content.push({ type: "localImage", path: path.join(imageCacheDir, "turn-4.png"), detail: "high" });
  const { adapter, currentTurns, replaceTurns, requests } = harness([
    turn("turn-1", "first"), turn2, turn("turn-3", "middle"), turn4, turn("turn-5", "later"),
  ], { imageCacheDir });

  await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] });
  const points = (await adapter.forkPoints()).map(({ id, text }) => ({ id, text }));
  assert.equal(points[1].text, `Continue${CODEX_REWIND_IMAGE_MARKER}`);
  assert.equal(points[3].text, `Continue${CODEX_REWIND_IMAGE_MARKER}`);
  assert.equal(points[1].id.slice(0, points[1].id.indexOf("~")), "opaque-2:1798567679000");
  assert.equal(points[3].id.slice(0, points[3].id.indexOf("~")), "opaque-4:1798567679000");
  assert.deepEqual(rewindImageDetails(points[1].id), { imageCount: 1, imageFiles: [{ path: await realpath(path.join(imageCacheDir, "turn-2.png")) }] });
  assert.deepEqual(rewindImageDetails(points[3].id), { imageCount: 1, imageFiles: [{ path: await realpath(path.join(imageCacheDir, "turn-4.png")) }] });
  assert.equal(codexRewindTurnId(points[3].id), "turn-4");

  await adapter.prompt({ text: `${CODEX_REWIND_CONTROL_PREFIX}${points[3].id}`, images: [] });
  assert.deepEqual(currentTurns().map(({ id }) => id), ["turn-1", "turn-2", "turn-3"]);
  assert.deepEqual(requests.filter(({ method }) => method === "thread/revert").map(({ params }) => params.beforeTurnId), ["turn-4"]);

  const changed = turn4;
  changed.items[0].content[1] = { type: "localImage", path: path.join(imageCacheDir, "changed.png"), detail: "high" };
  const stale = harness([turn("turn-1", "first"), turn2, turn("turn-3", "middle"), changed], { imageCacheDir });
  await stale.adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] });
  const stalePoints = await stale.adapter.forkPoints();
  const stalePoint = stalePoints.find((point) => codexRewindTurnId(point.id) === "turn-4");
  const latest = stale.currentTurns();
  latest[3].items[0].content[1].path = path.join(imageCacheDir, "changed-again.png");
  stale.replaceTurns(latest);
  await assert.rejects(stale.adapter.prompt({ text: `${CODEX_REWIND_CONTROL_PREFIX}${stalePoint.id}`, images: [] }), /history changed/i);
  assert.equal(stale.requests.some(({ method }) => method === "thread/revert"), false);
});

test("only native localImage blocks inside the managed cache are offered for restoration", async (t) => {
  const imageCacheDir = await mkdtemp(path.join(os.tmpdir(), "herdr-codex-rewind-cache-"));
  const outsidePath = path.join(os.tmpdir(), `herdr-codex-outside-${Date.now()}.png`);
  t.after(() => Promise.all([
    rm(imageCacheDir, { recursive: true, force: true }), rm(outsidePath, { force: true }),
  ]));
  await writeFile(outsidePath, Buffer.from("outside cache"));
  await symlink(outsidePath, path.join(imageCacheDir, "escape.png"));
  const image = turn("turn-image", "review");
  image.items[0].content.push(
    { type: "localImage", path: "https://example.invalid/image.png", detail: "remote" },
    { type: "localImage", path: "relative/image.png", detail: "relative" },
    { type: "localImage", path: outsidePath, detail: "outside" },
    { type: "localImage", path: path.join(imageCacheDir, "escape.png"), detail: "symlink" },
  );
  const { adapter } = harness([image], { imageCacheDir });
  await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] });
  const [point] = (await adapter.forkPoints()).map(({ id, text }) => ({ id, text }));
  assert.equal(point.text, `review${CODEX_REWIND_IMAGE_MARKER}`);
  assert.deepEqual(rewindImageDetails(point.id), { imageCount: 4, imageFiles: [] });
});

test("a confirmed Codex rewind uses the selected turn itself and verifies the retained history", async () => {
  const { adapter, requests, currentTurns } = harness(Array.from({ length: 6 }, (_, index) => turn(`turn-${index + 1}`, `prompt ${index + 1}`)));
  await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] });
  const points = await adapter.forkPoints();

  const result = await adapter.prompt({ text: `${CODEX_REWIND_CONTROL_PREFIX}${points[3].id}`, images: [] });

  assert.equal(result.disposition, "handled");
  assert.deepEqual(requests.filter((request) => request.method === "thread/revert").map(({ params }) => params), [
    { threadId: "thread-current", beforeTurnId: "turn-4" },
  ]);
  assert.deepEqual(currentTurns().map(({ id }) => id), ["turn-1", "turn-2", "turn-3"]);
  assert.equal(adapter.threadFile, "/sessions/codex-rewound.jsonl");
  assert.deepEqual(adapter.settings, {
    model: "gpt-5.1-codex",
    modelProvider: "openai",
    effort: "high",
    serviceTier: "fast",
    approvalPolicy: { mode: "on-request" },
    sandboxPolicy: { type: "workspace-write" },
    collaborationMode: "default",
  });
  await adapter.switchSession("/sessions/codex-old.jsonl");
  assert.equal(requests.at(-1).path, "/sessions/codex-rewound.jsonl");
});

test("a stale rewind ref fails closed when the Codex thread has changed", async () => {
  const { adapter, requests, prompts } = harness([turn("turn-1", "first"), turn("turn-2", "second")]);
  await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] });
  const [point] = await adapter.forkPoints();
  adapter.thread = "thread-other";

  await assert.rejects(
    adapter.prompt({ text: `${CODEX_REWIND_CONTROL_PREFIX}${point.id}`, images: [] }),
    /session changed/i,
  );
  assert.equal(requests.some((request) => request.method === "thread/revert"), false);
  assert.equal(prompts.length, 0);
});

test("a turn changed after selection fails closed without issuing a rewind", async () => {
  const { adapter, requests, currentTurns, replaceTurns } = harness([turn("turn-1", "first"), turn("turn-2", "second")]);
  await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] });
  const [point] = await adapter.forkPoints();
  replaceTurns([...currentTurns(), turn("turn-3", "new latest")]);

  await assert.rejects(
    adapter.prompt({ text: `${CODEX_REWIND_CONTROL_PREFIX}${point.id}`, images: [] }),
    /history changed/i,
  );
  assert.equal(requests.some((request) => request.method === "thread/revert"), false);
});

test("ordinary and forged control text never gain rewind authority", async () => {
  const { adapter, requests, prompts } = harness([turn("turn-1", "first")]);

  assert.deepEqual(await adapter.prompt({ text: "ordinary message", images: [] }), { disposition: "started" });
  await assert.rejects(adapter.prompt({ text: `${CODEX_REWIND_CONTROL_PREFIX}unknown`, images: [] }), /invalid or expired/i);
  await assert.rejects(adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: ["image.png"] }), /control message/i);
  assert.equal(prompts.length, 1);
  assert.equal(requests.some((request) => request.method === "thread/revert"), false);
});

test("busy Codex rejects rewind control without interrupting its active turn", async () => {
  const { adapter, requests, prompts } = harness([turn("turn-1", "first")], { busy: true });

  await assert.rejects(adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] }), /wait until.*done/i);
  assert.equal(prompts.length, 0);
  assert.equal(requests.some((request) => request.method === "thread/revert"), false);
  assert.equal(adapter.activeTurn, "turn-active");
});

test("the Host working phase alone does not reject a prompt admitted while idle", async () => {
  const { adapter } = harness([turn("turn-1", "first")]);
  adapter.host = { working: true };

  const result = await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [], busy: false });

  assert.equal(result.disposition, "handled");
});

test("the registered Codex factory installs rewind handling on its native adapter", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-codex-rewind-loader-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const native = harness([turn("turn-1", "first"), turn("turn-2", "second")], { enhance: false }).adapter;
  const providers = await loadProviderFactories({
    appHome,
    nativeHooks: { codex: { create: () => native, tuiSession: () => ({}) } },
  });

  const adapter = providers.codex.create({ cwd: "/synthetic", args: [] });
  assert.equal(adapter.herdrCodexRewind, true);
  assert.equal((await adapter.prompt({ text: CODEX_REWIND_LIST_CONTROL, images: [] })).disposition, "handled");
  assert.equal((await adapter.forkPoints()).length, 2);
});
