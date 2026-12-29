import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { RewindSessionAliases, rewindDraftScopeKey, rewindImageDetails } from "../mods/chat/rewind.js";
import { loadProviderFactories } from "../runtime/herdr-chat/host/providers-loader.js";
import {
  CLAUDE_REWIND_CONTROL_PREFIX,
  CLAUDE_REWIND_LIST_CONTROL,
  CLAUDE_REWIND_IMAGE_MARKER,
  enhanceClaudeRewindAdapter,
} from "../runtime/herdr-chat/host/claude-rewind.js";

async function configured(t) {
  const root = await mkdtemp(join(tmpdir(), "herdr-claude-rewind-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    stateFile: join(root, "data/herdr-chat/rewind-session-aliases.json"),
    rewindModuleUrl: new URL("../mods/chat/rewind.js", import.meta.url).href,
  };
}

function diskAliases(path) {
  return new RewindSessionAliases({
    path,
    io: {
      async readFile(file) {
        try { return await readFile(file, "utf8"); }
        catch (error) { if (error.code === "ENOENT") return null; throw error; }
      },
      async write(file, text, expected) {
        let current = null;
        try { current = await readFile(file, "utf8"); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        assert.equal(current, expected);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text, "utf8");
      },
    },
  });
}

async function seedPendingClaudeRecovery(config, sourcePath, replacementPath, sourceId, replacementId, beforeTurnId, beforeAssistantId) {
  const aliases = diskAliases(config.stateFile);
  await aliases.load();
  await aliases.link("claude", sourcePath, replacementPath, {
    sourceId,
    beforeTurnId,
    beforeAssistantId,
    replacementId,
    pending: true,
    forkSourcePath: sourcePath,
    forkSourceId: sourceId,
  });
}

function lifecycleAdapter({ sourcePath, replacementPath, sourceId, sourcePoints, replacementPoints, retainedHistory, replacementHistory }) {
  const emitted = [];
  const starts = [];
  const forkCalls = [];
  const adapter = {
    file: null,
    sessionId: null,
    forked: null,
    async prompt() { return { disposition: "started" }; },
    async forkPoints() { return this.file === sourcePath ? sourcePoints : replacementPoints; },
    async fork(point) { forkCalls.push(point); },
    async restart(path) { await this.start(path, {}); },
    async switchSession(path) { await this.restart(path); },
    async start(session) {
      starts.push({ session, forked: this.forked ? { ...this.forked } : null });
      this.file = session;
      this.sessionId = session.split("/").at(-1).replace(/\.jsonl$/, "");
      this.emit({ type: "session", id: this.sessionId, file: session });
    },
    async history() {
      if (this.file === replacementPath) return replacementHistory ?? retainedHistory;
      return retainedHistory;
    },
    emit(event) { emitted.push(event); },
  };
  return { adapter, emitted, starts, forkCalls };
}

function forkableAdapter({ sourcePath, sourceId, points, failStart = () => false }) {
  const emitted = [];
  const forkCalls = [];
  let historyEvents = points.map(({ text }) => ({ type: "user_message", text, images: 0 }));
  const adapter = {
    capabilities: { fork: true },
    file: sourcePath,
    sessionId: sourceId,
    forked: null,
    async prompt() { return { disposition: "started" }; },
    async forkPoints() { return points.map(({ id, text }) => ({ id, text })); },
    async fork(nativeId) {
      forkCalls.push(nativeId);
      const index = points.findIndex((point) => point.id === nativeId);
      if (index < 0) throw new Error("missing native point");
      const point = points[index];
      if (point.at) this.forked = {
        from: sourceId,
        fromFile: sourcePath,
        at: point.at,
        file: join(dirname(sourcePath), `${randomUUID()}.jsonl`),
      };
      else this.forked = null;
      await this.restart(this.forked?.file ?? null);
      historyEvents = points.slice(0, index).map(({ text }) => ({ type: "user_message", text, images: 0 }));
      return { text: point.text };
    },
    async restart(path) { await this.start(path, {}); },
    async switchSession(path) { await this.restart(path); },
    async start(path) {
      this.file = path;
      this.sessionId = path.split("/").at(-1).replace(/\.jsonl$/, "");
      this.emit({ type: "session", id: this.sessionId, file: path });
      if (failStart(path)) throw new Error("Claude start timed out");
    },
    async history() { return historyEvents; },
    emit(event) { emitted.push(event); },
  };
  return { adapter, emitted, forkCalls };
}

test("providers-loader wires Claude rewind to the trusted helper module and appHome sidecar", async (t) => {
  const appHome = await mkdtemp(join(tmpdir(), "herdr-claude-loader-test-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const sourceId = randomUUID();
  const sourcePath = join(appHome, "sessions", `${sourceId}.jsonl`);
  const points = [
    { id: randomUUID(), text: "retained prompt", at: "retained-assistant" },
    { id: randomUUID(), text: "correction point", at: "removed-assistant" },
  ];
  const events = [];
  const forkCalls = [];
  let currentHistory = points.map(({ text }) => ({ type: "user_message", text, images: 0 }));
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, "source transcript fixture", "utf8");
  const adapter = {
    capabilities: { fork: true },
    sessionId: sourceId,
    file: sourcePath,
    forked: null,
    async prompt() { return { disposition: "started" }; },
    async forkPoints() { return points.map(({ id, text }) => ({ id, text })); },
    async fork(pointId) {
      forkCalls.push(pointId);
      const pointIndex = points.findIndex((point) => point.id === pointId);
      const point = points[pointIndex];
      this.forked = { from: sourceId, fromFile: sourcePath, at: point.at, file: join(dirname(sourcePath), `${randomUUID()}.jsonl`) };
      await this.restart(this.forked.file);
      currentHistory = points.slice(0, pointIndex).map(({ text }) => ({ type: "user_message", text, images: 0 }));
    },
    async restart(path) { await this.start(path, {}); },
    async switchSession(path) { await this.restart(path); },
    async start(path) {
      this.file = path;
      this.sessionId = path.split("/").at(-1).replace(/\.jsonl$/, "");
      this.emit({ type: "session", id: this.sessionId, file: path });
    },
    async history() { return currentHistory; },
    emit(event) { events.push(event); },
  };

  const providers = await loadProviderFactories({
    appHome,
    nativeHooks: { claude: { create: () => adapter, tuiSession: () => ({ session: sourcePath }) } },
  });
  const wrapped = providers.claude.create({ cwd: appHome, args: [] });
  assert.equal(wrapped.herdrClaudeRewind, true);
  assert.equal(wrapped.capabilities.claudeRewind, true);
  await wrapped.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const listed = await wrapped.forkPoints();
  await wrapped.prompt({ text: `${CLAUDE_REWIND_CONTROL_PREFIX}${listed[1].id}`, images: [] });

  const aliasesPath = join(appHome, "data", "herdr-chat", "rewind-session-aliases.json");
  const state = JSON.parse(await readFile(aliasesPath, "utf8"));
  const replacementPath = state.aliases.claude[sourcePath];
  assert.ok(replacementPath, "the wrapper writes into this configured appHome's sidecar");
  assert.equal(state.rewindHistory.claude[replacementPath].pending, true);
  assert.deepEqual(forkCalls, [points[1].id]);
  assert.deepEqual(events.map((event) => event.file), [replacementPath]);
});

test("Claude rewind exposes opaque one-time point ids only after Loom asks for its point list", async (t) => {
  const config = await configured(t);
  const nativeId = randomUUID();
  const ref = randomUUID();
  const forwarded = [];
  const adapter = {
    capabilities: { fork: true },
    sessionId: randomUUID(),
    file: "/sessions/source.jsonl",
    async restart(path) { this.file = path; },
    async switchSession(path) { this.file = path; },
    async history() { return []; },
    async start() {},
    emit() {},
    async prompt(prompt) {
      forwarded.push(prompt);
      return { disposition: "started" };
    },
    async forkPoints() {
      return [{ id: nativeId, text: "same prompt" }];
    },
    async fork(point) {
      return { point };
    },
  };

  enhanceClaudeRewindAdapter(adapter, { ...config, createRef: () => ref });

  assert.equal(adapter.capabilities.claudeRewind, true);
  assert.deepEqual(await adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] }), { disposition: "handled" });
  const points = await adapter.forkPoints();
  assert.deepEqual(points, [{ id: `${ref}~${encodeURIComponent(nativeId)}`, text: "same prompt" }]);

  const prompt = { text: "normal message", images: [] };
  assert.deepEqual(await adapter.prompt(prompt), { disposition: "started" });
  assert.deepEqual(forwarded, [prompt]);
});

