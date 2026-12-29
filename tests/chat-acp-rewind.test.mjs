import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { acpRewindApplyPrefix, acpRewindListControl, enhanceAcpRewindAdapter } from "../runtime/herdr-chat/host/acp-rewind.js";
import { myflickerAcpExtension } from "../runtime/herdr-chat/host/myflicker-acp.js";
import {
  codexRewindTurnId,
  decodeRewindPointText,
  encodeRewindPointText,
  rewindContextPreview,
  rewindDraftScopeKey,
  rewindImageDetails,
  stripRewindContext,
} from "../mods/chat/rewind.js";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { myflickerProjectSlug, myflickerSessionFile } from "../runtime/providers/history-paths.mjs";
import { loadProviderFactories } from "../runtime/herdr-chat/host/providers-loader.js";

const NUL = String.fromCharCode(0);
const LIST = `${NUL}herdr-loom:myflicker-rewind:list:v1`;

function helpers() {
  return { encodeRewindPointText, decodeRewindPointText, rewindContextPreview, stripRewindContext, codexRewindTurnId, rewindDraftScopeKey };
}

function fixtureAdapter(points) {
  const sent = [];
  const events = [];
  const adapter = {
    id: "myflicker",
    sessionId: "source-session",
    nextSessionId: 0,
    opts: { cwd: "/workspace/project" },
    capabilities: { fork: false },
    acpRewind: { async listPoints() { return points; } },
    sessionRef(id) { return `/acp/${id}.jsonl`; },
    async prompt(prompt) { sent.push(prompt); this.emit({ type: "user_message", text: prompt.text }); return { disposition: "started" }; },
    async newSession() {
      this.sessionId = `replacement-session-${++this.nextSessionId}`;
      this.fresh = true;
      this.emit({ type: "session", id: this.sessionId, file: null, name: null });
    },
    async switchSession(ref) { this.sessionId = ref.split("/").at(-1).replace(/\.jsonl$/, ""); },
    emit(event) { events.push(event); },
  };
  return { adapter, sent, events };
}

test("ACP rewind exposes only opaque local paths for selected structured user images", async (t) => {
  const imageA = Buffer.from("image A").toString("base64");
  const imageB = Buffer.from("image B").toString("base64");
  const state = fixtureAdapter([
    { id: "step-1", text: "Continue", reply: "A answer", exact: true, requiresAttachments: true, imageBlocks: [{ type: "image", data: imageA, mimeType: "image/png" }] },
    { id: "step-3", text: "Continue", reply: "B answer", exact: true, requiresAttachments: true, imageBlocks: [{ type: "image", data: imageB, mimeType: "image/png" }] },
  ]);
  enhanceAcpRewindAdapter(state.adapter, { provider: "agy", helpers: helpers() });
  await state.adapter.prompt({ text: acpRewindListControl("agy"), images: [] });
  const points = await state.adapter.forkPoints();
  const details = points.map(({ id }) => rewindImageDetails(id));
  assert.deepEqual(details.map((detail) => detail.imageCount), [1, 1]);
  assert.notEqual(details[0].imageFiles[0].path, details[1].imageFiles[0].path);
  assert.ok(points.every((point) => !point.id.includes(imageA) && !point.id.includes(imageB)));
  assert.ok(points.every((point) => decodeRewindPointText(point.text).requiresAttachments));
  await assert.rejects(readFile(details[1].imageFiles[0].path), { code: "ENOENT" }, "candidate listing never writes image bytes");
});

test("MyFlicker ACP list control returns encoded native point rows without sending a model prompt", async () => {
  const points = [
    { id: "native-user-1", text: "first", reply: "first reply", exact: false, requiresAttachments: false },
    { id: "native-user-2", text: "second", reply: "second reply", exact: false, requiresAttachments: false },
  ];
  const state = fixtureAdapter(points);
  const api = helpers();
  let sequence = 0;
  enhanceAcpRewindAdapter(state.adapter, { provider: "myflicker", helpers: api, createRef: () => `ref${++sequence}` });

  assert.deepEqual(await state.adapter.prompt({ id: "list", text: LIST, images: [] }), { disposition: "handled" });
  const hostPoints = await state.adapter.forkPoints();

  assert.deepEqual(hostPoints.map((point) => point.id), ["ref1~native-user-1", "ref2~native-user-2"]);
  assert.deepEqual(hostPoints.map((point) => api.decodeRewindPointText(point.text)), [
    { encoded: true, text: "first", reply: "first reply", exact: false, requiresAttachments: false },
    { encoded: true, text: "second", reply: "second reply", exact: false, requiresAttachments: false },
  ]);
  assert.deepEqual(state.sent, []);
  assert.equal(state.adapter.capabilities.myflickerRewind, true);
});

