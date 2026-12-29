import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { enhanceAgyRewindAdapter } from "../runtime/herdr-chat/host/agy-rewind.js";

class SyntheticReplayMapper {
  constructor() {
    this.pendingUser = null;
    this.inAssistant = false;
    this.blocks = [];
  }
  flushUser() {
    if (!this.pendingUser) return [];
    const user = this.pendingUser;
    this.pendingUser = null;
    return [{ type: "user_message", text: user.text, images: user.images.length, ...(user.images.length ? { imageBlocks: user.images } : {}), source: "composer" }];
  }
  onUpdate(update, { replay = false } = {}) {
    if (update.sessionUpdate === "user_message_chunk") {
      const events = this.inAssistant ? this.finishTurn({ stopReason: "stop" }) : [];
      this.pendingUser ??= { text: "", images: [] };
      if (update.content?.type === "text") this.pendingUser.text += update.content.text;
      if (update.content?.type === "image") this.pendingUser.images.push({ data: update.content.data, mimeType: update.content.mimeType });
      return events;
    }
    const events = replay ? this.flushUser() : [];
    if (update.sessionUpdate === "session_info_update") return [{ type: "session", name: update.title }];
    if (update.sessionUpdate === "current_mode_update") return [{ type: "permission_mode", mode: update.currentModeId }];
    if (update.sessionUpdate === "agent_message_chunk") {
      this.inAssistant = true;
      const last = this.blocks.at(-1);
      if (last?.type === "text") last.text += update.content?.text ?? "";
      else this.blocks.push({ type: "text", text: update.content?.text ?? "" });
      return [...events, { type: "assistant_delta", delta: update.content?.text ?? "" }];
    }
    if (update.sessionUpdate === "tool_call") {
      this.inAssistant = true;
      this.blocks.push({ type: "toolCall", callId: update.toolCallId, name: update.name });
      return [...events, { type: "tool_call", callId: update.toolCallId }];
    }
    return events;
  }
  finishTurn({ stopReason }) {
    const events = this.flushUser();
    if (!this.inAssistant) return events;
    events.push({ type: "assistant_end", content: this.blocks, stopReason });
    this.blocks = [];
    this.inAssistant = false;
    return events;
  }
}

function makeAdapter(options = {}) {
  const requests = [];
  const notifications = [];
  const fixtureTurns = [];
  let forkedSessionId = null;
  let selectedPointId = null;
  const process = {
    exited: false,
    async request(method, params) {
      requests.push({ method, params });
      if (method === "initialize") {
        return options.initializeResult ?? {
          agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
        };
      }
      if (method === "session/fork") {
        if (options.forkError) throw new Error("synthetic fork failure");
        selectedPointId = params?._meta?.jetbrains?.air?.fork?.messageId ?? null;
        forkedSessionId = options.sameSession ? "source-session" : "fork-session";
        return options.forkWithoutSessionId ? {} : { sessionId: forkedSessionId };
      }
      if (method === "session/load") {
        if (options.loadError) throw new Error("synthetic reload failure");
        if (options.onLoad) return options.onLoad(params, adapter);
        const targetIndex = fixtureTurns.findIndex((item) => item.replyId === selectedPointId);
        let loadedTurns;
        if (options.forkMode === "whole-session-copy") loadedTurns = fixtureTurns;
        else if (options.forkMode === "ignore-target") loadedTurns = fixtureTurns.slice(0, Math.min(fixtureTurns.length, targetIndex + 2));
        else loadedTurns = fixtureTurns.slice(0, targetIndex + 1);
        for (const item of loadedTurns) {
          update(adapter, params.sessionId, "user_message_chunk", { type: "text", text: item.text });
          if (item.requiresAttachments) update(adapter, params.sessionId, "user_message_chunk", { type: "image", data: "synthetic-image", mimeType: "image/png" });
          if (item.prelude) update(adapter, params.sessionId, "agent_message_chunk", { type: "text", text: item.prelude }, item.preludeId);
          if (item.toolCallId) {
            const toolCallId = options.mutateToolHistory ? "mutated-tool-call" : item.toolCallId;
            update(adapter, params.sessionId, "tool_call", null, null, { toolCallId, name: "read_file" });
          }
          if (options.splitReplyOnLoad) {
            const split = Math.max(1, Math.floor(item.reply.length / 2));
            update(adapter, params.sessionId, "agent_message_chunk", { type: "text", text: item.reply.slice(0, split) }, item.replyId);
            update(adapter, params.sessionId, "agent_message_chunk", { type: "text", text: item.reply.slice(split) }, item.replyId);
          } else update(adapter, params.sessionId, "agent_message_chunk", { type: "text", text: item.reply }, item.replyId);
        }
        return { sessionId: params.sessionId, title: "Verified fork" };
      }
      if (method === "session/prompt") {
        options.onPrompt?.(params, adapter);
        if (options.promptError) throw new Error("synthetic prompt failure");
        return options.promptResult ?? { stopReason: "end_turn" };
      }
      return {};
    },
    notify(method, params) { notifications.push({ method, params }); },
  };
  let adapter;
  adapter = {
    id: "agy",
    name: "Antigravity",
    sessionId: "source-session",
    opts: { cwd: "/synthetic/workspace" },
    activePrompt: false,
    aborting: false,
    asks: new Map(),
    fixtureTurns,
    mapper: new SyntheticReplayMapper(),
    loadedHistory: [{ type: "source_history" }],
    modelRef() { return { id: "synthetic" }; },
    proc: options.deferProcess ? null : process,
    onNotification() {},
    emit() {},
  };
  return { adapter, process, requests, notifications, fixtureTurns };
}