test("Claude rewind binds embedded images to the selected native user UUID", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const firstId = randomUUID();
  const secondId = randomUUID();
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const imageA = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("image A").toString("base64") } };
  const imageB = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("image B").toString("base64") } };
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, [
    { type: "user", uuid: firstId, message: { role: "user", content: [{ type: "text", text: "Continue" }, imageA] } },
    { type: "user", uuid: secondId, message: { role: "user", content: [{ type: "text", text: "Continue" }, imageB] } },
  ].map((record) => JSON.stringify(record)).join("\n"), "utf8");
  const adapter = {
    capabilities: { fork: true }, sessionId: sourceId, file: sourcePath,
    async prompt() { return { disposition: "started" }; },
    async forkPoints() { return [{ id: firstId, text: "Continue" }, { id: secondId, text: "Continue" }]; },
    async fork() {}, async restart() {}, async switchSession() {}, async start() {}, async history() { return [
      { type: "user_message", text: "Continue", images: 1 }, { type: "user_message", text: "Continue", images: 1 },
    ]; }, emit() {},
  };
  enhanceClaudeRewindAdapter(adapter, { ...config, createRef: () => randomUUID() });
  await adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const points = await adapter.forkPoints();
  const details = points.map((point) => rewindImageDetails(point.id));
  assert.deepEqual(details.map((detail) => detail?.imageCount ?? 0), [1, 1]);
  assert.notEqual(details[0].imageFiles[0].path, details[1].imageFiles[0].path);
  await assert.rejects(readFile(details[1].imageFiles[0].path), { code: "ENOENT" }, "loading candidates does not write image files");
  assert.ok(points[1].text.includes(CLAUDE_REWIND_IMAGE_MARKER));
});