test("Host alias routing reloads the replacement from the old ref and overlays its context prefix", async () => {
  const sourceRef = "/acp/source-session.jsonl";
  const replacementRef = "/acp/replacement-session.jsonl";
  const rejectedRef = "/acp/rejected-session.jsonl";
  const sourcePathToLatest = new Map([[sourceRef, replacementRef], [rejectedRef, sourceRef]]);
  const prefix = [
    { id: "before-one", text: "prior request", reply: "prior answer" },
    { id: "before-two", text: "unfinished prior request", reply: "" },
  ];
  const historyByRef = new Map([[replacementRef, [
    { type: "user_message", text: "manual correction", images: 0, source: "composer" },
    { type: "assistant_end", content: [{ type: "text", text: "new answer" }], stopReason: "stop" },
  ]]]);
  const aliases = {
    async load() {},
    resolve(_provider, reference) {
      let current = reference;
      for (let index = 0; index < 5; index += 1) {
        const next = sourcePathToLatest.get(current);
        if (!next || next === current) break;
        current = next;
      }
      return current;
    },
    resolvedHistory(_provider, reference) {
      return this.resolve("myflicker", reference) === replacementRef ? { mode: "context", prefix } : null;
    },
  };
  const calls = [];
  const adapter = {
    id: "myflicker",
    sessionId: null,
    loadedHistory: [],
    opts: { cwd: "/workspace/project" },
    capabilities: { fork: false },
    acpRewind: { async listPoints(sessionId) {
      calls.push(["points", sessionId]);
      return [{ id: "correction-id", text: "manual correction", reply: "new answer", exact: false }];
    } },
    sessionRef(id) { return `/acp/${id}.jsonl`; },
    async start(session) {
      calls.push(["start", session]);
      this.sessionId = "replacement-session";
      this.loadedHistory = historyByRef.get(replacementRef) ?? [];
      return { streaming: false, hasHistory: this.loadedHistory.length > 0 };
    },
    async switchSession(reference) {
      calls.push(["switch", reference]);
      this.sessionId = reference.split("/").at(-1).replace(/\.jsonl$/, "");
      this.loadedHistory = historyByRef.get(reference) ?? [];
    },
    async history() { return this.loadedHistory; },
    sessions: { async list() { return [
      { path: sourceRef, name: "old" },
      { path: replacementRef, name: "replacement" },
      { path: rejectedRef, name: "unverified" },
      { path: "/acp/other-session.jsonl", name: "other" },
    ]; } },
    async prompt() { return { disposition: "started" }; },
    emit() {},
  };
  enhanceAcpRewindAdapter(adapter, { provider: "myflicker", helpers: helpers(), aliasStore: aliases });

  await adapter.start(sourceRef, {});
  assert.deepEqual(calls.find(([kind]) => kind === "start"), ["start", replacementRef]);
  await adapter.switchSession(sourceRef);
  assert.deepEqual(calls.find(([kind]) => kind === "switch"), ["switch", replacementRef]);
  const history = await adapter.history();
  assert.deepEqual(history.filter((event) => event.type === "user_message").map((event) => event.text), ["prior request", "unfinished prior request", "manual correction"]);
  assert.deepEqual(history.filter((event) => event.type === "assistant_end").map((event) => event.content[0].text), ["prior answer", "new answer"]);

  await adapter.prompt({ id: "list", text: LIST, images: [] });
  const rows = await adapter.forkPoints();
  assert.deepEqual(rows.map((row) => decodeRewindPointText(row.text).text), ["prior request", "unfinished prior request", "manual correction"]);
  assert.deepEqual((await adapter.sessions.list()).map((session) => session.path), [replacementRef, "/acp/other-session.jsonl"]);
});

test("a normal message bypasses rewind control and keeps the original ACP prompt", async () => {
  const state = fixtureAdapter([]);
  enhanceAcpRewindAdapter(state.adapter, { provider: "myflicker", helpers: helpers() });
  const prompt = { id: "ordinary", text: "hello", images: [] };

  assert.equal(typeof state.adapter.forkPoints, "function");
  assert.equal(typeof state.adapter.fork, "function", "Host only lists points when both Host methods exist");
  assert.equal(state.adapter.capabilities.fork, false, "the guard does not publish native fork capability");
  await assert.rejects(state.adapter.fork({ id: "ordinary" }), (error) => error.code === "unsupported-cut");
  assert.deepEqual(await state.adapter.prompt(prompt), { disposition: "started" });
  assert.deepEqual(state.sent, [prompt]);
});

test("an existing provider fork method remains intact when ACP rewind adds the Host list guard", async () => {
  const state = fixtureAdapter([]);
  const calls = [];
  state.adapter.fork = async (point) => { calls.push(point); return { text: "provider fork" }; };
  enhanceAcpRewindAdapter(state.adapter, { provider: "myflicker", helpers: helpers() });

  assert.deepEqual(await state.adapter.fork({ id: "existing-point" }), { text: "provider fork" });
  assert.deepEqual(calls, [{ id: "existing-point" }]);
  assert.equal(state.adapter.capabilities.fork, false);
});

test("Agy exact apply revalidates the native list, persists the alias, and consumes its reference once", async () => {
  let points = [
    { id: "assistant-before-one", text: "Continue", reply: "reply one", exact: true, requiresAttachments: true, imageBlocks: [{ type: "image", data: Buffer.from("image A").toString("base64"), mimeType: "image/png" }] },
    { id: "assistant-before-two", text: "Continue", reply: "reply two", exact: true, requiresAttachments: true, imageBlocks: [{ type: "image", data: Buffer.from("image B").toString("base64"), mimeType: "image/png" }] },
  ];
  const state = fixtureAdapter(points);
  state.adapter.id = "agy";
  const calls = [];
  let committed = false;
  state.adapter.acpRewind = {
    async listPoints(sessionId) { calls.push(["list", sessionId]); return points; },
    async applyExact(input) {
      calls.push(["apply", input]);
      return {
        sessionId: "replacement-session",
        sessionRef: "/acp/replacement.jsonl",
        history: [{ id: "assistant-before-one", text: "first", reply: "reply one" }],
        async commit() { committed = true; state.adapter.sessionId = "replacement-session"; },
      };
    },
  };
  const linked = [];
  const aliases = { async load() {}, async link(...args) { linked.push(args); } };
  let sequence = 0;
  enhanceAcpRewindAdapter(state.adapter, { provider: "agy", helpers: helpers(), aliasStore: aliases, createRef: () => `agyref${++sequence}` });

  await state.adapter.prompt({ id: "list", text: acpRewindListControl("agy"), images: [] });
  const listed = await state.adapter.forkPoints();
  const target = listed[1];
  const selectedImage = rewindImageDetails(target.id);
  assert.equal(selectedImage.imageCount, 1);
  await assert.rejects(readFile(selectedImage.imageFiles[0].path), { code: "ENOENT" });
  const result = await state.adapter.prompt({ id: "apply", text: `${acpRewindApplyPrefix("agy")}${target.id}`, images: [] });

  assert.deepEqual(result, { disposition: "handled" });
  assert.equal(committed, true);
  assert.equal(await readFile(selectedImage.imageFiles[0].path, "utf8"), "image B");
  assert.deepEqual(calls.map(([kind]) => kind), ["list", "list", "apply"]);
  assert.deepEqual(calls[2][1], { sourceSessionId: "source-session", pointId: "assistant-before-two" });
  assert.equal(linked.length, 1);
  assert.equal(linked[0][0], "agy");
  assert.equal(linked[0][1], "/acp/source-session.jsonl");
  assert.equal(linked[0][2], "/acp/replacement.jsonl");
  assert.equal(linked[0][3].mode, "exact");
  assert.equal(linked[0][3].sourceId, "source-session");
  assert.equal(linked[0][3].replacementId, "replacement-session");
  assert.deepEqual(linked[0][3].prefix.map((turn) => turn.id), ["assistant-before-one"]);
  assert.deepEqual(state.events.filter((event) => event.type === "session").at(-1), {
    type: "session", id: "replacement-session", file: "/acp/replacement.jsonl", name: null,
  });
  await assert.rejects(state.adapter.prompt({ id: "again", text: `${acpRewindApplyPrefix("agy")}${target.id}`, images: [] }), (error) => error.code === "stale-target");
  assert.equal(calls.filter(([kind]) => kind === "apply").length, 1);
});

