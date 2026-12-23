import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { AcpProcess } from "../runtime/herdr-chat/host/acp-adapter.js";
import { answerAgyElicitation, handleAgyElicitationRequest } from "../runtime/herdr-chat/host/agy-elicitation.js";
import { normalizeAgyCommands } from "../runtime/herdr-chat/host/agy-skills.js";
import { enhanceAgyAdapter } from "../runtime/herdr-chat/host/agy-orchestrator.js";
import { loadProviderFactories } from "../runtime/herdr-chat/host/providers-loader.js";

const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `host bundle should contain ${startMarker} .. ${endMarker}`);
  return source.slice(start, end);
}

const toolsCode = sliceBetween("// host/tools.ts", "// host/imagesize.ts").replace(/^import .*$/m, "");
const hostTools = vm.runInNewContext(
  `${toolsCode}\n({ str, num, firstLine, diffFromEdits, relPath, prettyArgs });`,
  { relative: path.relative, isAbsolute: path.isAbsolute, Buffer },
);

const agyToolsCode = sliceBetween("// host/providers/agy/tools.ts", "// host/providers/agy/adapter.ts");
const { AGY_TOOLS } = vm.runInNewContext(
  `${agyToolsCode}\n({ AGY_TOOLS });`,
  { ...hostTools, Buffer, console },
);

const agyMapperCode = sliceBetween("// host/providers/agy/mapper.ts", "// host/providers/agy/tools.ts");
const { AgyMapper, mapStopReason, mapUsage } = vm.runInNewContext(
  `${agyMapperCode}\n({ AgyMapper, mapStopReason, mapUsage });`,
  { str: hostTools.str, num: hostTools.num, firstLine: hostTools.firstLine, Date, console },
);

const agyAdapterCode = sliceBetween("var CLIENT_NAME2 = ", "// host/providers/pi/tui.ts");
class TestAgentError extends Error {
  constructor(message, agentExited = false) {
    super(message);
    this.agentExited = agentExited;
  }
}
class TestRpcError extends TestAgentError {}
const { AgyAdapter } = vm.runInNewContext(
  `${agyAdapterCode}\n({ AgyAdapter });`,
  {
    process,
    Buffer,
    console,
    Date,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    readFileSync13: readFileSync,
    basename7: path.basename,
    join16: path.join,
    homedir4: os.homedir,
    AgyProcess: AcpProcess,
    AgyMapper,
    mapStopReason,
    mapUsage,
    AGY_TOOLS,
    AgentError: TestAgentError,
    RpcError: TestRpcError,
    handleAgyElicitationRequest,
    answerAgyElicitation,
    normalizeAgyCommands,
    agentEnv: (extra = {}) => ({ ...process.env, HERDR_CHAT_HOST: "1", ...extra }),
    ...hostTools,
  },
);

const MODELS = [
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { modelId: "gemini-pro-orchestrator-carbon", name: "Orchestrator (Carbon)" },
  { modelId: "gemini-neon-high", name: "Gemini Neon High" },
  { modelId: "gemini-neon-medium", name: "Gemini Neon Medium" },
  { modelId: "gemini-carbon-high", name: "Gemini Carbon High" },
  { modelId: "gemini-helium-high", name: "Gemini Helium High" },
  { modelId: "gemini-hydrogen-high", name: "Gemini Hydrogen High" },
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon High" },
  { modelId: "gemini-3.1-pro-neon", name: "Gemini 3.1 Pro Neon" },
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen High" },
  { modelId: "claude-opus-4", name: "Claude Opus 4" },
  { modelId: "claude-4-6-opus", name: "Claude 4.6 Opus" },
  { modelId: "claude-sonnet-4", name: "Claude Sonnet 4" },
  { modelId: "claude-3-7-sonnet", name: "Claude 3.7 Sonnet" },
  { modelId: "gpt-5", name: "GPT-5" },
];

const fixture = String.raw`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "orchestrator-neon";
const capture = process.argv[3];
const marker = capture + ".started";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const record = (value) => appendFileSync(capture, JSON.stringify({ pid: process.pid, ...value }) + "\n");

const MODELS = [
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { modelId: "gemini-pro-orchestrator-carbon", name: "Orchestrator (Carbon)" },
  { modelId: "gemini-neon-high", name: "Gemini Neon High" },
  { modelId: "gemini-neon-medium", name: "Gemini Neon Medium" },
  { modelId: "gemini-carbon-high", name: "Gemini Carbon High" },
  { modelId: "gemini-helium-high", name: "Gemini Helium High" },
  { modelId: "gemini-hydrogen-high", name: "Gemini Hydrogen High" },
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon High" },
  { modelId: "gemini-3.1-pro-neon", name: "Gemini 3.1 Pro Neon" },
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen High" },
  { modelId: "claude-opus-4", name: "Claude Opus 4" },
  { modelId: "claude-4-6-opus", name: "Claude 4.6 Opus" },
  { modelId: "claude-sonnet-4", name: "Claude Sonnet 4" },
  { modelId: "claude-3-7-sonnet", name: "Claude 3.7 Sonnet" },
  { modelId: "gpt-5", name: "GPT-5" },
];
const MODE_OPTIONS = [
  { id: "default", name: "Ask" },
  { id: "accept-edits", name: "Accept edits" },
  { id: "auto", name: "Auto" },
  { id: "plan", name: "Plan" },
];

if (mode === "reload-fail-all" && existsSync(marker)) {
  record({ event: "exit-on-start" });
  process.exit(1);
}
if (mode === "reload-fail-all") writeFileSync(marker, "started\n");

const previousInitializes = (() => {
  try {
    return readFileSync(capture, "utf8").split("\n").filter((line) => line.includes('"method":"initialize"')).length;
  } catch {
    return 0;
  }
})();
const isFirstProcess = previousInitializes === 0;
const initialModel = mode === "live-state"
  ? (isFirstProcess ? "gemini-pro-orchestrator-carbon" : "gemini-pro-orchestrator-neon")
  : mode === "orchestrator-carbon"
    ? "gemini-pro-orchestrator-carbon"
    : mode === "plain"
      ? "gpt-5"
      : "gemini-pro-orchestrator-neon";
let currentModel = initialModel;
let currentModeId = mode === "live-state" && isFirstProcess ? "plan" : "default";

const isOrchestrator = (id) => /^gemini-pro-orchestrator/i.test(id) || /^Orchestrator\b/i.test(id);

const optionsFor = (modelId) => {
  const modelOption = {
    id: "model",
    category: "model",
    name: "Model",
    options: MODELS.map((model) => ({ value: model.modelId, name: model.name })),
    currentValue: modelId,
  };
  if (isOrchestrator(modelId)) return [modelOption];
  return [modelOption, {
    id: "thought_level",
    category: "thought_level",
    name: "Thinking",
    currentValue: "high",
    options: [{ name: "Levels", values: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }],
  }];
};
const sessionPayload = (sessionId) => ({
  sessionId,
  configOptions: optionsFor(currentModel),
  models: { availableModels: MODELS, currentModelId: currentModel },
  ...(mode === "live-state" ? { modes: { availableModes: MODE_OPTIONS, currentModeId } } : {}),
});
const nextSessionId = () => {
  let count = 0;
  try {
    count = readFileSync(capture, "utf8").split("\n").filter((line) => line.includes('"method":"session/new"')).length;
  } catch {}
  return "session-" + (count + 1);
};

const lines = createInterface({ input: process.stdin });
let pendingPromptId = null;
lines.on("close", () => process.exit(0));
process.stdin.on("end", () => process.exit(0));

lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = message;
  if (method === "initialize") {
    record({ method, params });
    send({ id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.2.3" }, agentCapabilities: { promptCapabilities: { image: true } } } });
    return;
  }
  if (method === "session/new") {
    const sessionId = nextSessionId();
    record({ method, params });
    send({ id, result: sessionPayload(sessionId) });
    return;
  }
  if (method === "session/load") {
    record({ method, params });
    if (mode === "reload-fail-load") {
      send({ id, error: { code: -32000, message: "cannot reload session" } });
      return;
    }
    const respond = () => send({ id, result: sessionPayload(params.sessionId) });
    if (mode === "slow-load") {
      setTimeout(respond, 300);
      return;
    }
    if (mode === "stop-recovery-slow") {
      setTimeout(respond, 700);
      return;
    }
    if (mode === "heartbeat-load") {
      setTimeout(respond, 2200);
      return;
    }
    respond();
    return;
  }
  if (method === "session/set_config_option") {
    record({ method, params });
    if (params.configId === "model") currentModel = params.value;
    send({ id, result: { configOptions: optionsFor(currentModel), models: { availableModels: MODELS, currentModelId: currentModel } } });
    return;
  }
  if (method === "session/set_model") {
    record({ method, params });
    if (typeof params.modelId === "string") currentModel = params.modelId;
    send({ id, result: { configOptions: optionsFor(currentModel), models: { availableModels: MODELS, currentModelId: currentModel } } });
    return;
  }
  if (method === "session/set_mode") {
    record({ method, params });
    if (typeof params.modeId === "string") currentModeId = params.modeId;
    send({ id, result: {} });
    return;
  }
  if (method === "session/prompt") {
    record({ method, params });
    const text = (params.prompt ?? []).find((block) => block?.type === "text")?.text ?? "";
    if (text.includes("emit-usage")) {
      send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 12000, size: 1000000 } } });
    }
    if (text.includes("emit-steps")) {
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "steps-1",
            name: "update_steps",
            args: { steps: [{ text: "Inspect files", status: "completed" }, { text: "Patch code", status: "in_progress" }] },
          },
        },
      });
    }
    if ((["hang-prompt", "stop-recovery-slow"].includes(mode) && isFirstProcess)
      || (mode === "reload-fail-all" && isFirstProcess && text === "hang")) {
      pendingPromptId = id;
      return;
    }
    if (mode === "prompt-cancel") {
      pendingPromptId = id;
      return;
    }
    if (mode === "late-prompt" && text === "hang-old") {
      setTimeout(() => send({ id, result: { stopReason: "end_turn" } }), 5500);
      return;
    }
    if (mode === "late-prompt" && text === "long-turn") {
      setTimeout(() => send({ id, result: { stopReason: "end_turn" } }), 5300);
      return;
    }
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  if (method === "session/cancel") {
    record({ method, params });
    if (mode === "prompt-cancel" && pendingPromptId != null) {
      const promptId = pendingPromptId;
      pendingPromptId = null;
      setTimeout(() => send({ id: promptId, result: { stopReason: "cancelled" } }), 25);
    }
    return;
  }
  send({ id, result: {} });
});
`;