function update(adapter, sessionId, sessionUpdate, content, messageId, extra = {}) {
  adapter.onNotification("session/update", {
    sessionId,
    update: {
      sessionUpdate,
      content,
      ...(messageId ? { messageId } : {}),
      ...extra,
    },
  });
}

function turn(adapter, number, replyId, options = {}) {
  const sid = options.sessionId ?? adapter.sessionId;
  const item = { text: `question ${number}`, reply: `answer ${number}`, replyId, requiresAttachments: Boolean(options.image) };
  if (sid === adapter.sessionId) adapter.fixtureTurns.push(item);
  update(adapter, sid, "user_message_chunk", { type: "text", text: item.text });
  if (item.requiresAttachments) update(adapter, sid, "user_message_chunk", { type: "image", data: options.imageData ?? "synthetic-image", mimeType: "image/png" });
  if (options.toolCallId) {
    item.toolCallId = options.toolCallId;
    update(adapter, sid, "tool_call", null, null, { toolCallId: options.toolCallId, name: "read_file" });
  }
  update(adapter, sid, "agent_message_chunk", { type: "text", text: item.reply }, replyId);
}

async function enableAgyFork(adapter) {
  return adapter.proc.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
    clientInfo: { name: "synthetic-agy", version: "1.0" },
  }, 30000);
}

test("Agy rewind points pair each user turn with its completed reply and preceding reply message id", async () => {
  const { adapter } = makeAdapter();
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1", { image: true });
  turn(adapter, 2, "step-3");
  turn(adapter, 3, "step-5");

  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  assert.deepEqual(points, [
    { id: "context:0:step-1", text: "question 1", reply: "answer 1", exact: false, requiresAttachments: true, imageBlocks: [{ type: "image", data: "synthetic-image", mimeType: "image/png" }] },
    { id: "step-1", text: "question 2", reply: "answer 2", exact: true, requiresAttachments: false },
    { id: "step-3", text: "question 3", reply: "answer 3", exact: true, requiresAttachments: false },
  ]);
});

test("Agy exact points retain structured images from the selected user update only", async () => {
  const { adapter } = makeAdapter();
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1", { image: true, imageData: Buffer.from("image A").toString("base64") });
  turn(adapter, 2, "step-3", { image: true, imageData: Buffer.from("image B").toString("base64") });
  turn(adapter, 3, "step-5");
  const points = await adapter.acpRewind.listPoints(adapter.sessionId);
  assert.deepEqual(points.map((point) => point.imageBlocks ?? []), [
    [{ type: "image", data: Buffer.from("image A").toString("base64"), mimeType: "image/png" }],
    [{ type: "image", data: Buffer.from("image B").toString("base64"), mimeType: "image/png" }],
    [],
  ]);
});