test("Claude keeps the missing attachment marker when its native image record is unavailable", async (t) => {
  const config = await configured(t);
  const nativeId = randomUUID();
  const adapter = {
    capabilities: { fork: true }, sessionId: randomUUID(), file: "/missing/source.jsonl",
    async prompt() { return { disposition: "started" }; },
    async forkPoints() { return [{ id: nativeId, text: "Continue" }]; },
    async fork() {}, async restart() {}, async switchSession() {}, async start() {},
    async history() { return [{ type: "user_message", text: "Continue", images: 1 }]; }, emit() {},
  };
  enhanceClaudeRewindAdapter(adapter, { ...config, createRef: () => randomUUID() });
  await adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const [point] = await adapter.forkPoints();
  const details = rewindImageDetails(point.id);
  assert.equal(details.imageCount, 1);
  assert.deepEqual(details.imageFiles, []);
  assert.ok(point.text.includes(CLAUDE_REWIND_IMAGE_MARKER));
});

test("Claude materializes only the confirmed UUID image through the private rewind cache", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const nativeId = randomUUID();
  const replacementId = randomUUID();
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("selected B").toString("base64") } };
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, JSON.stringify({ type: "user", uuid: nativeId, message: { role: "user", content: [image] } }), "utf8");
  const adapter = {
    capabilities: { fork: true }, sessionId: sourceId, file: sourcePath, forked: null,
    async prompt() { return { disposition: "started" }; },
    async forkPoints() { return [{ id: nativeId, text: "Continue" }]; },
    async fork(id) { assert.equal(id, nativeId); this.historyEvents = []; await this.restart(join(dirname(sourcePath), `${replacementId}.jsonl`)); },
    async restart(path) { this.file = path; this.sessionId = replacementId; this.emit({ type: "session", file: path }); },
    async switchSession(path) { this.file = path; this.sessionId = sourceId; },
    historyEvents: [{ type: "user_message", text: "Continue", images: 1 }],
    async start() {}, async history() { return this.historyEvents; }, emit() {},
  };
  enhanceClaudeRewindAdapter(adapter, { ...config, createRef: () => replacementId });
  await adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const [point] = await adapter.forkPoints();
  const imagePath = rewindImageDetails(point.id).imageFiles[0].path;
  await adapter.prompt({ text: `${CLAUDE_REWIND_CONTROL_PREFIX}${point.id}`, images: [] });
  assert.equal(await readFile(imagePath, "utf8"), "selected B");
  assert.equal((await stat(imagePath)).mode & 0o777, 0o600);
});