test("Agy exact apply rejects a changed history snapshot before asking the provider to fork", async () => {
  let points = [
    { id: "assistant-before-one", text: "first", reply: "reply one", exact: true, requiresAttachments: false },
    { id: "assistant-before-two", text: "second", reply: "reply two", exact: true, requiresAttachments: false },
  ];
  const state = fixtureAdapter(points);
  state.adapter.id = "agy";
  let applyCount = 0;
  state.adapter.acpRewind.applyExact = async () => { applyCount += 1; return {}; };
  const aliases = { async load() {}, async link() { assert.fail("stale apply must not create an alias"); } };
  let sequence = 0;
  enhanceAcpRewindAdapter(state.adapter, { provider: "agy", helpers: helpers(), aliasStore: aliases, createRef: () => `stale${++sequence}` });
  await state.adapter.prompt({ id: "list", text: acpRewindListControl("agy"), images: [] });
  const listed = await state.adapter.forkPoints();
  points.push({ id: "assistant-before-three", text: "third", reply: "reply three", exact: true, requiresAttachments: false });

  await assert.rejects(
    state.adapter.prompt({ id: "stale", text: `${acpRewindApplyPrefix("agy")}${listed[1].id}`, images: [] }),
    (error) => error.code === "stale-target",
  );
  assert.equal(applyCount, 0);
  assert.equal(state.adapter.sessionId, "source-session");
});

test("a failed Agy exact cutpoint gets a fresh context-only reference on the next list", async () => {
  const points = [
    { id: "assistant-before-one", text: "first", reply: "reply one", exact: true, requiresAttachments: false },
    { id: "assistant-before-two", text: "second", reply: "reply two", exact: true, requiresAttachments: false },
  ];
  const state = fixtureAdapter(points);
  state.adapter.id = "agy";
  state.adapter.acpRewind.applyExact = async () => { throw Object.assign(new Error("native fork was rejected"), { code: "unsupported-native-cut" }); };
  const aliases = { async load() {}, async link() { assert.fail("a failed exact fork must not link a replacement"); } };
  let sequence = 0;
  enhanceAcpRewindAdapter(state.adapter, { provider: "agy", helpers: helpers(), aliasStore: aliases, createRef: () => `retry${++sequence}` });
  await state.adapter.prompt({ id: "list-1", text: acpRewindListControl("agy"), images: [] });
  const firstRows = await state.adapter.forkPoints();
  await assert.rejects(
    state.adapter.prompt({ id: "apply-exact", text: `${acpRewindApplyPrefix("agy")}${firstRows[1].id}`, images: [] }),
    (error) => error.code === "unsupported-cut",
  );

  await state.adapter.prompt({ id: "list-2", text: acpRewindListControl("agy"), images: [] });
  const secondRows = await state.adapter.forkPoints();
  const retry = secondRows[1];
  assert.notEqual(retry.id, firstRows[1].id);
  assert.equal(decodeRewindPointText(retry.text).exact, false);
  assert.equal(codexRewindTurnId(retry.id), "assistant-before-two");
  assert.equal(state.adapter.sessionId, "source-session");
});

test("Agy context retry retains only the same verified cutpoint image after ACP drops replayed image data", async () => {
  const imageB = Buffer.from("verified image B").toString("base64");
  const points = [
    { id: "assistant-before-one", text: "first", reply: "reply one", exact: true, requiresAttachments: false },
    { id: "assistant-before-two", text: "same request", reply: "reply two", exact: true, requiresAttachments: true,
      imageBlocks: [
        { type: "image", data: "", mimeType: "image/png" },
        { type: "image", data: imageB, mimeType: "image/jpeg" },
      ] },
  ];
  const state = fixtureAdapter(points);
  state.adapter.id = "agy";
  state.adapter.acpRewind.applyExact = async () => { throw Object.assign(new Error("verified fork history omitted the selected image"), { code: "unsupported-native-cut" }); };
  const aliases = { async load() {}, async link() {} };
  let sequence = 0;
  enhanceAcpRewindAdapter(state.adapter, { provider: "agy", helpers: helpers(), aliasStore: aliases, createRef: () => `retry-image-${++sequence}` });
  await state.adapter.prompt({ id: "list-1", text: acpRewindListControl("agy"), images: [] });
  const firstRows = await state.adapter.forkPoints();
  await assert.rejects(
    state.adapter.prompt({ id: "apply-exact", text: `${acpRewindApplyPrefix("agy")}${firstRows[1].id}`, images: [] }),
    (error) => error.code === "unsupported-cut",
  );

  points[1] = { id: "assistant-before-two", text: "same request", reply: "reply two", exact: false, requiresAttachments: false };
  await state.adapter.prompt({ id: "list-2", text: acpRewindListControl("agy"), images: [] });
  const secondRows = await state.adapter.forkPoints();
  const target = secondRows[1];
  const image = rewindImageDetails(target.id);
  assert.equal(decodeRewindPointText(target.text).requiresAttachments, true);
  assert.equal(image.imageCount, 2);
  await assert.rejects(readFile(image.imageFiles[0].path), { code: "ENOENT" }, "context retry list does not materialize the image");
  await assert.rejects(readFile(image.imageFiles[1].path), { code: "ENOENT" }, "context retry list does not materialize the image");

  await state.adapter.prompt({ id: "apply-context", text: `${acpRewindApplyPrefix("agy")}${target.id}`, images: [] });

  assert.equal(state.adapter.sessionId, "replacement-session-1");
  await assert.rejects(readFile(image.imageFiles[0].path), { code: "ENOENT" }, "an empty earlier MIME slot stays missing");
  assert.deepEqual(await readFile(image.imageFiles[1].path), Buffer.from(imageB, "base64"));
  assert.deepEqual(state.sent, [], "the corrected draft remains unsent after context apply");
});