test("Agy live accepted prompts are listable without user_message_chunk notifications", async () => {
  const { adapter } = makeAdapter({
    onPrompt(_params, target) {
      update(target, target.sessionId, "agent_message_chunk", { type: "text", text: "live answer" }, "live-step-1");
    },
  });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  await adapter.proc.request("session/prompt", {
    sessionId: adapter.sessionId,
    prompt: [{ type: "text", text: "live question" }],
  });

  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  assert.deepEqual(points, [
    { id: "context:0:live-step-1", text: "live question", reply: "live answer", exact: false, requiresAttachments: false },
  ]);
});

test("Agy rewind reply keeps only the final assistant message after a tool event", async () => {
  const { adapter } = makeAdapter();
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  update(adapter, adapter.sessionId, "user_message_chunk", { type: "text", text: "question" });
  update(adapter, adapter.sessionId, "agent_message_chunk", { type: "text", text: "pre-tool explanation" }, "step-before-tool");
  update(adapter, adapter.sessionId, "tool_call", null, null, { toolCallId: "tool-1", name: "read_file" });
  update(adapter, adapter.sessionId, "agent_message_chunk", { type: "text", text: "final " }, "step-final");
  update(adapter, adapter.sessionId, "agent_message_chunk", { type: "text", text: "answer" }, "step-final");

  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  assert.deepEqual(points, [
    { id: "context:0:step-final", text: "question", reply: "final answer", exact: false, requiresAttachments: false },
  ]);
});

test("Agy reload replaces same-session rewind state instead of appending replayed turns", async () => {
  const { adapter } = makeAdapter({
    onLoad(params, target) {
      update(target, params.sessionId, "user_message_chunk", { type: "text", text: "reloaded question\n\n[[herdr:rewind-context v=1 rounds=1]]\nprior round\n[[/herdr:rewind-context]]" });
      update(target, params.sessionId, "agent_message_chunk", { type: "text", text: "reloaded answer" }, "reload-step-1");
      return { sessionId: params.sessionId };
    },
  });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, "step-3");

  await adapter.proc.request("session/load", { sessionId: adapter.sessionId });

  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  assert.deepEqual(points, [
    { id: "context:0:reload-step-1", text: "reloaded question\n\n[[herdr:rewind-context v=1 rounds=1]]\nprior round\n[[/herdr:rewind-context]]", reply: "reloaded answer", exact: false, requiresAttachments: false },
  ]);
});

test("Agy keeps raw accepted prompt text for the Host's shared rewind cleaner", async () => {
  const { adapter } = makeAdapter({
    onPrompt(_params, target) {
      update(target, target.sessionId, "agent_message_chunk", { type: "text", text: "answer" }, "step-1");
    },
  });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  await adapter.proc.request("session/prompt", {
    sessionId: adapter.sessionId,
    prompt: [{ type: "text", text: "manual correction\n\n[[herdr:rewind-context v=1 rounds=1]]\nprior round\n[[/herdr:rewind-context]]" }],
  });

  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  assert.equal(points[0].text, "manual correction\n\n[[herdr:rewind-context v=1 rounds=1]]\nprior round\n[[/herdr:rewind-context]]");
});

test("Agy cancelled, failed, and replyless live prompts do not become rewind points", async () => {
  for (const options of [
    {
      promptResult: { stopReason: "cancelled" },
      onPrompt(_params, target) {
        update(target, target.sessionId, "agent_message_chunk", { type: "text", text: "cancelled answer" }, "cancelled-step");
      },
    },
    { promptResult: { stopReason: "end_turn" } },
    {
      promptResult: { stopReason: "end_turn" },
      onPrompt(_params, target) {
        update(target, target.sessionId, "agent_message_chunk", { type: "text", text: "partial explanation" }, "partial-step");
        update(target, target.sessionId, "tool_call", null, null, { toolCallId: "tool-1", name: "read_file" });
      },
    },
    {
      aborting: true,
      onPrompt(_params, target) {
        update(target, target.sessionId, "agent_message_chunk", { type: "text", text: "aborted answer" }, "aborted-step");
      },
    },
    {
      promptError: true,
      onPrompt(_params, target) {
        update(target, target.sessionId, "agent_message_chunk", { type: "text", text: "failed answer" }, "failed-step");
      },
    },
  ]) {
    const { adapter } = makeAdapter(options);
    enhanceAgyRewindAdapter(adapter);
    await enableAgyFork(adapter);
    adapter.aborting = options.aborting === true;
    const request = adapter.proc.request("session/prompt", {
      sessionId: adapter.sessionId,
      prompt: [{ type: "text", text: "uncertain question" }],
    });
    if (options.promptError) await assert.rejects(request, /synthetic prompt failure/);
    else await request;
    adapter.aborting = false;
    assert.deepEqual(await adapter.acpRewind.listPoints(adapter.sessionId), []);
  }
});