test("Claude rewind verifies and selects the exact native cutpoint without sending a prompt", async (t) => {
  const config = await configured(t);
  const sourceId = "11111111-1111-4111-8111-111111111111";
  const nativeId = "22222222-2222-4222-8222-222222222222";
  const ref = "33333333-3333-4333-8333-333333333333";
  const sourcePath = `/sessions/${sourceId}.jsonl`;
  const points = [
    { id: "first-user", text: "same prompt", at: "first-assistant" },
    { id: nativeId, text: "same prompt", at: "second-assistant" },
    { id: "third-user", text: "later prompt", at: "third-assistant" },
  ];
  const forkCalls = [];
  const switches = [];
  const emitted = [];
  const forwarded = [];
  const adapter = {
    capabilities: { fork: true },
    sessionId: sourceId,
    file: sourcePath,
    forked: null,
    historyEvents: points.map(({ text }) => ({ type: "user_message", text })),
    async prompt(prompt) { forwarded.push(prompt); return { disposition: "started" }; },
    async forkPoints() { return points.map(({ id, text }) => ({ id, text })); },
    async fork(pointId) {
      forkCalls.push(pointId);
      const point = points.find(({ id }) => id === pointId);
      if (!point) throw new Error("missing native point");
      if (point.at) {
        this.forked = {
          from: this.sessionId,
          fromFile: this.file,
          at: point.at,
          file: `/sessions/${ref}.jsonl`,
        };
        await this.restart(this.forked.file);
      } else {
        this.forked = null;
        await this.restart(null);
      }
      this.historyEvents = points.slice(0, points.indexOf(point)).map(({ text }) => ({ type: "user_message", text }));
      return { text: point.text };
    },
    async restart(path) {
      this.file = path ?? `/sessions/${ref}.jsonl`;
      this.sessionId = this.file.split("/").at(-1).replace(/\.jsonl$/, "");
      this.emit({ type: "session", id: this.sessionId, file: this.file });
    },
    async switchSession(path) { switches.push(path); this.file = path; },
    async history() { return this.historyEvents; },
    async start() {},
    emit(event) { emitted.push(event); },
  };
  enhanceClaudeRewindAdapter(adapter, { ...config, createRef: () => ref });

  await adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const listed = await adapter.forkPoints();
  const selected = listed[1].id;
  const result = await adapter.prompt({ text: `${CLAUDE_REWIND_CONTROL_PREFIX}${selected}`, images: [] });

  assert.deepEqual(forkCalls, [nativeId], "the wrapper passes the selected native user UUID to Claude's existing fork");
  assert.equal(adapter.sessionId, ref, "the one-time ref is the planned replacement session ID");
  assert.deepEqual(result, { disposition: "handled" });
  const aliases = new RewindSessionAliases({
    path: config.stateFile,
    io: {
      async readFile(path) { try { return await readFile(path, "utf8"); } catch (error) { if (error.code === "ENOENT") return null; throw error; } },
      async write(path, text, expected) {
        let current = null;
        try { current = await readFile(path, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
        assert.equal(current, expected);
        await writeFile(path, text, "utf8");
      },
    },
  });
  await aliases.load();
  assert.equal(aliases.resolve("claude", sourcePath), `/sessions/${ref}.jsonl`);
  assert.deepEqual(aliases.resolvedHistory("claude", sourcePath), {
    sourcePath,
    beforeTurnId: nativeId,
    sourceId,
    beforeAssistantId: "second-assistant",
    replacementId: ref,
    forkSourcePath: sourcePath,
    forkSourceId: sourceId,
    pending: true,
  });
  assert.equal(aliases.draft(rewindDraftScopeKey("claude", `/sessions/${ref}.jsonl`)).text, "same prompt");
  assert.deepEqual(forwarded, [], "rewind control never reaches Claude as a prompt");
  assert.deepEqual(emitted.map((event) => event.file), [`/sessions/${ref}.jsonl`], "the replacement session event is released after sidecar persistence");

  await adapter.switchSession(sourcePath);
  assert.deepEqual(switches, [`/sessions/${ref}.jsonl`], "switching to the original path lands on the replacement");
});



test("Claude point timestamps follow only a one-to-one matched native UUID order", async (t) => {
  const config = await configured(t);
  const ref = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const sourceId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const firstId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const secondId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const times = ["2026-12-29T00:00:00.123Z", "2026-12-29T00:00:01.456Z"];
  let currentHistory = times.map((ts) => ({ type: "user_message", text: "same", images: 0, ts }));
  const adapter = {
    capabilities: { fork: true },
    sessionId: sourceId,
    file: `/sessions/${sourceId}.jsonl`,
    async prompt() { return { disposition: "started" }; },
    async forkPoints() { return [{ id: firstId, text: "same" }, { id: secondId, text: "same" }]; },
    async fork() {},
    async restart() {},
    async switchSession() {},
    async start() {},
    async history() { return currentHistory; },
    emit() {},
  };
  enhanceClaudeRewindAdapter(adapter, { ...config, createRef: () => ref });
  await adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const points = await adapter.forkPoints();
  assert.deepEqual(points.map((point) => point.id), [
    `${ref}:${Date.parse(times[0])}~${encodeURIComponent(firstId)}`,
    `${ref}:${Date.parse(times[1])}~${encodeURIComponent(secondId)}`,
  ]);

  currentHistory = [{ type: "user_message", text: "different prompt", images: 0, ts: times[0] }];
  await adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const unmatched = await adapter.forkPoints();
  assert.equal(unmatched[0].id, `${ref}~${encodeURIComponent(firstId)}`, "unmatched history rows keep the timestamp-free ref");
});

test("Claude pending rewind restores its native fork on cold start without duplicating the fork", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const replacementId = randomUUID();
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const replacementPath = join(dirname(sourcePath), `${replacementId}.jsonl`);
  const sourcePoints = [
    { id: randomUUID(), text: "retained prompt", at: "retained-assistant" },
    { id: randomUUID(), text: "removed prompt", at: "removed-assistant" },
  ];
  const retainedHistory = [{ type: "user_message", text: "retained prompt", images: 0 }];
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, "native source fixture", "utf8");
  await seedPendingClaudeRecovery(
    config, sourcePath, replacementPath, sourceId, replacementId, sourcePoints[1].id, sourcePoints[1].at,
  );

  const fixture = lifecycleAdapter({ sourcePath, replacementPath, sourceId, sourcePoints, replacementPoints: [], retainedHistory });
  enhanceClaudeRewindAdapter(fixture.adapter, config);
  await fixture.adapter.start(replacementPath, {});

  assert.equal(fixture.starts.length, 1);
  assert.deepEqual(fixture.starts[0].forked, {
    from: sourceId,
    fromFile: sourcePath,
    at: sourcePoints[1].at,
    file: replacementPath,
    beforeTurnId: sourcePoints[1].id,
  });
  assert.deepEqual(fixture.forkCalls, [], "cold recovery resumes the saved fork intent and never calls fork a second time");
  assert.deepEqual(fixture.emitted.map((event) => event.file), [replacementPath], "session publication waits until the source prefix is verified");

  await fixture.adapter.switchSession(sourcePath);
  assert.equal(fixture.adapter.file, replacementPath, "a saved /resume ref resolves through the durable alias in a warm Host");
  assert.equal(fixture.forkCalls.length, 0, "resolving the old /resume ref does not replay fork");

  await fixture.adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const listed = await fixture.adapter.forkPoints();
  assert.deepEqual(listed.map((point) => point.text), ["retained prompt"], "the pending replacement lists only its retained source prefix");
});