test("Agy failed exact image is not reused after its native session or cut content changes", async () => {
  for (const changed of ["session", "text", "reply"]) {
    const points = [
      { id: "assistant-before-one", text: "first", reply: "reply one", exact: true, requiresAttachments: false },
      { id: "assistant-before-two", text: "same request", reply: "reply two", exact: true, requiresAttachments: true,
        imageBlocks: [{ type: "image", data: Buffer.from("verified image B").toString("base64"), mimeType: "image/png" }] },
    ];
    const state = fixtureAdapter(points);
    state.adapter.id = "agy";
    state.adapter.acpRewind.applyExact = async () => { throw Object.assign(new Error("fork omitted image"), { code: "unsupported-native-cut" }); };
    enhanceAcpRewindAdapter(state.adapter, {
      provider: "agy", helpers: helpers(), aliasStore: { async load() {}, async link() {} },
      createRef: (() => { let n = 0; return () => `discard-${changed}-${++n}`; })(),
    });
    await state.adapter.prompt({ text: acpRewindListControl("agy"), images: [] });
    const first = await state.adapter.forkPoints();
    await assert.rejects(state.adapter.prompt({ text: `${acpRewindApplyPrefix("agy")}${first[1].id}`, images: [] }));
    if (changed === "session") {
      state.adapter.sessionId = "another-session";
      points[1] = { id: "assistant-before-two", text: "same request", reply: "reply two", exact: true, requiresAttachments: false };
    } else points[1] = {
      id: "assistant-before-two",
      text: changed === "text" ? "edited request" : "same request",
      reply: changed === "reply" ? "edited reply" : "reply two",
      exact: false, requiresAttachments: false,
    };
    await state.adapter.prompt({ text: acpRewindListControl("agy"), images: [] });
    const retry = (await state.adapter.forkPoints())[1];
    assert.equal(decodeRewindPointText(retry.text).requiresAttachments, false, changed);
    assert.equal(rewindImageDetails(retry.id), null, changed);
  }
});

test("an Agy commit race rolls back the saved alias and hides the uncommitted fork", async () => {
  const points = [
    { id: "assistant-before-one", text: "first", reply: "reply one", exact: true, requiresAttachments: false },
    { id: "assistant-before-two", text: "second", reply: "reply two", exact: true, requiresAttachments: false },
  ];
  const state = fixtureAdapter(points);
  state.adapter.id = "agy";
  const linkCalls = [];
  let rollbackCount = 0;
  state.adapter.acpRewind.applyExact = async () => ({
    sessionId: "uncommitted-fork",
    sessionRef: "/acp/uncommitted-fork.db",
    async commit() { throw Object.assign(new Error("source changed before commit"), { category: "stale-target" }); },
  });
  const aliases = {
    async load() {},
    async linkReversible(...args) {
      linkCalls.push(["stage", ...args]);
      return { async rollback() { rollbackCount += 1; return true; } };
    },
    async link(...args) { linkCalls.push(["link", ...args]); },
  };
  let sequence = 0;
  enhanceAcpRewindAdapter(state.adapter, { provider: "agy", helpers: helpers(), aliasStore: aliases, createRef: () => `race${++sequence}` });

  await state.adapter.prompt({ id: "list", text: acpRewindListControl("agy"), images: [] });
  const listed = await state.adapter.forkPoints();
  await assert.rejects(
    state.adapter.prompt({ id: "apply", text: `${acpRewindApplyPrefix("agy")}${listed[1].id}`, images: [] }),
    (error) => error.code === "stale-target",
  );

  assert.equal(rollbackCount, 1);
  assert.deepEqual(linkCalls.at(-1), ["link", "agy", "/acp/uncommitted-fork.db", "/acp/source-session.jsonl", null]);
  assert.equal(state.adapter.sessionId, "source-session");
  assert.equal(state.events.some((event) => event.type === "session" && event.id === "uncommitted-fork"), false);
  await state.adapter.prompt({ id: "list-after-race", text: acpRewindListControl("agy"), images: [] });
  assert.equal(decodeRewindPointText((await state.adapter.forkPoints())[1].text).exact, false);
});

test("MyFlicker context rebuild creates a new session after apply and appends its reference once after the correction", async () => {
  const points = [
    { id: "native-user-1", text: "first", reply: "reply one", exact: false, requiresAttachments: false },
    { id: "native-user-2", text: "corrected", reply: "reply two", exact: false, requiresAttachments: false },
  ];
  const state = fixtureAdapter(points);
  const links = [];
  const cleared = [];
  const aliases = {
    async load() {},
    async link(...args) { links.push(args); },
    async clearDraft(key) { cleared.push(key); },
  };
  let sequence = 0;
  const api = helpers();
  enhanceAcpRewindAdapter(state.adapter, { provider: "myflicker", helpers: api, aliasStore: aliases, createRef: () => `context${++sequence}` });

  await state.adapter.prompt({ id: "list", text: acpRewindListControl("myflicker"), images: [] });
  const rows = await state.adapter.forkPoints();
  await state.adapter.prompt({ id: "apply", text: `${acpRewindApplyPrefix("myflicker")}${rows[1].id}`, images: [] });
  assert.equal(state.sent.length, 0, "rebuild must wait for manual send");
  assert.equal(state.adapter.sessionId, "replacement-session-1");
  assert.equal(state.events.filter((event) => event.type === "session").length, 1, "the null file event from session/new is withheld");
  assert.equal(state.events.filter((event) => event.type === "session")[0].file, "/acp/replacement-session-1.jsonl");
  assert.equal(links[0][3].mode, "context");
  assert.equal(links[0][3].pending, true);
  assert.deepEqual(links[0][3].prefix.map((turn) => turn.id), ["native-user-1"]);
  assert.equal(links[0][3].draft.text, "corrected");

  const correction = { id: "send-correction", text: "corrected by hand", images: [] };
  await state.adapter.prompt(correction);
  await state.adapter.prompt({ id: "next", text: "next ordinary turn", images: [] });

  assert.equal(state.sent.length, 2);
  assert.match(state.sent[0].text, /corrected by hand/);
  assert.match(state.sent[0].text, /first/);
  assert.match(state.sent[0].text, /reply one/);
  assert.equal(api.stripRewindContext(state.sent[0].text), "corrected by hand");
  assert.equal(state.sent[1].text, "next ordinary turn");
  assert.equal(state.events.filter((event) => event.type === "user_message")[0].text, "corrected by hand");
  assert.equal(links.at(-1)[3].pending, false);
  assert.deepEqual(cleared, ["session:myflicker:%2Facp%2Freplacement-session-1.jsonl"]);
});