test("Agy accepts consecutive live turns once even when the CLI echoes each user message", async () => {
  const { adapter } = makeAdapter({
    onPrompt(params, target) {
      const text = params.prompt.find((block) => block.type === "text")?.text ?? "";
      const number = text.endsWith("1") ? 1 : 2;
      const item = { text, reply: `answer ${number}`, replyId: `step-${number}`, requiresAttachments: false };
      if (number === 1) Object.assign(item, { prelude: "discard this", preludeId: "draft-step", toolCallId: "tool-1" });
      target.fixtureTurns.push(item);
      update(target, target.sessionId, "user_message_chunk", { type: "text", text });
      if (number === 1) {
        update(target, target.sessionId, "agent_message_chunk", { type: "text", text: item.prelude }, item.preludeId);
        update(target, target.sessionId, "tool_call", null, null, { toolCallId: "tool-1", name: "read_file" });
      }
      update(target, target.sessionId, "agent_message_chunk", { type: "text", text: `answer ${number}` }, `step-${number}`);
    },
  });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  for (const text of ["live question 1", "live question 2"]) {
    await adapter.proc.request("session/prompt", {
      sessionId: adapter.sessionId,
      prompt: [{ type: "text", text }],
    });
  }

  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  assert.deepEqual(points, [
    { id: "context:0:step-1", text: "live question 1", reply: "answer 1", exact: false, requiresAttachments: false },
    { id: "step-1", text: "live question 2", reply: "answer 2", exact: true, requiresAttachments: false },
  ]);

  const staged = await adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[1].id });
  assert.deepEqual(staged.history, [
    { id: "step-1", text: "live question 1", reply: "answer 1", requiresAttachments: false },
  ]);
});

test("Agy exact cuts distinguish duplicate user text by their preceding assistant message id", async () => {
  const { adapter } = makeAdapter();
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  const rounds = [
    ["question 1", "answer 1", "step-1"],
    ["duplicate question", "answer 2", "step-3"],
    ["question 3", "answer 3", "step-5"],
    ["duplicate question", "answer 4", "step-7"],
    ["question 5", "answer 5", "step-9"],
    ["question 6", "answer 6", "step-11"],
  ];
  for (const [text, reply, replyId] of rounds) {
    adapter.fixtureTurns.push({ text, reply, replyId, requiresAttachments: false });
    update(adapter, adapter.sessionId, "user_message_chunk", { type: "text", text });
    update(adapter, adapter.sessionId, "agent_message_chunk", { type: "text", text: reply }, replyId);
  }

  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  assert.equal(points[3].id, "step-5");
  assert.equal(points[3].text, "duplicate question");
  assert.equal(points[3].reply, "answer 4");
  const staged = await adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[3].id });
  assert.deepEqual(staged.history.map(({ text, reply }) => ({ text, reply })), [
    { text: "question 1", reply: "answer 1" },
    { text: "duplicate question", reply: "answer 2" },
    { text: "question 3", reply: "answer 3" },
  ]);
});