test("Claude marks a pending alias ready only after its replacement transcript is materialized and verified", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const replacementId = randomUUID();
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const replacementPath = join(dirname(sourcePath), `${replacementId}.jsonl`);
  const keptId = randomUUID();
  const removedId = randomUUID();
  const sourcePoints = [
    { id: keptId, text: "retained prompt", at: "retained-assistant" },
    { id: removedId, text: "removed prompt", at: "removed-assistant" },
  ];
  const replacementPoints = [
    { id: keptId, text: "retained prompt", at: "retained-assistant" },
    { id: randomUUID(), text: "corrected prompt", at: "corrected-assistant" },
  ];
  const retainedHistory = [{ type: "user_message", text: "retained prompt", images: 0 }];
  const replacementHistory = [...retainedHistory, { type: "user_message", text: "corrected prompt", images: 0 }];
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, "native source fixture", "utf8");
  await writeFile(replacementPath, "materialized replacement fixture", "utf8");
  await seedPendingClaudeRecovery(
    config, sourcePath, replacementPath, sourceId, replacementId, removedId, "removed-assistant",
  );

  const fixture = lifecycleAdapter({ sourcePath, replacementPath, sourceId, sourcePoints, replacementPoints, retainedHistory, replacementHistory });
  enhanceClaudeRewindAdapter(fixture.adapter, config);
  await fixture.adapter.start(replacementPath, {});

  assert.equal(fixture.starts[0].forked, null, "a materialized transcript resumes directly and does not replay native fork arguments");
  assert.deepEqual(fixture.forkCalls, []);
  assert.deepEqual(fixture.emitted.map((event) => event.file), [replacementPath]);
  const aliases = diskAliases(config.stateFile);
  await aliases.load();
  assert.equal(aliases.resolvedHistory("claude", sourcePath).pending, false);
  assert.equal(aliases.recovery("claude", sourcePath), null);
});