test("MyFlicker apply reads only the selected native image through the extension before replacing the session", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-image-apply-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-image-cwd-"));
  const sessionId = "native-image-session";
  const previousConfigHome = process.env.TAKUMI_CONFIG_HOME;
  process.env.TAKUMI_CONFIG_HOME = configHome;
  t.after(async () => {
    if (previousConfigHome === undefined) delete process.env.TAKUMI_CONFIG_HOME;
    else process.env.TAKUMI_CONFIG_HOME = previousConfigHome;
    await Promise.all([rm(configHome, { recursive: true, force: true }), rm(cwd, { recursive: true, force: true })]);
  });

  const transcript = myflickerSessionFile(cwd, sessionId, { configHome });
  const projectDir = dirname(transcript);
  const imageDir = join(projectDir, "image-cache", sessionId);
  const imageA = Buffer.from("synthetic image A").toString("base64");
  const imageB = Buffer.from("synthetic image B").toString("base64");
  const blobRef = (data) => {
    const bytes = Buffer.from(data);
    const digest = createHash("sha256").update(bytes).digest("hex");
    return { kind: "session-blob", byteLength: bytes.length, digest: `sha256:${digest}` };
  };
  await mkdir(imageDir, { recursive: true });
  for (const image of [imageA, imageB]) {
    const digest = blobRef(image).digest.slice(7);
    await writeFile(join(imageDir, `${digest}.blob`), image);
  }
  const ids = ["native-1", "native-2", "native-3", "native-4"];
  await writeFile(transcript, ids.flatMap((id, index) => [
    JSON.stringify({ type: "message", role: "user", id, uuid: id, content: [
      { type: "text", text: "same request" },
      ...(index === 1 || index === 3 ? [{ type: "image", mimeType: "image/png", blobRef: blobRef(index === 1 ? imageA : imageB), data: "placeholder" }] : []),
    ] }),
    JSON.stringify({ type: "message", role: "assistant", id: `answer-${id}`, content: [{ type: "text", text: `answer ${index + 1}` }] }),
  ]).join("\n"));

  const state = fixtureAdapter([]);
  state.adapter.sessionId = sessionId;
  state.adapter.opts.cwd = cwd;
  delete state.adapter.acpRewind;
  state.adapter.extension = myflickerAcpExtension;
  const imageReads = [];
  const extension = state.adapter.extension;
  state.adapter.extension = {
    ...extension,
    async readRewindImages(adapter, request) {
      imageReads.push({ adapter, request, sessionId: adapter.sessionId });
      return extension.readRewindImages(adapter, request);
    },
  };
  const api = helpers();
  const aliases = { async load() {}, async link() {}, async clearDraft() {} };
  enhanceAcpRewindAdapter(state.adapter, { provider: "myflicker", helpers: api, aliasStore: aliases, createRef: (() => { let n = 0; return () => `native${++n}`; })() });
  await state.adapter.prompt({ text: acpRewindListControl("myflicker"), images: [] });
  const listed = await state.adapter.forkPoints();
  const target = listed.find((row) => row.id.includes("native-4"));
  assert.ok(target);
  const imageDetails = rewindImageDetails(target.id);
  assert.equal(imageDetails.imageCount, 1);
  await assert.rejects(readFile(imageDetails.imageFiles[0].path), { code: "ENOENT" }, "listing must not read/materialize any blob");

  await state.adapter.prompt({ text: `${acpRewindApplyPrefix("myflicker")}${target.id}`, images: [] });

  assert.equal(imageReads.length, 1);
  assert.equal(imageReads[0].adapter, state.adapter, "the extension receives the adapter as its receiver argument");
  assert.equal(imageReads[0].sessionId, sessionId, "the native image is read before context apply changes sessionId");
  assert.deepEqual(imageReads[0].request.imageRefs.map(({ blobRef }) => blobRef.digest), [blobRef(imageB).digest]);
  assert.equal(state.adapter.sessionId, "replacement-session-1");
  assert.deepEqual(await readFile(imageDetails.imageFiles[0].path), Buffer.from(imageB, "base64"));
  assert.deepEqual(state.sent, [], "rewind restores an editable correction and never auto-sends it");
});