test("Agy exact apply stages a fork only after loading and matching the selected history prefix", async () => {
  const { adapter, process, requests, notifications } = makeAdapter({ deferProcess: true });
  enhanceAgyRewindAdapter(adapter);
  adapter.proc = process;
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, "step-3");
  turn(adapter, 3, "step-5");
  turn(adapter, 4, "step-7");
  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  const staged = await adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[3].id });

  assert.equal(requests[0].method, "initialize");
  assert.deepEqual(requests[0].params.clientCapabilities, {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    elicitation: { form: {} },
    session: { cursors: true },
    _meta: { jetbrains: { air: { version: 1, capabilities: [] } } },
  });
  assert.deepEqual(notifications, [{ method: "initialized", params: {} }]);
  assert.equal(requests[1].method, "session/fork");
  assert.deepEqual(requests[1].params, {
    sessionId: "source-session",
    cwd: "/synthetic/workspace",
    mcpServers: [],
    _meta: { jetbrains: { air: { fork: { version: 1, messageId: "step-5" } } } },
  });
  assert.equal(requests[2].method, "session/load");
  assert.deepEqual(staged.history, [
    { id: "step-1", text: "question 1", reply: "answer 1", requiresAttachments: false },
    { id: "step-3", text: "question 2", reply: "answer 2", requiresAttachments: false },
    { id: "step-5", text: "question 3", reply: "answer 3", requiresAttachments: false },
  ]);
  assert.equal(staged.sessionId, "fork-session");
  assert.equal(staged.sessionRef, join(homedir(), ".gemini", "antigravity-cli", "conversations", "fork-session.db"));
  assert.equal(adapter.acpRewind.sessionRef("fork-session"), staged.sessionRef);
  assert.equal(adapter.sessionId, "source-session", "the verified child is staged until Host persists its replacement link");
  assert.deepEqual(adapter.loadedHistory, [{ type: "source_history" }], "staging keeps Host's history on the current source");
  staged.commit();
  assert.equal(adapter.sessionId, "fork-session");
  const loadedUsers = adapter.loadedHistory.filter((event) => event.type === "user_message");
  const loadedReplies = adapter.loadedHistory.filter((event) => event.type === "assistant_end");
  assert.deepEqual(loadedUsers.map((event) => event.text), ["question 1", "question 2", "question 3"]);
  assert.deepEqual(loadedReplies.map((event) => event.content), [
    [{ type: "text", text: "answer 1" }],
    [{ type: "text", text: "answer 2" }],
    [{ type: "text", text: "answer 3" }],
  ]);
});

test("Agy points without the previous assistant message id remain context-only", async () => {
  const { adapter, requests } = makeAdapter();
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, null);
  turn(adapter, 3, "step-5");

  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  assert.equal(points[0].exact, false, "the first turn has no preceding reply cutpoint");
  assert.equal(points[2].exact, false, "a missing preceding message id cannot become a guessed exact cutpoint");
  await assert.rejects(adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[2].id }), {
    category: "unsupported-cut",
    rewindReason: "unvalidated-cutpoint",
  });
  assert.equal(requests.some((entry) => entry.method === "session/fork"), false);
});

test("Agy whole-session copies are rejected when session/load contains turns after the cut", async () => {
  const { adapter, requests } = makeAdapter({ forkMode: "whole-session-copy" });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, "step-3");
  turn(adapter, 3, "step-5");
  turn(adapter, 4, "step-7");
  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  await assert.rejects(
    adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[3].id }),
    (error) => {
      assert.equal(error.category, "unsupported-cut");
      assert.equal(error.rewindReason, "history-mismatch");
      assert.equal(error.rejectedSessionId, "fork-session");
      assert.equal(error.rejectedSessionRef, join(homedir(), ".gemini", "antigravity-cli", "conversations", "fork-session.db"));
      return true;
    },
  );

  assert.equal(requests.filter((entry) => entry.method === "session/load").length, 1);
  assert.equal(adapter.sessionId, "source-session", "an unverified whole-session copy cannot replace the current session");
  await adapter.proc.request("session/prompt", { sessionId: adapter.sessionId, prompt: [{ type: "text", text: "source still active" }] });
  assert.equal(requests.at(-1).params.sessionId, "source-session", "the original session remains usable after verification rejects its child");
});