test("Claude does not publish a replacement when durable alias persistence fails", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const nativeId = randomUUID();
  const replacementId = randomUUID();
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const replacementPath = join(dirname(sourcePath), `${replacementId}.jsonl`);
  const points = [
    { id: randomUUID(), text: "keep this turn", at: "retained-assistant" },
    { id: nativeId, text: "remove this turn", at: "prior-assistant" },
  ];
  const emitted = [];
  await mkdir(dirname(config.stateFile), { recursive: true });
  await writeFile(config.stateFile, JSON.stringify({ version: 1, aliases: {}, drafts: {} }), "utf8");
  const adapter = {
    capabilities: { fork: true },
    sessionId: sourceId,
    file: sourcePath,
    forked: null,
    async prompt() { return { disposition: "started" }; },
    async forkPoints() { return points.map(({ id, text }) => ({ id, text })); },
    async fork(pointId) {
      assert.equal(pointId, nativeId);
      this.forked = { from: sourceId, fromFile: sourcePath, at: "prior-assistant", file: replacementPath };
      await this.restart(replacementPath);
      return { text: "remove this turn" };
    },
    async restart(path) {
      await this.start(path, {});
      if (path === replacementPath) {
        await unlink(config.stateFile);
        await mkdir(config.stateFile);
      }
    },
    async switchSession(path) { await this.restart(path); },
    async history() { return [{ type: "user_message", text: "keep this turn", images: 0 }]; },
    async start(path) {
      this.file = path;
      this.sessionId = path.split("/").at(-1).replace(/\.jsonl$/, "");
      this.emit({ type: "session", id: this.sessionId, file: path });
    },
    emit(event) { emitted.push(event); },
  };
  enhanceClaudeRewindAdapter(adapter, { ...config, createRef: () => replacementId });

  await adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const [, point] = await adapter.forkPoints();
  await assert.rejects(
    adapter.prompt({ text: `${CLAUDE_REWIND_CONTROL_PREFIX}${point.id}`, images: [] }),
    /EISDIR|illegal operation on a directory/,
  );

  assert.equal(adapter.file, sourcePath, "the old native session remains active after persistence failure");
  assert.equal(adapter.forked, null, "a failed replacement does not leave a stale native fork intent in memory");
  assert.deepEqual(emitted.map((event) => event.file), [sourcePath], "the replacement session event is withheld");
});