async function makeAgy(t, {
  mode = "orchestrator-neon",
  settings = null,
  rawSettings = null,
  cwd,
} = {}) {
  const directory = await mkdtemp(path.join(tmpdirRoot(), "herdr-agy-orchestrator-"));
  const script = path.join(directory, "acp-agent.mjs");
  const capture = path.join(directory, "capture.jsonl");
  const wrapper = path.join(directory, "fake-agy");
  const settingsDir = path.join(directory, "settings");
  const settingsPath = path.join(settingsDir, "settings.json");
  await mkdir(settingsDir, { recursive: true });
  await writeFile(script, fixture);
  await writeFile(wrapper, `#!/bin/sh\nshift\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(wrapper, 0o755);
  if (rawSettings != null) await writeFile(settingsPath, rawSettings, "utf8");
  else if (settings != null) await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");

  const events = [];
  const adapter = enhanceAgyAdapter(new AgyAdapter({
    command: wrapper,
    args: [mode, capture],
    cwd: cwd ?? directory,
  }));
  const host = {
    emit: (event) => events.push(event),
    log: () => {},
  };
  const previousSettings = process.env.AGY_SETTINGS_PATH;
  process.env.AGY_SETTINGS_PATH = settingsPath;
  const restore = () => {
    if (previousSettings === undefined) delete process.env.AGY_SETTINGS_PATH;
    else process.env.AGY_SETTINGS_PATH = previousSettings;
  };
  t.after(async () => {
    restore();
    await adapter.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  return { adapter, capture, directory, events, host, settingsPath, restore, wrapper };
}

const tmpdirRoot = () => os.tmpdir();

async function records(capture) {
  try {
    const text = await readFile(capture, "utf8");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

const lastCapabilities = (events) => events.findLast((event) => event.type === "capabilities")?.capabilities ?? null;

const settle = async (adapter) => {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (!adapter.activePrompt) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

const waitFor = async (predicate, message, timeout = 8000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(message);
};

test("Stop recovers the same session and holds a follow-up prompt until reconnect finishes", async (t) => {
  const state = await makeAgy(t, { mode: "stop-recovery-slow" });
  await state.adapter.start(null, state.host);
  const sessionId = state.adapter.sessionId;
  const originalProc = state.adapter.proc;
  await state.adapter.prompt({ id: "p1", text: "quota exhausted", images: [] });
  assert.equal(state.adapter.activePrompt, true);

  const stopPressedAt = Date.now();
  state.adapter.abort();
  await new Promise((resolve) => setTimeout(resolve, 2500));
  state.adapter.abort();
  await waitFor(async () => {
    const log = await records(state.capture);
    return log.filter((entry) => entry.method === "session/load").length === 1
      && log.filter((entry) => entry.method === "initialize").length === 2
      && state.adapter.proc !== originalProc;
  }, "repeating Stop should not delay reconnect beyond the original five-second timeout", 3500);
  assert.ok(Date.now() - stopPressedAt < 6000, "repeating Stop keeps the first recovery deadline");

  const nextPrompt = state.adapter.prompt({ id: "p2", text: "after restart", images: [] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  let log = await records(state.capture);
  assert.equal(log.some((entry) => entry.method === "session/prompt" && entry.params.prompt?.[0]?.text === "after restart"), false,
    "the follow-up prompt waits while session/load is still pending");
  assert.equal((await nextPrompt).disposition, "started", "the follow-up prompt starts after reconnect finishes");

  log = await records(state.capture);
  const loads = log.filter((entry) => entry.method === "session/load");
  assert.equal(loads[0].params.sessionId, sessionId);
  assert.equal(state.adapter.sessionId, sessionId);
  assert.equal(state.events.filter((event) => event.type === "run_settled" && event.aborted).length, 1);
  assert.equal(state.events.some((event) => event.type === "notice" && /could not reload|did not respond/i.test(event.text)), false);

  await settle(state.adapter);
  assert.equal(state.adapter.activePrompt, false, "a prompt is accepted after the session reconnects");
});

test("a prompt that settles after Stop does not restart AGY", async (t) => {
  const state = await makeAgy(t, { mode: "prompt-cancel" });
  await state.adapter.start(null, state.host);
  const originalProc = state.adapter.proc;
  await state.adapter.prompt({ id: "p1", text: "cancel me", images: [] });
  state.adapter.abort();
  await waitFor(() => !state.adapter.activePrompt, "the cancellation response should settle the prompt");
  assert.equal(state.events.filter((event) => event.type === "run_settled" && event.aborted).length, 1);

  await new Promise((resolve) => setTimeout(resolve, 5200));
  assert.equal(state.adapter.proc, originalProc, "normal cancellation never restarts the process");
  assert.equal((await records(state.capture)).filter((entry) => entry.method === "initialize").length, 1);
});

test("a session switch makes the old Stop timer and delayed response harmless", async (t) => {
  const state = await makeAgy(t, { mode: "late-prompt" });
  await state.adapter.start(null, state.host);
  const originalProc = state.adapter.proc;
  await state.adapter.prompt({ id: "p1", text: "hang-old", images: [] });
  state.adapter.abort();
  await state.adapter.switchSession("session-switched");
  assert.equal(state.adapter.sessionId, "session-switched");

  assert.equal((await state.adapter.prompt({ id: "p2", text: "new turn", images: [] })).disposition, "started");
  await settle(state.adapter);
  await new Promise((resolve) => setTimeout(resolve, 5600));

  assert.equal(state.adapter.proc, originalProc, "the previous session's timer cannot restart the switched session");
  assert.equal(state.adapter.sessionId, "session-switched");
  assert.equal((await records(state.capture)).filter((entry) => entry.method === "initialize").length, 1);
  assert.equal(state.events.filter((event) => event.type === "run_settled").length, 1, "the delayed old response cannot settle the new turn twice");
});

test("a non-stopped long prompt is not subject to the Stop recovery timeout", async (t) => {
  const state = await makeAgy(t, { mode: "late-prompt" });
  await state.adapter.start(null, state.host);
  const originalProc = state.adapter.proc;
  await state.adapter.prompt({ id: "p1", text: "long-turn", images: [] });

  await new Promise((resolve) => setTimeout(resolve, 5100));
  assert.equal(state.adapter.activePrompt, true, "a long prompt remains active when the user has not pressed Stop");
  assert.equal(state.adapter.proc, originalProc);
  assert.equal((await records(state.capture)).filter((entry) => entry.method === "initialize").length, 1);
  await waitFor(() => !state.adapter.activePrompt, "the long prompt should settle on its own", 1500);
});

test("a failed Stop recovery shows an error and exits the dead host", async (t) => {
  const state = await makeAgy(t, { mode: "reload-fail-all" });
  await state.adapter.start(null, state.host);
  await state.adapter.prompt({ id: "p1", text: "hang", images: [] });
  state.adapter.abort();

  await waitFor(
    () => state.events.some((event) => event.type === "notice" && /could not reconnect|could not reload/i.test(event.text)),
    "a failed reconnect should produce a visible error notice",
  );
  assert.equal(state.events.filter((event) => event.type === "exited").length, 1);
  assert.equal(state.adapter.alive, false);
  assert.equal(state.events.filter((event) => event.type === "run_settled" && event.aborted).length, 1);
});

test("controller dispose waits for an in-flight Stop recovery and then disposes the reconnected process", async (t) => {
  const state = await makeAgy(t, { mode: "stop-recovery-slow" });
  await state.adapter.start(null, state.host);
  await state.adapter.prompt({ id: "p1", text: "quota exhausted", images: [] });
  let disposePromise = null;
  state.host.emit = (event) => {
    state.events.push(event);
    if (event.type === "run_settled" && event.aborted) disposePromise = state.adapter.dispose();
  };

  state.adapter.abort();
  await waitFor(() => disposePromise != null, "the controller should request dispose after Stop settles");
  await disposePromise;
  assert.equal(state.adapter.alive, false, "controller disposal happens after the recovery instead of racing its session/load");
  const log = await records(state.capture);
  assert.equal(log.filter((entry) => entry.method === "initialize").length, 2, "the recovery process is started only once");
  assert.equal(log.filter((entry) => entry.method === "session/load").length, 1, "the controller does not trigger a second session reload");
});

test("providers-loader enhances the native agy adapter (plan handoff tool presentation)", async () => {
  const factories = await loadProviderFactories({
    nativeHooks: {
      agy: { create: (opts) => new AgyAdapter(opts), tuiSession: () => null },
    },
  });
  const adapter = factories.agy.create({ command: "agy", args: [], cwd: "/repo" });
  const presented = adapter.tools.present("exit_plan_mode", { Plan: "## Plan\n- step one" }, (value) => value);
  assert.equal(presented.detail.type, "plan_handoff");
  assert.match(presented.detail.plan, /## Plan/);
  assert.equal(enhanceAgyAdapter(adapter), adapter, "enhancement is idempotent");
});

test("usage_update refreshes the host only when used tokens or the window change", async (t) => {
  const state = await makeAgy(t);
  await state.adapter.start(null, state.host);
  const before = state.events.length;
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
  });
  const first = state.events.slice(before).map((event) => event.type);
  assert.deepEqual(first, ["heartbeat", "usage_update"]);
  assert.equal(state.adapter.contextUsed, 100);
  assert.equal(state.adapter.contextWindow, 1000);

  const repeated = state.events.length;
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: { sessionUpdate: "usage_update", used: 100, size: 1000 },
  });
  assert.deepEqual(state.events.slice(repeated).map((event) => event.type), ["heartbeat"]);

  const resized = state.events.length;
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: { sessionUpdate: "usage_update", used: 100, size: 2000 },
  });
  assert.deepEqual(state.events.slice(resized).map((event) => event.type), ["heartbeat", "usage_update"]);
});

test("available_models_update and available_modes_update keep caches and capabilities synchronized", async (t) => {
  const state = await makeAgy(t);
  await state.adapter.start(null, state.host);
  const before = state.events.length;
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: {
      sessionUpdate: "available_models_update",
      currentModelId: "gemini-neon-high",
      availableModels: [
        ...MODELS,
        { modelId: "gemini-helium-max", name: "Gemini Helium Max" },
      ],
    },
  });
  assert.equal(state.adapter.currentModelId, "gemini-neon-high");
  assert.equal(state.adapter.availableModels.some((model) => model.modelId === "gemini-helium-max"), true);
  assert.equal(lastCapabilities(state.events)?.orchestrator?.executors.some((option) => option.value === "gemini-helium-max"), true);
  assert.equal(state.events.slice(before).some((event) => event.type === "capabilities"), true);
  const models = await state.adapter.listModels();
  assert.equal(models.some((model) => model.id === "gemini-helium-max" && model.name === "Gemini Helium Max"), true, "config model options follow available_models_update");
  const info = state.adapter.modelInfo();
  assert.equal(info.id, "gemini-neon-high");
  assert.equal(info.name, "Gemini Neon High");

  const modesBefore = state.events.length;
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: {
      sessionUpdate: "available_modes_update",
      currentModeId: "plan",
      availableModes: [{ id: "plan", name: "Plan", description: "Plan first" }, { id: "auto", name: "Auto" }],
    },
  });
  assert.deepEqual(state.adapter.availableModes.map((mode) => mode.id), ["plan", "auto"]);
  const caps = lastCapabilities(state.events);
  assert.deepEqual(caps.permissionModes.map((mode) => mode.id), ["plan", "auto"]);
  assert.equal(state.events.slice(modesBefore).some((event) => event.type === "permission_mode" && event.mode === "plan"), true);
});

test("Orchestrator activations clear stale thinking state and listModels reports reasoning false with pair metadata", async (t) => {
  const state = await makeAgy(t, {
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);

  assert.equal(state.events.findLast((event) => event.type === "thinking")?.level, null);
  assert.equal(lastCapabilities(state.events)?.orchestrator?.active, true);
  assert.deepEqual(lastCapabilities(state.events)?.thinkingLevels, []);

  // Switch to a plain model with a thought_level option, then back to Orchestrator.
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: {
      sessionUpdate: "config_option_update",
      configOptions: [
        { id: "model", category: "model", name: "Model", currentValue: "gpt-5", options: MODELS.map((m) => ({ value: m.modelId, name: m.name })) },
        { id: "thought_level", category: "thought_level", name: "Thinking", currentValue: "high", options: [{ name: "Levels", values: [{ value: "high", name: "High" }] }] },
      ],
    },
  });
  assert.equal(state.events.findLast((event) => event.type === "thinking")?.level, "high");

  const before = state.events.length;
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: {
      sessionUpdate: "config_option_update",
      configOptions: [
        { id: "model", category: "model", name: "Model", currentValue: "gemini-pro-orchestrator-neon", options: MODELS.map((m) => ({ value: m.modelId, name: m.name })) },
      ],
    },
  });
  assert.equal(state.events.slice(before).findLast((event) => event.type === "thinking")?.level, null);
  assert.equal(state.events.slice(before).findLast((event) => event.type === "model")?.model?.reasoning, false);

  const models = await state.adapter.listModels();
  const orchestratorRows = models.filter((model) => /Orchestrator/i.test(model.name) || /orchestrator/i.test(model.id));
  assert.equal(orchestratorRows.length, 2);
  for (const row of orchestratorRows) {
    assert.equal(row.reasoning, false);
    assert.match(row.meta, /Neon High/);
    assert.match(row.meta, /Helium High/);
    assert.match(row.meta, /→/);
  }
  const plain = models.find((model) => model.id === "gpt-5");
  assert.equal(plain.reasoning, true);

  state.adapter.configOptions = [
    { id: "model", category: "model", name: "Model", currentValue: "gemini-pro-orchestrator-neon", options: MODELS.map((m) => ({ value: m.modelId, name: m.name })) },
    { id: "thought_level", category: "thought_level", name: "Thinking", currentValue: "low", options: [] },
  ];
  const residual = state.events.length;
  state.adapter.emitConfigState();
  assert.equal(state.events.slice(residual).findLast((event) => event.type === "thinking")?.level, null, "active Orchestrator clears thinking even with a residual thought_level");
  assert.deepEqual(lastCapabilities(state.events)?.thinkingLevels, []);
});

test("activating Orchestrator via session/set_model without a model configOption clears thinking", async (t) => {
  const state = await makeAgy(t, { mode: "plain" });
  await state.adapter.start(null, state.host);
  state.adapter.configOptions = [];
  const before = state.events.length;
  await state.adapter.setModel("antigravity", "gemini-pro-orchestrator-neon");
  const emitted = state.events.slice(before);
  assert.equal(emitted.findLast((event) => event.type === "thinking")?.level, null);
  assert.deepEqual(lastCapabilities(emitted)?.thinkingLevels, []);
  assert.equal(lastCapabilities(emitted)?.orchestrator?.active, true);
});

test("capabilities.orchestrator filters live models by role and preserves saved custom values", async (t) => {
  const state = await makeAgy(t, {
    settings: {
      orchestrator: { planner: "my-custom-planner", executor: "gemini-hydrogen-high" },
    },
  });
  await state.adapter.start(null, state.host);
  const cap = state.adapter.capabilities.orchestrator;
  assert.equal(cap.active, true);
  assert.equal(cap.planner, "my-custom-planner");
  assert.equal(cap.executor, "gemini-hydrogen-high");
  assert.equal(cap.label, "my-custom-planner → Hydrogen High");

  const plannerValues = cap.planners.map((option) => option.value);
  assert.equal(plannerValues.includes("my-custom-planner"), true, "saved custom value stays selectable");
  for (const expected of [
    "gemini-neon-high", "gemini-carbon-high", "claude-opus-4",
    "gemini-4-neon-high", "gemini-3.1-pro-neon", "claude-4-6-opus",
  ]) {
    assert.equal(plannerValues.includes(expected), true, `planner family includes ${expected}`);
  }
  assert.equal(plannerValues.includes("gemini-helium-high"), false);
  assert.equal(plannerValues.includes("claude-sonnet-4"), false);
  assert.equal(plannerValues.includes("gemini-pro-orchestrator-neon"), false);

  const executorValues = cap.executors.map((option) => option.value);
  for (const expected of [
    "gemini-helium-high", "gemini-hydrogen-high", "gemini-neon-high", "claude-sonnet-4",
    "gemini-4-hydrogen-high", "claude-3-7-sonnet",
  ]) {
    assert.equal(executorValues.includes(expected), true, `executor family includes ${expected}`);
  }
  assert.equal(executorValues.includes("claude-opus-4"), false);
  assert.equal(executorValues.includes("gemini-carbon-high"), false);
  assert.equal(executorValues.includes("gemini-pro-orchestrator-neon"), false);
});

test("missing orchestrator settings fall back to the active Orchestrator variant defaults", async (t) => {
  const neon = await makeAgy(t, { mode: "orchestrator-neon", settings: {} });
  await neon.adapter.start(null, neon.host);
  const neonCap = neon.adapter.capabilities.orchestrator;
  assert.equal(neonCap.planner, "gemini-neon-high");
  assert.equal(neonCap.executor, "gemini-helium-high");
  assert.equal(neonCap.label, "Neon High → Helium High");

  const carbon = await makeAgy(t, { mode: "orchestrator-carbon", settings: {} });
  await carbon.adapter.start(null, carbon.host);
  const carbonCap = carbon.adapter.capabilities.orchestrator;
  assert.equal(carbonCap.planner, "gemini-carbon-high");
  assert.equal(carbonCap.executor, "gemini-hydrogen-high");
  assert.equal(carbonCap.label, "Carbon High → Hydrogen High");
});

test("inactive Orchestrator updates settings and capabilities without restarting the session", async (t) => {
  const state = await makeAgy(t, {
    mode: "plain",
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" }, permissions: ["allow-read"] },
  });
  await state.adapter.start(null, state.host);
  const pidBefore = state.adapter.proc.pid;
  const before = state.events.length;
  const result = await state.adapter.prompt({ id: "p1", text: "/orchestrator planner gemini-carbon-high", images: [] });

  assert.deepEqual(result, { disposition: "handled" });
  assert.equal(state.adapter.proc.pid, pidBefore, "the live non-Orchestrator process is left untouched");
  assert.equal(state.events.slice(before).some((event) => event.type === "exited"), false);
  const log = await records(state.capture);
  assert.equal(log.filter((entry) => entry.method === "session/new").length, 1);
  assert.equal(log.filter((entry) => entry.method === "initialize").length, 1);
  assert.equal(log.some((entry) => entry.method === "session/load"), false);
  assert.equal(state.adapter.modelInfo().id, "gpt-5");
  assert.equal(lastCapabilities(state.events)?.orchestrator?.planner, "gemini-carbon-high");
  assert.equal(lastCapabilities(state.events)?.orchestrator?.active, false);
  const saved = JSON.parse(await readFile(state.settingsPath, "utf8"));
  assert.equal(saved.orchestrator.planner, "gemini-carbon-high");
  assert.equal(saved.model, undefined);
  assert.deepEqual(saved.permissions, ["allow-read"]);
});

test("reloading preserves the live model, permission mode, session name, and settings file mode", async (t) => {
  const state = await makeAgy(t, {
    mode: "live-state",
    settings: {
      model: "Orchestrator (Neon)",
      agentMode: "default",
      orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" },
      permissions: ["allow-read"],
    },
  });
  await chmod(state.settingsPath, 0o600);
  await state.adapter.start(null, state.host);
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: {
      sessionUpdate: "config_option_update",
      configOptions: [
        { id: "model", category: "model", name: "Model", currentValue: "gemini-pro-orchestrator-carbon", options: MODELS.map((m) => ({ value: m.modelId, name: m.name })) },
      ],
    },
  });
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
  });
  assert.equal(state.adapter.modelInfo().id, "gemini-pro-orchestrator-carbon");
  assert.equal(state.adapter.currentModeId, "plan");
  state.adapter.onNotification("session/update", {
    sessionId: state.adapter.sessionId,
    update: { sessionUpdate: "session_info_update", title: "Live Session" },
  });
  await state.adapter.prompt({ id: "p1", text: "hello", images: [] });
  await settle(state.adapter);

  const beforeExecutor = state.events.length;
  const executorSwitch = await state.adapter.prompt({ id: "p2", text: "/orchestrator executor gemini-hydrogen-high", images: [] });
  assert.deepEqual(executorSwitch, { disposition: "handled" });
  assert.equal(state.adapter.modelInfo().id, "gemini-pro-orchestrator-carbon", "settings defaults never overwrite the live Orchestrator variant");
  assert.equal(state.adapter.currentModeId, "plan", "the live permission mode is restored");
  assert.equal(state.events.slice(beforeExecutor).some((event) => event.type === "session" && event.name === "Live Session"), true);
  assert.equal(state.events.slice(beforeExecutor).some((event) => event.type === "permission_mode" && event.mode === "plan"), true);
  assert.equal((await stat(state.settingsPath)).mode & 0o777, 0o600, "atomic writes preserve the original file mode");

  const beforeOpus = state.events.length;
  const opusSwitch = await state.adapter.prompt({ id: "p3", text: "/orchestrator planner claude-opus-4", images: [] });
  assert.deepEqual(opusSwitch, { disposition: "handled" });
  assert.equal(state.adapter.modelInfo().id, "gemini-pro-orchestrator-carbon", "a non-Neon/Carbon planner keeps the live model");
  assert.equal(state.adapter.currentModeId, "plan");
  assert.equal(state.events.slice(beforeOpus).some((event) => event.type === "session" && event.name === "Live Session"), true);
  const saved = JSON.parse(await readFile(state.settingsPath, "utf8"));
  assert.equal(saved.orchestrator.planner, "claude-opus-4");
  assert.equal(saved.orchestrator.executor, "gemini-hydrogen-high");
  assert.deepEqual(saved.permissions, ["allow-read"]);
});

test("concurrent /orchestrator and ordinary prompts are rejected while a switch is reloading", async (t) => {
  const state = await makeAgy(t, {
    mode: "slow-load",
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);
  await state.adapter.prompt({ id: "p1", text: "hello", images: [] });
  await settle(state.adapter);

  const first = state.adapter.prompt({ id: "p2", text: "/orchestrator planner gemini-carbon-high", images: [] });
  await assert.rejects(
    state.adapter.prompt({ id: "p3", text: "/orchestrator executor gemini-hydrogen-high", images: [] }),
    /still switching Orchestrator/i,
  );
  await assert.rejects(
    state.adapter.prompt({ id: "p4", text: "hello again", images: [] }),
    /still switching Orchestrator/i,
  );
  assert.deepEqual(await first, { disposition: "handled" });
  const saved = JSON.parse(await readFile(state.settingsPath, "utf8"));
  assert.equal(saved.orchestrator.planner, "gemini-carbon-high");
  assert.equal(saved.orchestrator.executor, "gemini-helium-high", "the rejected concurrent switch did not touch settings");
});

test("a slow reload emits heartbeats and clears the timer when the reload finishes", async (t) => {
  const state = await makeAgy(t, {
    mode: "heartbeat-load",
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);
  await state.adapter.prompt({ id: "p1", text: "hello", images: [] });
  await settle(state.adapter);
  const before = state.events.length;
  const result = await state.adapter.prompt({ id: "p2", text: "/orchestrator executor gemini-hydrogen-high", images: [] });
  assert.deepEqual(result, { disposition: "handled" });
  assert.equal(state.events.slice(before).some((event) => event.type === "heartbeat"), true, "the slow reload keeps the host alive");
  const after = state.events.length;
  await new Promise((resolve) => setTimeout(resolve, 2100));
  assert.equal(state.events.slice(after).some((event) => event.type === "heartbeat"), false, "the reload heartbeat timer is cleared");
});

test("session/update notifications for another session are ignored", async (t) => {
  const state = await makeAgy(t);
  await state.adapter.start(null, state.host);
  const before = state.events.length;
  const usedBefore = state.adapter.contextUsed;
  const windowBefore = state.adapter.contextWindow;
  const modelsBefore = state.adapter.availableModels.length;
  state.adapter.onNotification("session/update", {
    sessionId: "another-session",
    update: { sessionUpdate: "usage_update", used: 99999, size: 12345 },
  });
  state.adapter.onNotification("session/update", {
    sessionId: "another-session",
    update: { sessionUpdate: "available_models_update", availableModels: [{ modelId: "other", name: "Other" }] },
  });
  state.adapter.onNotification("session/update", {
    sessionId: "another-session",
    update: { sessionUpdate: "config_option_update", configOptions: [] },
  });
  assert.equal(state.events.length, before);
  assert.equal(state.adapter.contextUsed, usedBefore);
  assert.equal(state.adapter.contextWindow, windowBefore);
  assert.equal(state.adapter.availableModels.length, modelsBefore);
  assert.equal(state.adapter.availableModels.some((model) => model.modelId === "other"), false);
});

test("prompt intercepts /orchestrator, atomically updates settings, and reloads an existing session via session/load", async (t) => {
  const initialSettings = {
    permissions: ["allow-read"],
    trustedWorkspaces: ["/repo"],
    theme: "dark",
    orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high", keepMe: { nested: true } },
  };
  const state = await makeAgy(t, { settings: initialSettings });
  await state.adapter.start(null, state.host);
  assert.equal(state.adapter.fresh, true);

  // A turn marks the session as having history.
  await state.adapter.prompt({ id: "p1", text: "hello", images: [] });
  await settle(state.adapter);
  assert.equal(state.adapter.fresh, false);
  const sessionBefore = state.adapter.sessionId;
  const before = state.events.length;

  const result = await state.adapter.prompt({ id: "p2", text: "/orchestrator planner gemini-carbon-high", images: [] });
  assert.deepEqual(result, { disposition: "handled" });
  assert.equal(state.events.slice(before).some((event) => ["user_message", "run_started"].includes(event.type)), false);
  assert.equal(state.adapter.activePrompt, false);

  const saved = JSON.parse(await readFile(state.settingsPath, "utf8"));
  assert.equal(saved.orchestrator.planner, "gemini-carbon-high");
  assert.equal(saved.orchestrator.executor, "gemini-helium-high");
  assert.deepEqual(saved.orchestrator.keepMe, { nested: true });
  assert.deepEqual(saved.permissions, ["allow-read"]);
  assert.deepEqual(saved.trustedWorkspaces, ["/repo"]);
  assert.equal(saved.theme, "dark");
  assert.equal(saved.model, "Orchestrator (Carbon)");

  const files = await readdir(path.dirname(state.settingsPath));
  assert.deepEqual(files, ["settings.json"], "no temporary settings file is left behind");

  const log = await records(state.capture);
  const loads = log.filter((entry) => entry.method === "session/load");
  assert.equal(loads.length, 1, "the existing session is reattached through session/load");
  assert.equal(loads[0].params.sessionId, sessionBefore);
  assert.equal(log.some((entry) => entry.method === "session/set_config_option" && entry.params.configId === "model" && entry.params.value === "gemini-pro-orchestrator-carbon"), true);
  assert.equal(state.adapter.sessionId, sessionBefore);
  assert.equal(lastCapabilities(state.events)?.orchestrator?.planner, "gemini-carbon-high");
  assert.equal(lastCapabilities(state.events)?.orchestrator?.label, "Carbon High → Helium High");
  assert.equal(state.adapter.modelInfo().id, "gemini-pro-orchestrator-carbon");
});

test("a fresh session reload rebuilds through session/new without session/load", async (t) => {
  const state = await makeAgy(t, {
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);
  assert.equal(state.adapter.fresh, true);
  assert.equal(state.adapter.sessionId, "session-1");

  const result = await state.adapter.prompt({ id: "p1", text: "/orchestrator executor gemini-hydrogen-high", images: [] });
  assert.deepEqual(result, { disposition: "handled" });
  assert.equal(state.adapter.sessionId, "session-2");
  assert.equal(state.adapter.fresh, true);

  const saved = JSON.parse(await readFile(state.settingsPath, "utf8"));
  assert.equal(saved.orchestrator.executor, "gemini-hydrogen-high");
  const log = await records(state.capture);
  assert.equal(log.some((entry) => entry.method === "session/load"), false);
  assert.equal(log.filter((entry) => entry.method === "session/new").length, 2);
});

test("a malformed settings file surfaces an error notice and leaves the session intact", async (t) => {
  const rawSettings = "{ not valid json\n";
  const state = await makeAgy(t, { rawSettings });
  await state.adapter.start(null, state.host);
  const before = state.events.length;
  const result = await state.adapter.prompt({ id: "p1", text: "/orchestrator planner gemini-carbon-high", images: [] });

  assert.deepEqual(result, { disposition: "handled" });
  assert.equal(state.events.slice(before).some((event) => ["user_message", "run_started"].includes(event.type)), false);
  const notice = state.events.slice(before).findLast((event) => event.type === "notice");
  assert.equal(notice?.level, "error");
  assert.match(notice?.text ?? "", /Orchestrator settings could not be saved/i);
  assert.equal(await readFile(state.settingsPath, "utf8"), rawSettings, "the settings file is not overwritten");
  assert.equal(state.adapter.alive, true, "the previous ACP process stays running");
  assert.equal((await records(state.capture)).some((entry) => entry.method === "session/load"), false);
});

test("a failed session/load during reload reports an error notice and leaves the session recoverable", async (t) => {
  const state = await makeAgy(t, {
    mode: "reload-fail-load",
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);
  await state.adapter.prompt({ id: "p1", text: "hello", images: [] });
  await settle(state.adapter);
  const before = state.events.length;
  const result = await state.adapter.prompt({ id: "p2", text: "/orchestrator planner gemini-carbon-high", images: [] });

  assert.deepEqual(result, { disposition: "handled" });
  const emitted = state.events.slice(before);
  const notice = emitted.findLast((event) => event.type === "notice");
  assert.equal(notice?.level, "error");
  assert.match(notice?.text ?? "", /could not reload/i);
  assert.match(notice?.text ?? "", /settings were saved/i);
  assert.match(notice?.text ?? "", /\/reload/);
  assert.doesNotMatch(notice?.text ?? "", /\/new\b/, "exited state never advises /new which throws");
  const exitedEvents = emitted.filter((event) => event.type === "exited");
  assert.equal(exitedEvents.length, 1, "the host is told exactly once that the agent exited");
  const [exited] = exitedEvents;
  assert.equal(exited.code, 1);
  assert.equal(exited.signal, null);
  assert.equal(typeof exited.stderrTail, "string");
  assert.equal(emitted.some((event) => event.type === "capabilities" && event.capabilities?.orchestrator?.planner === "gemini-carbon-high"), false, "a failed reload never publishes the saved pair as active");
  assert.equal(state.adapter.alive, false);
  assert.equal(state.adapter.sessionId, "session-1");
  const log = await records(state.capture);
  assert.equal(log.filter((entry) => entry.method === "session/new").length, 1, "no empty replacement session is opened behind the timeline");
  assert.equal(log.some((entry) => entry.method === "session/load"), true);
  const saved = JSON.parse(await readFile(state.settingsPath, "utf8"));
  assert.equal(saved.orchestrator.planner, "gemini-carbon-high");
  assert.equal(saved.model, "Orchestrator (Carbon)");
});

test("a reload that cannot start any process reports a visible error notice, clears capabilities, and exits recoverably", async (t) => {
  const state = await makeAgy(t, {
    mode: "reload-fail-all",
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);
  await state.adapter.prompt({ id: "p1", text: "hello", images: [] });
  await settle(state.adapter);
  const before = state.events.length;
  const result = await state.adapter.prompt({ id: "p2", text: "/orchestrator planner gemini-carbon-high", images: [] });

  assert.deepEqual(result, { disposition: "handled" });
  const emitted = state.events.slice(before);
  const notice = emitted.findLast((event) => event.type === "notice");
  assert.equal(notice?.level, "error");
  assert.match(notice?.text ?? "", /could not reload/i);
  assert.match(notice?.text ?? "", /\/reload/);
  assert.doesNotMatch(notice?.text ?? "", /\/new\b/, "exited state never advises /new which throws");
  assert.equal(emitted.some((event) => event.type === "capabilities" && event.capabilities?.orchestrator?.planner === "gemini-carbon-high"), false);
  const exitedEvents = emitted.filter((event) => event.type === "exited");
  assert.equal(exitedEvents.length, 1, "process exit during reload never emits a duplicate synthetic exited event");
  const [exited] = exitedEvents;
  assert.equal(exited.code, 1);
  assert.equal(exited.signal, null);
  assert.equal(typeof exited.stderrTail, "string");
  const saved = JSON.parse(await readFile(state.settingsPath, "utf8"));
  assert.equal(saved.orchestrator.planner, "gemini-carbon-high");
  assert.equal(saved.permissions, undefined);
  assert.equal(state.adapter.alive, false);
});

test("capabilities.orchestrator is withheld during reload until restoreLiveState completes", async (t) => {
  const state = await makeAgy(t, {
    mode: "live-state",
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);
  await state.adapter.prompt({ id: "p1", text: "hello", images: [] });
  await settle(state.adapter);

  const trace = [];
  const originalEmit = state.host.emit;
  state.host.emit = (event) => {
    if (event.type === "capabilities" && event.capabilities?.orchestrator?.planner === "gemini-carbon-high") {
      trace.push("capability-carbon");
    }
    return originalEmit(event);
  };
  const originalSetModel = state.adapter.setModel.bind(state.adapter);
  state.adapter.setModel = async (...args) => {
    trace.push("restore-model-start");
    await new Promise((resolve) => setTimeout(resolve, 25));
    const res = await originalSetModel(...args);
    trace.push("restore-model-end");
    return res;
  };
  const originalSetMode = state.adapter.setPermissionMode.bind(state.adapter);
  state.adapter.setPermissionMode = async (...args) => {
    trace.push("restore-mode-start");
    const res = await originalSetMode(...args);
    trace.push("restore-mode-end");
    return res;
  };

  await state.adapter.prompt({ id: "p2", text: "/orchestrator planner gemini-carbon-high", images: [] });
  const firstCap = trace.indexOf("capability-carbon");
  assert.ok(firstCap >= 0, "new planner capability is published after reload completes");
  assert.ok(firstCap > trace.indexOf("restore-model-end"), "capability waits for model restoration");
  assert.ok(firstCap > trace.indexOf("restore-mode-end"), "capability waits for mode restoration");
});

test("tool presentation maps exit_plan_mode, enter_plan_mode, and update_steps", async (t) => {
  const state = await makeAgy(t);
  await state.adapter.start(null, state.host);
  const rel = (value) => value;

  const exit = state.adapter.tools.present("exit_plan_mode", { Plan: "## Plan\n\n- Inspect\n- Patch" }, rel);
  assert.equal(exit.detail.type, "plan_handoff");
  assert.equal(exit.detail.plan, "## Plan\n\n- Inspect\n- Patch");
  assert.match(exit.title, /Plan/i);
  assert.doesNotMatch(JSON.stringify(exit), /"Plan":/);
  assert.equal(state.adapter.tools.present("Exit Plan Mode", { Plan: "Title plan" }, rel).detail.type, "plan_handoff");
  assert.equal(state.adapter.tools.present("ExitPlanMode", { Plan: "Pascal plan" }, rel).detail.type, "plan_handoff");

  const enter = state.adapter.tools.present("enter_plan_mode", { Task: "Design the migration" }, rel);
  assert.equal(enter.detail.type, "plan_review");
  assert.match(enter.title, /Plan/i);
  assert.match(enter.title, /Design the migration/);
  assert.match(enter.detail.note ?? "", /Design the migration/);
  assert.equal(state.adapter.tools.present("enter-plan-mode", { Task: "Hyphen review" }, rel).detail.type, "plan_review");
  assert.equal(state.adapter.tools.present("EnterPlanMode", { Task: "Pascal review" }, rel).detail.type, "plan_review");

  const steps = state.adapter.tools.present("update_steps", {
    steps: [
      { text: "Inspect files", status: "completed" },
      { text: "Patch code", status: "in_progress" },
      { text: "Run tests", status: "pending" },
    ],
  }, rel);
  assert.equal(steps.detail.type, "step_progress");
  assert.match(steps.title, /1\/3/);
  assert.match(steps.title, /Patch code/);
  assert.equal(steps.detail.steps.length, 3);
  assert.equal(steps.detail.steps[0].status, "completed");
  assert.equal(steps.detail.steps[1].status, "in_progress");

  const bash = state.adapter.tools.present("run_command", { CommandLine: "ls -la" }, rel);
  assert.equal(bash.detail.type, "bash");
  assert.equal(bash.detail.command, "ls -la");
});

test("update_steps emits a normalized plan when ACP has not sent a plan, and dedupes against a real plan notification", async (t) => {
  const state = await makeAgy(t);
  await state.adapter.start(null, state.host);
  const sessionId = state.adapter.sessionId;
  const before = state.events.length;

  state.adapter.onNotification("session/update", {
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      name: "update_steps",
      args: {
        Steps: [
          { Description: "Inspect files", State: "done" },
          { Description: "Patch code", State: "active" },
          { Description: "Run tests", State: "pending" },
        ],
      },
    },
  });
  const plans = state.events.slice(before).filter((event) => event.type === "plan");
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].steps, [
    { text: "Inspect files", status: "completed" },
    { text: "Patch code", status: "in_progress" },
    { text: "Run tests", status: "pending" },
  ]);

  const afterFirst = state.events.length;
  state.adapter.onNotification("session/update", {
    sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      name: "update_steps",
      status: "in_progress",
      args: {
        Steps: [
          { Description: "Inspect files", State: "done" },
          { Description: "Patch code", State: "active" },
          { Description: "Run tests", State: "pending" },
        ],
      },
    },
  });
  assert.equal(state.events.slice(afterFirst).filter((event) => event.type === "plan").length, 0, "the same steps are not re-emitted");

  state.adapter.onNotification("session/update", {
    sessionId,
    update: {
      sessionUpdate: "plan",
      entries: [{ content: "Server plan", status: "in_progress" }],
    },
  });
  assert.equal(state.events.findLast((event) => event.type === "plan")?.steps[0].text, "Server plan");

  const afterReal = state.events.length;
  state.adapter.onNotification("session/update", {
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "call-2",
      name: "update_steps",
      args: { steps: [{ text: "Different step", status: "pending" }] },
    },
  });
  assert.equal(state.events.slice(afterReal).filter((event) => event.type === "plan").length, 0, "a real plan this turn suppresses update_steps plans");
});

test("update_steps parsing handles streaming args, alternate list fields, arrays, and lifecycle resets", async (t) => {
  const state = await makeAgy(t);
  await state.adapter.start(null, state.host);
  const sessionId = state.adapter.sessionId;
  const planEvents = (from) => state.events.slice(from).filter((event) => event.type === "plan");
  const notify = (update, sid = state.adapter.sessionId) => state.adapter.onNotification("session/update", { sessionId: sid, update });

  let mark = state.events.length;
  notify({ sessionUpdate: "tool_call", toolCallId: "stream-1", name: "update_steps" });
  notify({
    sessionUpdate: "tool_call_update",
    toolCallId: "stream-1",
    args: { entries: [{ text: "First", status: "in progress" }, { text: "Second", status: "completed" }] },
  });
  let plans = planEvents(mark);
  assert.equal(plans.length, 1, "a nameless tool_call_update uses the stored update_steps call");
  assert.deepEqual(plans[0].steps, [
    { text: "First", status: "in_progress" },
    { text: "Second", status: "completed" },
  ]);

  mark = state.events.length;
  notify({ sessionUpdate: "tool_call", toolCallId: "stream-title-1", name: "update_steps" });
  notify({
    sessionUpdate: "tool_call_update",
    toolCallId: "stream-title-1",
    title: "Updating 2 steps",
    rawInput: { steps: [{ text: "Alpha", status: "completed" }, { text: "Beta", status: "in_progress" }] },
  });
  plans = planEvents(mark);
  assert.equal(plans.length, 1, "a display title on tool_call_update never shadows the tracked update_steps name");
  assert.deepEqual(plans[0].steps, [
    { text: "Alpha", status: "completed" },
    { text: "Beta", status: "in_progress" },
  ]);

  mark = state.events.length;
  notify({ sessionUpdate: "tool_call", toolCallId: "array-1", name: "update_steps", args: [{ text: "Top array", status: "in progress" }] });
  plans = planEvents(mark);
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].steps, [{ text: "Top array", status: "in_progress" }]);

  mark = state.events.length;
  notify({ sessionUpdate: "tool_call", toolCallId: "array-2", name: "update_steps", args: JSON.stringify([{ text: "JSON array", status: "done" }]) });
  plans = planEvents(mark);
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].steps, [{ text: "JSON array", status: "completed" }]);

  for (const key of ["todos", "tasks"]) {
    mark = state.events.length;
    notify({ sessionUpdate: "tool_call", toolCallId: `${key}-1`, name: "update_steps", args: { [key]: [{ text: `${key} step`, status: "pending" }] } });
    plans = planEvents(mark);
    assert.equal(plans.length, 1, `${key} is a supported step list`);
    assert.equal(plans[0].steps[0].text, `${key} step`);
  }

  mark = state.events.length;
  notify({ sessionUpdate: "tool_call", toolCallId: "empty-1", name: "update_steps", args: { steps: [], summary: "Must not become a one-step plan" } });
  assert.equal(planEvents(mark).length, 0, "an explicit empty step list never falls through to summary text");

  notify({ sessionUpdate: "plan", entries: [{ content: "Authoritative plan", status: "in_progress" }] });
  mark = state.events.length;
  notify({ sessionUpdate: "tool_call", toolCallId: "suppressed-1", name: "update_steps", args: { steps: [{ text: "Suppressed", status: "pending" }] } });
  assert.equal(planEvents(mark).length, 0);

  await state.adapter.newSession();
  const newSessionId = state.adapter.sessionId;
  assert.notEqual(newSessionId, sessionId);
  mark = state.events.length;
  notify({ sessionUpdate: "tool_call", toolCallId: "after-new", name: "update_steps", args: { steps: [{ text: "After new", status: "pending" }] } }, newSessionId);
  assert.equal(planEvents(mark).length, 1, "/new resets per-turn plan tracking");

  notify({ sessionUpdate: "plan", entries: [{ content: "Second authoritative plan", status: "in_progress" }] }, newSessionId);
  await state.adapter.switchSession(sessionId);
  assert.equal(state.adapter.sessionId, sessionId);
  mark = state.events.length;
  notify({ sessionUpdate: "tool_call", toolCallId: "after-switch", name: "update_steps", args: { steps: [{ text: "After switch", status: "pending" }] } });
  assert.equal(planEvents(mark).length, 1, "/resume resets per-turn plan tracking");

  state.adapter.replayBuffer = [];
  notify({ sessionUpdate: "plan", entries: [{ content: "Replay authoritative plan", status: "in_progress" }] });
  notify({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "next turn" } });
  notify({ sessionUpdate: "tool_call", toolCallId: "replay-1", name: "update_steps", args: { steps: [{ text: "Replay step", status: "pending" }] } });
  assert.equal(
    state.adapter.replayBuffer.some((event) => event.type === "plan" && event.steps[0]?.text === "Replay step"),
    true,
    "replay user_message_chunk resets plan tracking for the replayed turn",
  );
  state.adapter.replayBuffer = null;
});

test("usage_update and update_steps notifications emitted by the fake ACP process reach the host", async (t) => {
  const state = await makeAgy(t);
  await state.adapter.start(null, state.host);
  const before = state.events.length;
  await state.adapter.prompt({ id: "p1", text: "emit-usage emit-steps", images: [] });
  await settle(state.adapter);
  const emitted = state.events.slice(before);
  assert.equal(emitted.some((event) => event.type === "usage_update"), true);
  assert.equal(emitted.some((event) => event.type === "plan" && event.steps.some((step) => step.text === "Patch code")), true);
});

// ---- Real host Chat rollback through /orchestrator ------------------------

function sourceBlock(marker, terminator = "\n}") {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `host bundle should contain ${marker}`);
  const end = source.indexOf(terminator, start);
  assert.ok(end > start, `host bundle should terminate ${marker}`);
  return source.slice(start, end + terminator.length);
}

const hostWorld = vm.runInNewContext([
  sourceBlock("function parseBuiltin("),
  sourceBlock("function errText("),
  sourceBlock("var B = (name, description, handler, args2) =>", "\n"),
  sourceBlock("function builtins("),
  sourceBlock("var ALL_BUILTIN_NAMES = ", "\n"),
  sourceBlock("function mergeCommands("),
  sourceBlock("var Chat = class {", "\n};"),
  sourceBlock("var AgentError = class extends Error {", "\n};"),
  "({ Chat, AgentError });",
].join("\n"), {
  randomUUID,
  setTimeout,
  clearTimeout,
  setImmediate,
  console,
  stripAnsi: (value) => String(value ?? "").replace(/\u001b\[[0-9;]*m/g, ""),
  MAX_UNCONFIRMED: Number(/var MAX_UNCONFIRMED = ([\d.e+]+);/.exec(source)?.[1]),
  COMMAND_HINT_MS: Number(/var COMMAND_HINT_MS = ([\d.e+]+);/.exec(source)?.[1]),
  SEND_REPLY_WAIT_MS: Number(/var SEND_REPLY_WAIT_MS = ([\d.e+]+);/.exec(source)?.[1]),
});

function hostChat(state) {
  const timeline = {
    items: [],
    notices: [],
    next: 1,
    addUser(text) { const item = { id: `u${this.next++}`, kind: "user", text }; this.items.push(item); return item; },
    remove(id) { const at = this.items.findIndex((item) => item.id === id); if (at < 0) return false; this.items.splice(at, 1); return true; },
    addNotice(level, source, text) {
      const item = { id: `n${this.next++}`, kind: "notice", level, source, text };
      this.items.push(item);
      this.notices.push(item);
      return item.id;
    },
  };
  const chat = {
    adapter: state.adapter,
    agent: state.adapter.name,
    timeline,
    state: { phase: "idle", capabilities: structuredClone(state.adapter.capabilities), commands: [], usage: null, model: null, sessionFile: null },
    runActive: false,
    expectRun: 0,
    activity: 0,
    statsBusy: false,
    statsAgain: false,
    unconfirmed: new Map(),
    held: [],
    opts: { log() {} },
    commandHint: null,
    startupTimers: [],
    readyResolve: null,
    get busy() { return this.runActive || ["working", "compacting"].includes(this.state.phase); },
    set(patch) { Object.assign(this.state, patch); },
    terminalState() {},
    schedule() {},
    urgent() {},
    clearCommandHint() { if (this.commandHint) clearTimeout(this.commandHint); this.commandHint = null; },
    clearDialogs() {},
    observeTelemetry() {},
    releaseLock() {},
    dropQueue() {},
    onTerminalState() {},
    skillLead: () => null,
    drainHeld() {},
    publishQueue() {},
    requireAgent: () => state.adapter,
    send: hostWorld.Chat.prototype.send,
    onExit: hostWorld.Chat.prototype.onExit,
    notice: hostWorld.Chat.prototype.notice,
    setName: hostWorld.Chat.prototype.setName,
    refreshStats: hostWorld.Chat.prototype.refreshStats,
    chatTitle: hostWorld.Chat.prototype.chatTitle,
    menu: hostWorld.Chat.prototype.menu,
    setLock() {},
    returnToComposer() {},
    toast() {},
  };
  timeline.closeOpen = () => {};
  state.host.emit = (event) => {
    state.events.push(event);
    if (["capabilities", "model", "usage_update", "session", "notice", "thinking", "exited"].includes(event.type)) {
      hostWorld.Chat.prototype.onEvent.call(chat, event);
    }
  };
  return { chat, timeline };
}

test("the real Chat host rolls back the optimistic message for /orchestrator", async (t) => {
  const state = await makeAgy(t, {
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);
  const { chat, timeline } = hostChat(state);
  chat.state.capabilities = structuredClone(state.adapter.capabilities);
  chat.state.sessionFile = state.adapter.fresh ? null : state.adapter.sessionId;
  const dispos = await hostWorld.Chat.prototype.send.call(chat, { text: "/orchestrator planner gemini-carbon-high", source: "external" });
  assert.equal(dispos.disposition, "handled");
  assert.deepEqual(timeline.items.filter((item) => item.kind === "user"), [], "no phantom user message stays in the timeline");
  assert.equal(chat.state.phase, "idle");
  assert.equal(chat.state.capabilities.orchestrator.planner, "gemini-carbon-high");
  assert.equal(chat.state.capabilities.orchestrator.active, true);
  assert.deepEqual(timeline.notices, []);
});

test("the real Chat host enters exited state after a failed Orchestrator reload", async (t) => {
  const state = await makeAgy(t, {
    mode: "reload-fail-all",
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);
  const { chat, timeline } = hostChat(state);
  chat.state.capabilities = structuredClone(state.adapter.capabilities);
  chat.state.sessionFile = null;
  const before = state.events.length;
  const dispos = await hostWorld.Chat.prototype.send.call(chat, { text: "/orchestrator planner gemini-carbon-high", source: "external" });
  assert.equal(dispos.disposition, "handled");
  assert.equal(chat.state.phase, "exited", "the host does not stay in a zombie idle phase");
  assert.match(chat.state.error ?? "", /exited/i);
  assert.equal(chat.state.capabilities.orchestrator.planner, "gemini-neon-high", "the failed pair is never published as active");
  const emitted = state.events.slice(before);
  assert.equal(emitted.filter((event) => event.type === "exited").length, 1, "reload-fail-all emits exactly one exited event");
  const exitedNotices = timeline.notices.filter((item) => /Send a message or use \/reload/.test(item.text));
  assert.equal(exitedNotices.length, 1, "the timeline shows only one Chat.onExit notice");
  assert.equal(timeline.notices.length, 2, "only the Orchestrator reload error and single exit notice appear");
});

test("the real Chat host preserves a populated timeline on reload-fail-load", async (t) => {
  const state = await makeAgy(t, {
    mode: "reload-fail-load",
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await state.adapter.start(null, state.host);
  await state.adapter.prompt({ id: "p1", text: "hello", images: [] });
  await settle(state.adapter);
  const { chat, timeline } = hostChat(state);
  chat.state.capabilities = structuredClone(state.adapter.capabilities);
  chat.state.sessionFile = state.adapter.sessionId;
  timeline.addUser("hello");
  const before = state.events.length;
  const dispos = await hostWorld.Chat.prototype.send.call(chat, { text: "/orchestrator planner gemini-carbon-high", source: "external" });
  assert.equal(dispos.disposition, "handled");
  assert.equal(chat.state.phase, "exited");
  assert.equal(state.events.slice(before).filter((event) => event.type === "exited").length, 1);
  assert.deepEqual(timeline.items.filter((item) => item.kind === "user").map((item) => item.text), ["hello"]);
  assert.equal(chat.state.capabilities.orchestrator.planner, "gemini-neon-high");
});

test("/orchestrator pair atomically saves both roles and triggers exactly one session/load reload", async (t) => {
  const state = await makeAgy(t, {
    settings: {
      permissions: ["allow-read"],
      orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" },
    },
  });
  await state.adapter.start(null, state.host);
  await state.adapter.prompt({ id: "p1", text: "hello", images: [] });
  await settle(state.adapter);
  const sessionBefore = state.adapter.sessionId;
  const before = state.events.length;

  const result = await state.adapter.prompt({
    id: "p2",
    text: "/orchestrator pair gemini-carbon-high | gemini-hydrogen-high",
    images: [],
  });
  assert.deepEqual(result, { disposition: "handled" });
  const saved = JSON.parse(await readFile(state.settingsPath, "utf8"));
  assert.equal(saved.orchestrator.planner, "gemini-carbon-high");
  assert.equal(saved.orchestrator.executor, "gemini-hydrogen-high");
  assert.equal(saved.model, "Orchestrator (Carbon)");
  assert.deepEqual(saved.permissions, ["allow-read"]);

  const log = await records(state.capture);
  assert.equal(log.filter((entry) => entry.method === "session/load").length, 1, "pair switch reloads Antigravity exactly once");
  assert.equal(state.adapter.sessionId, sessionBefore);
  assert.equal(lastCapabilities(state.events)?.orchestrator?.planner, "gemini-carbon-high");
  assert.equal(lastCapabilities(state.events)?.orchestrator?.executor, "gemini-hydrogen-high");
  assert.equal(lastCapabilities(state.events)?.orchestrator?.label, "Carbon High → Hydrogen High");
  assert.equal(state.events.slice(before).some((event) => ["user_message", "run_started"].includes(event.type)), false);
});

test("/orchestrator pair handles inactive, no-op, and invalid inputs cleanly", async (t) => {
  const inactive = await makeAgy(t, {
    mode: "plain",
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await inactive.adapter.start(null, inactive.host);
  const pidBefore = inactive.adapter.proc.pid;
  const inactiveResult = await inactive.adapter.prompt({
    id: "p1",
    text: "/orchestrator pair gemini-carbon-high | gemini-hydrogen-high",
    images: [],
  });
  assert.deepEqual(inactiveResult, { disposition: "handled" });
  assert.equal(inactive.adapter.proc.pid, pidBefore, "inactive Orchestrator pair update never reloads");
  assert.equal((await records(inactive.capture)).some((entry) => entry.method === "session/load"), false);
  const saved = JSON.parse(await readFile(inactive.settingsPath, "utf8"));
  assert.equal(saved.orchestrator.planner, "gemini-carbon-high");
  assert.equal(saved.orchestrator.executor, "gemini-hydrogen-high");

  const active = await makeAgy(t, {
    settings: { orchestrator: { planner: "gemini-neon-high", executor: "gemini-helium-high" } },
  });
  await active.adapter.start(null, active.host);
  const rawBefore = await readFile(active.settingsPath, "utf8");
  const noop = await active.adapter.prompt({
    id: "p2",
    text: "/orchestrator pair gemini-neon-high | gemini-helium-high",
    images: [],
  });
  assert.deepEqual(noop, { disposition: "handled" });
  assert.equal((await records(active.capture)).filter((entry) => entry.method === "session/new").length, 1, "already-current pair does not reload");

  await assert.rejects(
    active.adapter.prompt({ id: "p3", text: "/orchestrator pair nope | gemini-hydrogen-high", images: [] }),
    /Unknown Orchestrator planner/i,
  );
  await assert.rejects(
    active.adapter.prompt({ id: "p4", text: "/orchestrator pair gemini-carbon-high | nope", images: [] }),
    /Unknown Orchestrator executor/i,
  );
  await assert.rejects(
    active.adapter.prompt({ id: "p5", text: "/orchestrator pair gemini-carbon-high", images: [] }),
    /Usage: \/orchestrator/i,
  );
  assert.equal(await readFile(active.settingsPath, "utf8"), rawBefore, "invalid pair commands never touch settings.json");
});