test("Agy forks that ignore the requested message id are rejected", async () => {
  const { adapter } = makeAdapter({ forkMode: "ignore-target" });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, "step-3");
  turn(adapter, 3, "step-5");
  turn(adapter, 4, "step-7");
  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  await assert.rejects(adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[3].id }), {
    category: "unsupported-cut",
    rewindReason: "history-mismatch",
  });
  assert.equal(adapter.sessionId, "source-session");
});

test("Agy compares the full mapper replay, including tool history, before accepting a fork", async () => {
  const { adapter } = makeAdapter({ mutateToolHistory: true });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1", { toolCallId: "tool-1" });
  turn(adapter, 2, "step-3");
  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  await assert.rejects(adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[1].id }), {
    category: "unsupported-cut",
    rewindReason: "replay-mismatch",
  });
  assert.equal(adapter.sessionId, "source-session");
});

test("Agy accepts equivalent assistant content when session/load changes stream chunking", async () => {
  const { adapter } = makeAdapter({ splitReplyOnLoad: true });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, "step-3");
  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  const staged = await adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[1].id });

  assert.equal(staged.history.length, 1);
  assert.equal(staged.history[0].reply, "answer 1");
  staged.commit();
  assert.equal(adapter.sessionId, "fork-session");
});

test("Agy session/load failure leaves the source session active and reports provider failure", async () => {
  const { adapter, requests } = makeAdapter({ loadError: true });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, "step-3");
  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  await assert.rejects(
    adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[1].id }),
    (error) => {
      assert.equal(error.category, "provider-error");
      assert.equal(error.rewindReason, "session-load-failed");
      assert.equal(error.rejectedSessionId, "fork-session");
      assert.equal(error.rejectedSessionRef, join(homedir(), ".gemini", "antigravity-cli", "conversations", "fork-session.db"));
      return true;
    },
  );

  assert.deepEqual(requests.filter((entry) => entry.method === "session/load").map((entry) => entry.params.sessionId), ["fork-session"]);
  assert.equal(adapter.sessionId, "source-session");
});

test("Agy exact targets become stale if the source receives another update", async () => {
  const { adapter, requests } = makeAdapter();
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, "step-3");
  const points = await adapter.acpRewind.listPoints(adapter.sessionId);
  turn(adapter, 3, "step-5");

  await assert.rejects(adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[1].id }), {
    category: "stale-target",
    rewindReason: "session-advanced",
  });
  assert.equal(requests.some((entry) => entry.method === "session/fork"), false);
  assert.equal(adapter.sessionId, "source-session");
});

test("Agy exact apply refuses a busy session and consumes the selected reference", async () => {
  const { adapter, requests } = makeAdapter();
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, "step-3");
  const points = await adapter.acpRewind.listPoints(adapter.sessionId);
  adapter.activePrompt = true;

  await assert.rejects(adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[1].id }), {
    category: "provider-error",
    rewindReason: "busy",
  });
  adapter.activePrompt = false;
  await assert.rejects(adapter.acpRewind.applyExact({ sourceSessionId: adapter.sessionId, pointId: points[1].id }), {
    category: "unsupported-cut",
    rewindReason: "unvalidated-cutpoint",
  });
  assert.equal(requests.some((entry) => entry.method === "session/fork"), false);
});

test("Agy points stay context-only unless initialize advertises load and message-level fork", async () => {
  const { adapter } = makeAdapter({
    initializeResult: { agentCapabilities: { loadSession: true, sessionCapabilities: {} } },
  });
  enhanceAgyRewindAdapter(adapter);
  await enableAgyFork(adapter);
  turn(adapter, 1, "step-1");
  turn(adapter, 2, "step-3");

  const points = await adapter.acpRewind.listPoints(adapter.sessionId);

  assert.equal(points[0].exact, false);
  assert.equal(points[1].exact, false);
});

test("Agy rewind list validates that the source session is still active", async () => {
  const { adapter } = makeAdapter();
  enhanceAgyRewindAdapter(adapter);

  await assert.rejects(adapter.acpRewind.listPoints("other-session"), {
    category: "stale-target",
    rewindReason: "source-session-changed",
  });
  adapter.proc = null;
  await assert.rejects(adapter.acpRewind.listPoints("source-session"), {
    category: "missing-session",
    rewindReason: "missing-session",
  });
});