test("Claude can rewind a still-pending native fork three times and resolves every old ref to the latest replacement", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const points = Array.from({ length: 6 }, (_, index) => ({
    id: randomUUID(),
    text: `turn ${index + 1}`,
    at: index === 0 ? null : `assistant-${index}`,
  }));
  let refNumber = 0;
  const createRef = () => `00000000-0000-4000-8000-${String(++refNumber).padStart(12, "0")}`;
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, "source transcript fixture", "utf8");
  const fixture = forkableAdapter({ sourcePath, sourceId, points });
  enhanceClaudeRewindAdapter(fixture.adapter, { ...config, createRef });

  const applyAt = async (index) => {
    await fixture.adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
    const listed = await fixture.adapter.forkPoints();
    assert.ok(listed.length > index);
    const selection = listed[index].id;
    const nativeId = decodeURIComponent(selection.slice(selection.indexOf("~") + 1));
    await fixture.adapter.prompt({ text: `${CLAUDE_REWIND_CONTROL_PREFIX}${selection}`, images: [] });
    assert.equal(fixture.forkCalls.at(-1), nativeId);
    assert.equal(fixture.adapter.sessionId, selection.slice(0, selection.indexOf("~")));
    return fixture.adapter.file;
  };

  const firstReplacement = await applyAt(3);
  const secondReplacement = await applyAt(2);
  const latestReplacement = await applyAt(1);
  const aliases = diskAliases(config.stateFile);
  await aliases.load();

  assert.equal(aliases.resolve("claude", sourcePath), latestReplacement);
  assert.equal(aliases.resolve("claude", firstReplacement), latestReplacement);
  assert.equal(aliases.resolve("claude", secondReplacement), latestReplacement);
  assert.deepEqual(fixture.forkCalls, [points[3].id, points[2].id, points[1].id],
    "each confirm applies its selected native UUID exactly once");
  assert.equal(aliases.resolvedHistory("claude", latestReplacement).sourcePath, secondReplacement,
    "the newest metadata keeps the direct previous ref for UI verification");
  assert.equal(aliases.resolvedHistory("claude", latestReplacement).forkSourcePath, sourcePath,
    "the actual native source file remains available for the next pending recovery");
  assert.equal(aliases.resolvedHistory("claude", latestReplacement).pending, true);
});

test("Claude rewind before the first user turn persists an empty replacement without inventing a native checkpoint", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const points = [
    { id: randomUUID(), text: "first user turn", at: null },
    { id: randomUUID(), text: "second user turn", at: "assistant-after-first" },
  ];
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, "source transcript fixture", "utf8");
  const fixture = forkableAdapter({ sourcePath, sourceId, points });
  enhanceClaudeRewindAdapter(fixture.adapter, { ...config, createRef: () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });

  await fixture.adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const [firstTurn] = await fixture.adapter.forkPoints();
  await fixture.adapter.prompt({ text: `${CLAUDE_REWIND_CONTROL_PREFIX}${firstTurn.id}`, images: [] });

  const aliases = diskAliases(config.stateFile);
  await aliases.load();
  const replacementPath = aliases.resolve("claude", sourcePath);
  assert.notEqual(replacementPath, sourcePath);
  assert.equal(fixture.adapter.file, replacementPath);
  assert.equal(fixture.adapter.forked, null, "there is no prior assistant to use as a fork checkpoint");
  assert.equal(aliases.resolvedHistory("claude", replacementPath).beforeAssistantId, null);
  assert.deepEqual(await fixture.adapter.history(), [], "the retained conversation before the first user turn is empty");
});