test("MyFlicker image extension returns missing for absent, digest-invalid, and symlinked blobs", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-image-invalid-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-image-invalid-cwd-"));
  const sessionId = "native-invalid-image-session";
  const previousConfigHome = process.env.TAKUMI_CONFIG_HOME;
  process.env.TAKUMI_CONFIG_HOME = configHome;
  t.after(async () => {
    if (previousConfigHome === undefined) delete process.env.TAKUMI_CONFIG_HOME;
    else process.env.TAKUMI_CONFIG_HOME = previousConfigHome;
    await Promise.all([rm(configHome, { recursive: true, force: true }), rm(cwd, { recursive: true, force: true })]);
  });
  const transcript = myflickerSessionFile(cwd, sessionId, { configHome });
  const imageDir = join(dirname(transcript), "image-cache", sessionId);
  await mkdir(imageDir, { recursive: true });
  const validBytes = Buffer.from(Buffer.from("valid blob").toString("base64"));
  const validDigest = createHash("sha256").update(validBytes).digest("hex");
  const alteredBytes = Buffer.from("different blob");
  const alteredDigest = createHash("sha256").update("expected different bytes").digest("hex");
  await writeFile(join(imageDir, `${validDigest}.blob`), validBytes);
  await writeFile(join(imageDir, `${alteredDigest}.blob`), alteredBytes);
  const symlinkDigest = createHash("sha256").update(Buffer.from("symlink target")).digest("hex");
  const symlinkTarget = join(dirname(imageDir), "outside.blob");
  await writeFile(symlinkTarget, Buffer.from("symlink target"));
  await symlink(symlinkTarget, join(imageDir, `${symlinkDigest}.blob`));
  const refFor = (digest, byteLength) => ({ type: "image", mimeType: "image/png", blobRef: { kind: "session-blob", byteLength, digest: `sha256:${digest}` } });
  const adapter = { sessionId, opts: { cwd, history: { driver: "myflicker-jsonl" } } };

  const result = await myflickerAcpExtension.readRewindImages(adapter, {
    sourceSessionId: sessionId,
    imageRefs: [
      refFor(validDigest, validBytes.length),
      refFor(createHash("sha256").update("missing").digest("hex"), 20),
      refFor(alteredDigest, alteredBytes.length),
      refFor(symlinkDigest, Buffer.byteLength("symlink target")),
    ],
  });

  assert.equal(result[0].data, validBytes.toString("utf8"));
  assert.deepEqual(result.slice(1), [null, null, null]);

  const symlinkSessionId = "native-symlink-cache-session";
  const symlinkTranscript = myflickerSessionFile(cwd, symlinkSessionId, { configHome });
  const symlinkCacheDir = join(dirname(symlinkTranscript), "image-cache", symlinkSessionId);
  await mkdir(dirname(symlinkCacheDir), { recursive: true });
  await symlink(imageDir, symlinkCacheDir);
  assert.deepEqual(await myflickerAcpExtension.readRewindImages({ sessionId: symlinkSessionId, opts: { cwd } }, {
    sourceSessionId: symlinkSessionId,
    imageRefs: [refFor(validDigest, validBytes.length)],
  }), [null]);
});

test("Agy image restore keeps a later usable image in its original file slot", async () => {
  const invalid = { type: "image", mimeType: "image/png", data: "" };
  const valid = { type: "image", mimeType: "image/jpeg", data: Buffer.from("second image").toString("base64") };
  const state = fixtureAdapter([{ id: "agy-image-turn", text: "two images", reply: "", exact: false, requiresAttachments: true, imageBlocks: [invalid, valid] }]);
  enhanceAcpRewindAdapter(state.adapter, { provider: "agy", helpers: helpers(), aliasStore: { async load() {}, async link() {} } });
  await state.adapter.prompt({ text: acpRewindListControl("agy"), images: [] });
  const [target] = await state.adapter.forkPoints();
  const details = rewindImageDetails(target.id);
  assert.equal(details.imageCount, 2);
  await state.adapter.prompt({ text: `${acpRewindApplyPrefix("agy")}${target.id}`, images: [] });
  await assert.rejects(readFile(details.imageFiles[0].path), { code: "ENOENT" });
  assert.deepEqual(await readFile(details.imageFiles[1].path), Buffer.from(valid.data, "base64"));
});

test("MyFlicker rewind points come from stable native JSONL IDs and exclude snapshots and synthetic records", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-native-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-cwd-"));
  const sessionId = "native-session-55";
  const previousConfigHome = process.env.TAKUMI_CONFIG_HOME;
  process.env.TAKUMI_CONFIG_HOME = configHome;
  t.after(async () => {
    if (previousConfigHome === undefined) delete process.env.TAKUMI_CONFIG_HOME;
    else process.env.TAKUMI_CONFIG_HOME = previousConfigHome;
    await rm(configHome, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });
  const projectDir = join(configHome, ".myflicker", "projects", myflickerProjectSlug(cwd));
  await mkdir(projectDir, { recursive: true });
  const firstId = "b02c04bb-8cb6-43db-82a1-7fc2a7b6b18c";
  const secondId = "d05787c2-4c7a-44b7-b62d-2f06be811ec4";
  const transcriptText = [
    JSON.stringify({ type: "config", config: {} }),
    JSON.stringify({ type: "snapshot", messageId: firstId }),
    JSON.stringify({ type: "message", role: "user", id: firstId, uuid: firstId, text: "repeatable duplicate question", timestamp: "2026-12-29T12:00:00.000Z" }),
    JSON.stringify({ type: "message", role: "assistant", id: "eec13d91-0c3e-4013-82e8-058b7dc3951f", content: [{ type: "text", text: "first final reply" }] }),
    JSON.stringify({ type: "message", role: "synthetic", id: "synthetic-1", content: "__turn_duration__:39" }),
    JSON.stringify({ type: "snapshot", messageId: secondId }),
    JSON.stringify({ type: "message", role: "user", id: secondId, uuid: secondId, content: [{ type: "text", text: "repeatable duplicate question" }, { type: "image", mimeType: "image/png", data: "marker" }] }),
    JSON.stringify({ type: "message", role: "assistant", id: "9cf1592f-0e8f-4444-bfca-75df875665f9", content: [{ type: "text", text: "second final reply" }] }),
  ].join("\n");
  await writeFile(join(projectDir, `${sessionId}.jsonl`), transcriptText);
  const transcript = myflickerSessionFile(cwd, sessionId, { configHome });
  assert.equal(dirname(transcript), projectDir);
  const adapter = { sessionId, opts: { cwd, history: { driver: "myflicker-jsonl" } } };

  const points = await myflickerAcpExtension.rewindPoints(adapter, sessionId);

  assert.deepEqual(points.map(({ id, text, reply, exact, requiresAttachments }) => ({ id, text, reply, exact, requiresAttachments })), [
    { id: firstId, text: "repeatable duplicate question", reply: "first final reply", exact: false, requiresAttachments: false },
    { id: secondId, text: "repeatable duplicate question", reply: "second final reply", exact: false, requiresAttachments: true },
  ]);
  assert.equal(points[0].timestampMs, Date.parse("2026-12-29T12:00:00.000Z"));
});