test("Claude rejects a cutpoint whose source history changed after listing and keeps the original session active", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const points = [
    { id: randomUUID(), text: "turn one", at: "assistant-one" },
    { id: randomUUID(), text: "turn two", at: "assistant-two" },
  ];
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, "source transcript fixture", "utf8");
  const fixture = forkableAdapter({ sourcePath, sourceId, points });
  enhanceClaudeRewindAdapter(fixture.adapter, { ...config, createRef: () => "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });

  await fixture.adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const [, selected] = await fixture.adapter.forkPoints();
  points[0] = { ...points[0], text: "source changed after listing" };
  await assert.rejects(
    fixture.adapter.prompt({ text: `${CLAUDE_REWIND_CONTROL_PREFIX}${selected.id}`, images: [] }),
    /history changed; load the rewind list again/i,
  );

  assert.equal(fixture.adapter.file, sourcePath);
  assert.equal(fixture.adapter.sessionId, sourceId);
  assert.deepEqual(fixture.forkCalls, [], "an invalidated selection never reaches Claude's native fork");
  assert.deepEqual(fixture.emitted, [], "the existing session remains the only published session");
});

test("Claude startup timeout withholds the replacement and restores the original session", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const points = [
    { id: randomUUID(), text: "kept", at: "assistant-kept" },
    { id: randomUUID(), text: "selected", at: "assistant-selected" },
  ];
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, "source transcript fixture", "utf8");
  let replacementPath = null;
  const fixture = forkableAdapter({ sourcePath, sourceId, points, failStart: (path) => path === replacementPath });
  enhanceClaudeRewindAdapter(fixture.adapter, { ...config, createRef: () => "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });

  await fixture.adapter.prompt({ text: CLAUDE_REWIND_LIST_CONTROL, images: [] });
  const [, selected] = await fixture.adapter.forkPoints();
  replacementPath = join(dirname(sourcePath), `${selected.id.slice(0, selected.id.indexOf("~"))}.jsonl`);
  await assert.rejects(
    fixture.adapter.prompt({ text: `${CLAUDE_REWIND_CONTROL_PREFIX}${selected.id}`, images: [] }),
    /Claude start timed out/,
  );

  assert.equal(fixture.adapter.file, sourcePath);
  assert.equal(fixture.adapter.sessionId, sourceId);
  assert.equal(fixture.adapter.forked, null);
  assert.deepEqual(fixture.emitted.map((event) => event.file), [sourcePath], "the replacement event is never released after a failed start");
  const aliases = diskAliases(config.stateFile);
  await aliases.load();
  assert.equal(aliases.resolve("claude", sourcePath), sourcePath, "an unverified replacement is not committed to the visible alias map");
});

test("Claude cold-start timeout does not publish or clear a saved pending replacement", async (t) => {
  const config = await configured(t);
  const sourceId = randomUUID();
  const replacementId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const sourcePath = join(dirname(config.stateFile), `${sourceId}.jsonl`);
  const replacementPath = join(dirname(sourcePath), `${replacementId}.jsonl`);
  const points = [
    { id: randomUUID(), text: "retained", at: "assistant-retained" },
    { id: randomUUID(), text: "removed", at: "assistant-removed" },
  ];
  await mkdir(dirname(sourcePath), { recursive: true });
  await writeFile(sourcePath, "source transcript fixture", "utf8");
  await seedPendingClaudeRecovery(config, sourcePath, replacementPath, sourceId, replacementId, points[1].id, points[1].at);
  const fixture = forkableAdapter({ sourcePath, sourceId, points, failStart: (path) => path === replacementPath });
  enhanceClaudeRewindAdapter(fixture.adapter, config);

  await assert.rejects(fixture.adapter.start(replacementPath, {}), /Claude start timed out/);

  assert.deepEqual(fixture.emitted, [], "the partially-started replacement is hidden behind the session event gate");
  assert.deepEqual(fixture.forkCalls, [], "cold recovery reconstructs the process arguments without applying another fork");
  const aliases = diskAliases(config.stateFile);
  await aliases.load();
  assert.equal(aliases.recovery("claude", sourcePath).replacementPath, replacementPath);
  assert.equal(aliases.resolvedHistory("claude", replacementPath).pending, true,
    "failed cold startup does not claim the new transcript was verified");
});