test("MyFlicker rewind points keep completed final replies and ignore tool or hidden channel records", async (t) => {
  const configHome = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-final-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-final-cwd-"));
  const sessionId = "native-final-session";
  const previousConfigHome = process.env.TAKUMI_CONFIG_HOME;
  process.env.TAKUMI_CONFIG_HOME = configHome;
  t.after(async () => {
    if (previousConfigHome === undefined) delete process.env.TAKUMI_CONFIG_HOME;
    else process.env.TAKUMI_CONFIG_HOME = previousConfigHome;
    await rm(configHome, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });
  const projectDir = join(configHome, ".myflicker", "projects", myflickerProjectSlug(cwd));
  await mkdir(projectDir, { recursive: true });
  const firstId = "myflicker-user-first";
  const secondId = "myflicker-user-second";
  const transcriptText = [
    JSON.stringify({ type: "config", config: {} }),
    JSON.stringify({ type: "snapshot", messageId: firstId }),
    JSON.stringify({ type: "message", role: "user", id: firstId, uuid: firstId, content: "repeatable user input" }),
    JSON.stringify({ type: "message", role: "assistant", id: "analysis-1", channel: "analysis", content: [{ type: "text", text: "PRIVATE_ANALYSIS_MARKER" }] }),
    JSON.stringify({ type: "message", role: "assistant", id: "tool-call-1", toolCalls: [{ id: "call-1", name: "lookup" }], content: [{ type: "text", text: "TOOL_PREFACE_MARKER" }] }),
    JSON.stringify({ type: "message", role: "user", id: "tool-result-as-user", toolCallId: "call-1", content: [{ type: "tool_result", text: "TOOL_RESULT_MARKER" }] }),
    JSON.stringify({ type: "message", role: "assistant", id: "commentary-1", metadata: { channel: "commentary" }, content: [{ type: "text", text: "COMMENTARY_MARKER" }] }),
    JSON.stringify({ type: "message", role: "assistant", id: "answer-1", content: [{ type: "text", text: "FIRST_FINAL_REPLY" }], metadata: { requestTokenBaseline: { requestId: "answer-1", historyRevision: 0 } } }),
    JSON.stringify({ type: "message", role: "assistant", id: "hidden-1", isMeta: true, content: [{ type: "text", text: "HIDDEN_MARKER" }] }),
    JSON.stringify({ type: "message", role: "user", id: secondId, uuid: secondId, parentUuid: "synthetic-duration-1", content: "repeatable user input" }),
    JSON.stringify({ type: "message", role: "assistant", id: "analysis-2", content: [{ type: "text", channel: "analysis", text: "PRIVATE_ANALYSIS_MARKER_2" }] }),
    JSON.stringify({ type: "message", role: "assistant", id: "answer-2", content: [{ type: "text", text: "SECOND_FINAL_REPLY" }] }),
    JSON.stringify({ type: "message", role: "user", id: "unfinished-user", uuid: "unfinished-user", content: "unfinished turn without a final reply" }),
    JSON.stringify({ type: "tool_result", role: "user", id: "non-message-tool-output", text: "TOP_LEVEL_TOOL_RESULT_MARKER" }),
    JSON.stringify({ type: "message", role: "user", id: "hidden-user", uuid: "hidden-user", channel: "analysis", content: "HIDDEN_USER_MARKER" }),
  ].join("\n");
  await writeFile(join(projectDir, `${sessionId}.jsonl`), transcriptText);
  const adapter = { sessionId, opts: { cwd, history: { driver: "myflicker-jsonl" } } };

  const points = await myflickerAcpExtension.rewindPoints(adapter, sessionId);

  assert.deepEqual(points.map(({ id, text, reply }) => ({ id, text, reply })), [
    { id: firstId, text: "repeatable user input", reply: "FIRST_FINAL_REPLY" },
    { id: secondId, text: "repeatable user input", reply: "SECOND_FINAL_REPLY" },
  ]);
});

test("MyFlicker factory persists a context rebuild and restores its one-time reference after session reload", async (t) => {
  const appHome = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-reload-app-"));
  const configHome = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-reload-config-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-rewind-reload-cwd-"));
  const previousConfigHome = process.env.TAKUMI_CONFIG_HOME;
  process.env.TAKUMI_CONFIG_HOME = configHome;
  t.after(async () => {
    if (previousConfigHome === undefined) delete process.env.TAKUMI_CONFIG_HOME;
    else process.env.TAKUMI_CONFIG_HOME = previousConfigHome;
    await Promise.all([rm(appHome, { recursive: true, force: true }), rm(configHome, { recursive: true, force: true }), rm(cwd, { recursive: true, force: true })]);
  });

  const sourceSessionId = "native-reload-source";
  const replacementSessionId = "native-reload-replacement";
  const sourceTranscript = myflickerSessionFile(cwd, sourceSessionId, { configHome });
  const replacementTranscript = myflickerSessionFile(cwd, replacementSessionId, { configHome });
  const replacementTurns = [];
  await mkdir(dirname(sourceTranscript), { recursive: true });
  await writeFile(sourceTranscript, [
    JSON.stringify({ type: "message", role: "user", id: "native-turn-1", uuid: "native-turn-1", content: "prior user request" }),
    JSON.stringify({ type: "message", role: "assistant", id: "native-answer-1", content: [{ type: "text", text: "prior final answer" }] }),
    JSON.stringify({ type: "message", role: "user", id: "native-turn-2", uuid: "native-turn-2", content: "selected request" }),
    JSON.stringify({ type: "message", role: "assistant", id: "native-answer-2", content: [{ type: "text", text: "selected final answer" }] }),
  ].join("\n"));

  const factories = await loadProviderFactories({ appHome });
  const createAdapter = () => factories.myflicker.create({ cwd, args: [], command: "myflicker" });
  function attachProcess(adapter, calls, events) {
    adapter.proc = {
      exited: false,
      async request(method, params) {
        calls.push({ method, params });
        if (method === "session/new") return { sessionId: replacementSessionId };
        if (method === "session/load") {
          if (params.sessionId === replacementSessionId) for (const turn of replacementTurns) {
            adapter.onNotification("session/update", { sessionId: replacementSessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: turn.user } } });
            adapter.onNotification("session/update", { sessionId: replacementSessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: turn.reply }, messageId: turn.id } });
          }
          return { sessionId: params.sessionId };
        }
        if (method === "session/prompt") {
          const text = String(params.prompt?.[0]?.text ?? "");
          const turn = { id: `replacement-answer-${replacementTurns.length + 1}`, user: stripRewindContext(text), reply: `reply ${replacementTurns.length + 1}` };
          replacementTurns.push(turn);
          await mkdir(dirname(replacementTranscript), { recursive: true });
          await appendFile(replacementTranscript, [
            JSON.stringify({ type: "message", role: "user", id: `replacement-user-${replacementTurns.length}`, uuid: `replacement-user-${replacementTurns.length}`, content: turn.user }),
            JSON.stringify({ type: "message", role: "assistant", id: turn.id, content: [{ type: "text", text: turn.reply }] }),
          ].join("\n") + "\n");
          adapter.onNotification("session/update", { sessionId: replacementSessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: turn.user } } });
          adapter.onNotification("session/update", { sessionId: replacementSessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: turn.reply }, messageId: turn.id } });
          return { stopReason: "end_turn" };
        }
        return {};
      },
      notify() {},
    };
    adapter.host = { emit: (event) => events.push(event), log() {} };
  }

  const first = createAdapter();
  const firstCalls = [];
  const firstEvents = [];
  attachProcess(first, firstCalls, firstEvents);
  await first.switchSession(first.sessionRef(sourceSessionId));
  await first.prompt({ id: "rewind-list", text: LIST, images: [] });
  const points = await first.forkPoints();
  const selected = points[1];
  await first.prompt({ id: "rewind-apply", text: `${acpRewindApplyPrefix("myflicker")}${selected.id}`, images: [] });
  assert.equal(first.sessionId, replacementSessionId);
  assert.equal(firstCalls.some((call) => call.method === "session/prompt"), false, "confirmed rebuild waits for a manual send");

  const aliasFile = join(appHome, "data", "herdr-chat", "rewind-session-aliases.json");
  const beforeRestart = JSON.parse(await readFile(aliasFile, "utf8"));
  const sourceRef = first.sessionRef(sourceSessionId);
  const replacementRef = first.sessionRef(replacementSessionId);
  assert.equal(beforeRestart.aliases.myflicker[sourceRef], replacementRef);
  assert.equal(beforeRestart.rewindHistory.myflicker[replacementRef].pending, true);
  assert.deepEqual(beforeRestart.rewindHistory.myflicker[replacementRef].prefix, [
    { id: "native-turn-1", text: "prior user request", reply: "prior final answer" },
  ]);
  assert.equal(beforeRestart.rewindHistory.myflicker[replacementRef].projectDir, dirname(replacementTranscript));
  assert.equal(beforeRestart.drafts[rewindDraftScopeKey("myflicker", replacementRef)].text, "selected request");

  await first.switchSession(sourceRef);
  assert.equal(first.sessionId, replacementSessionId, "View's immediate refresh of the old ref opens the replacement");
  assert.deepEqual((await first.history()).filter((event) => event.type === "user_message").map((event) => event.text), ["prior user request"]);
  await first.prompt({ id: "rewind-list-after-refresh", text: LIST, images: [] });
  assert.deepEqual((await first.forkPoints()).map((point) => decodeRewindPointText(point.text).text), ["prior user request"]);

  const restarted = createAdapter();
  const restartedCalls = [];
  const restartedEvents = [];
  attachProcess(restarted, restartedCalls, restartedEvents);
  await restarted.switchSession(sourceRef);
  assert.deepEqual((await restarted.history()).filter((event) => event.type === "user_message").map((event) => event.text), ["prior user request"]);
  await restarted.prompt({ id: "rewind-list-after-restart", text: LIST, images: [] });
  assert.deepEqual((await restarted.forkPoints()).map((point) => decodeRewindPointText(point.text).text), ["prior user request"]);
  assert.equal(restartedCalls.some((call) => call.method === "session/prompt"), false, "restart list does not issue a provider prompt");
  const correction = "after restart correction";
  assert.deepEqual(await restarted.prompt({ id: "restart-correction", text: correction, images: [] }), { disposition: "started" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await restarted.prompt({ id: "next-turn", text: "ordinary follow-up", images: [] }), { disposition: "started" });

  const afterCorrectionRestart = createAdapter();
  const afterCorrectionCalls = [];
  const afterCorrectionEvents = [];
  attachProcess(afterCorrectionRestart, afterCorrectionCalls, afterCorrectionEvents);
  await afterCorrectionRestart.switchSession(sourceRef);
  const fullHistory = await afterCorrectionRestart.history();
  assert.deepEqual(fullHistory.filter((event) => event.type === "user_message").map((event) => event.text), [
    "prior user request", "after restart correction", "ordinary follow-up",
  ]);
  assert.deepEqual(fullHistory.filter((event) => event.type === "assistant_end").map((event) => event.content[0].text), [
    "prior final answer", "reply 1", "reply 2",
  ]);

  const sent = restartedCalls.filter((call) => call.method === "session/prompt").map((call) => call.params.prompt[0].text);
  const expectedReference = rewindContextPreview([{ id: "native-turn-1", text: "prior user request", reply: "prior final answer" }]).reference;
  assert.deepEqual(sent, [`${correction}\n\n${expectedReference}`, "ordinary follow-up"]);
  assert.equal(stripRewindContext(sent[0]), correction);
  const afterRestart = JSON.parse(await readFile(aliasFile, "utf8"));
  assert.equal(afterRestart.rewindHistory.myflicker[replacementRef].pending, false);
  assert.equal(afterRestart.drafts[rewindDraftScopeKey("myflicker", replacementRef)], undefined);
});
