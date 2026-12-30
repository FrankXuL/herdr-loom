import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
const toastSource = await readFile(new URL("../mods/chat/toast.js", import.meta.url), "utf8");

const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

class FakeElement {}

const div = () => new FakeElement("div");
const v_flex = () => new FakeElement("v_flex");
const h_flex = () => new FakeElement("h_flex");
const icon = (name, size) => Object.assign(new FakeElement("icon"), { iconName: name, iconSize: size });
const spinner = (size) => Object.assign(new FakeElement("spinner"), { spinnerSize: size });
const alpha = (color, amount) => `${color}@${amount}`;

const { Toasts } = new Function(
  "div", "v_flex", "h_flex", "alpha", "icon", "spinner",
  `${moduleBody(toastSource)}\nreturn { Toasts };`,
)(div, v_flex, h_flex, alpha, icon, spinner);

const classSource = mainSource.slice(
  mainSource.indexOf("export default class HerdrChat extends View {"),
  mainSource.indexOf("\n}\n\n// The open picker in the debug dump"),
).replace("export default", "") + "\n}";

const bindings = {
  View: class {},
  div,
  v_flex,
  h_flex,
  Popup: { new: () => new FakeElement("popup") },
  alpha,
  icon,
  spinner,
  Toasts,
  samePlan: () => true,
  quiet: () => true,
  message: (error) => String(error?.message ?? error),
  PROVIDER_NAMES: { codex: "Codex", myflicker: "MyFlicker", claude: "Claude Code" },
  DEFAULT_PROVIDER: "myflicker",
  MOD: "chat",
  panes: () => [],
  modPanes: () => [],
  readDoc: async () => ({}),
  promotedTabProps: (member) => ({ chat: member.id, provider: "codex", cwd: null, session: null }),
  chordOf: () => "enter",
  keyHint: () => "Enter",
  keyErrors: [],
};

const ChatClass = new Function(
  ...Object.keys(bindings),
  `${classSource}\nreturn HerdrChat;`,
)(...Object.values(bindings));

const providerRuntime = {
  current: "claude",
  label: "Claude Code",
  options: [
    { value: "myflicker", label: "MyFlicker" },
    { value: "codex", label: "Codex" },
    { value: "claude", label: "Claude Code" },
  ],
};

const orchestrator = {
  planner: "gemini-neon-high",
  executor: "gemini-helium-high",
  planners: [
    { value: "gemini-neon-high", label: "Gemini Neon High" },
    { value: "gemini-carbon-high", label: "Gemini Carbon High" },
  ],
  executors: [
    { value: "gemini-helium-high", label: "Gemini Helium High" },
    { value: "gemini-hydrogen-high", label: "Gemini Hydrogen High" },
  ],
};

function makeView({ caps = {}, phase = "idle", updater = null, toasts = null } = {}) {
  const view = Object.create(ChatClass.prototype);
  const tasks = [];
  const cx = {
    notifies: 0,
    copied: [],
    notify() { this.notifies++; },
    write_to_clipboard(text) { this.copied.push(text); },
    spawn(fn) {
      const task = Promise.resolve().then(() => fn(cx));
      tasks.push(task);
      return null;
    },
    sleep: async () => {},
  };
  const fireCalls = [];
  const reqCalls = [];
  const state = {
    provider: "myflicker",
    providerName: "MyFlicker",
    capabilities: { providerRuntime, ...caps },
    phase,
    items: [],
    commands: [],
    sessionFile: null,
    permissionMode: null,
    thinking: null,
    serviceTier: null,
    dialog: null,
    queue: null,
  };
  Object.assign(view, {
    chat: "c-migrate-test",
    cwd: "/work",
    groupMode: false,
    sub: null,
    peekMode: false,
    toasts: toasts ?? new Toasts({ now: () => 1000 }),
    debug: { marks: 0, mark() { this.marks++; } },
    logLines: [],
    rewindPending: null,
    rewindBlocked: null,
    cloningSession: false,
    switchingControl: null,
    primaryQueueSessionFile: null,
    primaryQueueBindingInitialized: false,
    primaryQueueRecipientId: null,
    toastSessionBound: false,
    toastSessionFile: null,
    dialog: { sync() {} },
    sendQueue: {
      bindPrimarySession: () => "primary:c-migrate-test",
      stateFor: () => ({}),
      restoreInterruptedEdit() {},
      cancelEdit() {},
    },
    syncRewindDraftScope() {},
    observePrimaryQueue() {},
    publishContext() {},
    updater: updater ?? { canRestart: () => false, label: () => "herdr-chat", want() {} },
    conn: { welcome: {}, hostTerminal: () => null },
    store: {
      state,
      items: state.items,
      working() { return this.state.phase === "working"; },
      lastAssistantText: () => view.lastAnswer ?? null,
    },
    composer: {
      value: "",
      chips: [],
      quotes: [],
      menu: null,
      message() { return this.value; },
      clear() { this.value = ""; },
      delegationTarget: () => null,
      hasDraft() { return Boolean(this.value); },
      draft() { return { text: this.value, images: [], quotes: [] }; },
    },
    timeline: { toBottom() {} },
    fire(op, args, eventCx) {
      fireCalls.push({ op, args, eventCx });
      return this.fireReal ? ChatClass.prototype.fire.call(this, op, args, eventCx) : undefined;
    },
    req: async (op, args) => {
      reqCalls.push({ op, args });
      return { disposition: "handled" };
    },
    awaitControlSwitch: async () => null,
    awaitSessionClone: async () => null,
    log() {},
    startHandoff() {},
    showTranscript() {},
    branchInfo: () => ({ name: "main" }),
  });
  const settle = async () => {
    while (tasks.length) await Promise.all(tasks.splice(0));
  };
  return { view, cx, tasks, settle, fireCalls, reqCalls, state };
}

test("mode and thinking toggles emit info toasts with stable keys that replace in place", () => {
  const h = makeView({
    caps: {
      permissionModes: [{ id: "ask", label: "Ask" }, { id: "plan", label: "Plan" }],
      thinkingLevels: ["low", "high"],
    },
  });
  h.state.permissionMode = "ask";
  h.view.cycleMode(h.cx);
  const mode = h.view.toasts.items[0];
  assert.equal(mode.level, "info");
  assert.equal(mode.key, "mode");
  assert.equal(mode.text, "Mode: Plan");
  assert.deepEqual(h.fireCalls.map((call) => call.op), ["set_permission_mode"]);

  h.view.toasts.clear();
  h.state.thinking = "low";
  h.view.cycleEffort(h.cx);
  const first = h.view.toasts.items[0];
  assert.equal(first.level, "info");
  assert.equal(first.key, "thinking");
  assert.equal(first.text, "Thinking: high");

  h.state.thinking = "high";
  h.view.cycleEffort(h.cx);
  assert.equal(h.view.toasts.items.length, 1, "rapid thinking toggles replace in place");
  assert.equal(h.view.toasts.items[0].id, first.id);
  assert.equal(h.view.toasts.items[0].text, "Thinking: low");
  assert.equal(h.view.toasts.items[0].level, "info");
});

test("restart announcements emit info toasts keyed by restart", () => {
  let wanted = 0;
  const h = makeView({
    updater: { canRestart: () => true, label: () => "herdr-chat 0.4.0", want() { wanted += 1; } },
  });
  h.view.composer.value = "/reload";
  assert.equal(h.view.send(h.cx), undefined);
  assert.equal(wanted, 1);
  const toast = h.view.toasts.items[0];
  assert.equal(toast.level, "info");
  assert.equal(toast.key, "restart");
  assert.equal(toast.text, "Restarting on herdr-chat 0.4.0");
});

test("copy confirmations emit success while empty copy and capability limits emit warning", () => {
  const h = makeView({ caps: { thinkingLevels: [] } });
  h.view.lastAnswer = "final answer";
  h.view.clientCommand("copy", "", h.cx);
  assert.deepEqual(h.cx.copied, ["final answer"]);
  const copied = h.view.toasts.items[0];
  assert.equal(copied.level, "success");
  assert.equal(copied.key, "copy");
  assert.equal(copied.text, "Copied the last answer");

  h.view.lastAnswer = null;
  h.view.clientCommand("copy", "", h.cx);
  assert.equal(h.view.toasts.items[0].level, "warning");
  assert.equal(h.view.toasts.items[0].text, "Nothing to copy yet");

  h.view.groupMode = true;
  h.view.groupControl("branch", h.cx);
  assert.equal(h.view.toasts.items[0].level, "success");
  assert.equal(h.view.toasts.items[0].key, "copy");
  assert.equal(h.view.toasts.items[0].text, "Copied main");

  h.view.groupMode = false;
  h.view.toasts.clear();
  h.view.cycleEffort(h.cx);
  assert.equal(h.view.toasts.items[0].level, "warning");
  assert.match(h.view.toasts.items[0].text, /has no thinking levels/);
});

test("queue reorder confirmations emit success and async operation failures emit error", async () => {
  const h = makeView();
  h.state.queue = { steeringIds: ["queued-1"] };
  h.view.queueRow("move", "queued-1", h.cx);
  assert.equal(h.fireCalls.at(-1).op, "queue_move");
  const reorder = h.view.toasts.items[0];
  assert.equal(reorder.level, "success");
  assert.equal(reorder.key, "queue-move");
  assert.equal(reorder.text, "Moved to the follow-ups: it goes after this run");

  h.view.toasts.clear();
  h.view.fireReal = true;
  h.view.req = async () => { throw new Error("offline"); };
  h.view.fire("queue_remove", { message: "queued-1" }, h.cx);
  await h.settle();
  const failed = h.view.toasts.items[0];
  assert.equal(failed.level, "error");
  assert.equal(failed.text, "queue_remove: offline");
});

test("validation and capability guardrails emit warning toasts", () => {
  const h = makeView();
  h.view.clientCommand("runtime", "pentagon", h.cx);
  assert.equal(h.view.toasts.items[0].level, "warning");
  assert.match(h.view.toasts.items[0].text, /Unknown Provider Runtime "pentagon"/);

  h.view.toasts.clear();
  h.state.phase = "working";
  h.view.clientCommand("runtime", "codex", h.cx);
  assert.equal(h.view.toasts.items[0].level, "warning");
  assert.match(h.view.toasts.items[0].text, /Switch the provider runtime after this run/);
  assert.deepEqual(h.reqCalls, [], "no switch is sent while working");
});

test("async Provider Runtime switches morph a keyed loading toast into success or error in place", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = makeView();
  h.view.awaitControlSwitch = async () => {
    await gate;
    return null;
  };
  h.view.clientCommand("runtime", "codex", h.cx);
  const loading = h.view.toasts.items[0];
  assert.equal(loading.level, "info");
  assert.equal(loading.key, "provider-runtime");
  assert.equal(loading.loading, true);
  assert.match(loading.text, /Switching provider runtime to Codex/);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(h.reqCalls.map((call) => call.op), ["send"]);
  assert.equal(h.reqCalls[0].args.text, "/runtime codex");

  release();
  await h.settle();
  const done = h.view.toasts.items[0];
  assert.equal(done.id, loading.id, "the completion replaces the loading toast in place");
  assert.equal(done.level, "success");
  assert.equal(done.key, "provider-runtime");
  assert.equal(done.loading, false);
  assert.equal(done.text, "Provider Runtime: Codex");

  const failure = makeView();
  failure.view.awaitControlSwitch = async () => ({ message: "RPC timeout", visible: false });
  failure.view.clientCommand("runtime", "codex", failure.cx);
  const pending = failure.view.toasts.items[0];
  await failure.settle();
  const error = failure.view.toasts.items[0];
  assert.equal(error.id, pending.id);
  assert.equal(error.level, "error");
  assert.equal(error.key, "provider-runtime");
  assert.equal(error.text, "Provider Runtime switch failed: RPC timeout");
});

test("Orchestrator switches clear the loading toast when the host shows a visible error notice", async () => {
  const h = makeView({ caps: { orchestrator } });
  h.view.awaitControlSwitch = async () => ({ message: "Orchestrator settings could not be saved", visible: true });
  h.view.clientCommand("orchestrator", "planner gemini-carbon-high", h.cx);
  const loading = h.view.toasts.items[0];
  assert.equal(loading.level, "info");
  assert.equal(loading.key, "orchestrator");
  assert.equal(loading.loading, true);

  await h.settle();
  assert.equal(h.view.toasts.items.length, 0, "the visible host error replaces the loading toast without duplicating it");
});

test("session cloning morphs a keyed loading toast into success and clears it on visible failure", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = makeView();
  h.state.sessionFile = "/sessions/original.jsonl";
  h.view.afterState(h.cx);
  h.view.awaitSessionClone = async () => {
    h.state.sessionFile = "/sessions/cloned.jsonl";
    h.view.afterState(h.cx);
    const surviving = h.view.toasts.items.find((item) => item.key === "clone-session");
    assert.ok(surviving, "the clone-session loading toast survives the cloned sessionFile transition");
    assert.equal(surviving.loading, true, "the surviving toast is still the loading state");
    await gate;
    return null;
  };
  h.view.clientCommand("clone-session", "", h.cx);
  const loading = h.view.toasts.items[0];
  assert.equal(loading.level, "info");
  assert.equal(loading.key, "clone-session");
  assert.equal(loading.loading, true);
  assert.equal(loading.text, "Cloning the whole session…");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.reqCalls[0].args.text, "/clone-session");

  release();
  await h.settle();
  const done = h.view.toasts.items[0];
  assert.equal(done.id, loading.id, "the cloned sessionFile arriving during the clone never resets the toast identity");
  assert.equal(done.level, "success");
  assert.equal(done.key, "clone-session");
  assert.equal(done.text, "Cloned the whole session: the original stays in /resume");

  const visible = makeView();
  visible.view.awaitSessionClone = async () => ({ message: "host refused", visible: true });
  visible.view.clientCommand("clone-session", "", visible.cx);
  assert.equal(visible.view.toasts.items[0].key, "clone-session");
  await visible.settle();
  assert.equal(visible.view.toasts.items.length, 0, "a visible host notice dismisses the loading toast");
});

test("Group Chat notifications pass the view context so the toast renders immediately", async () => {
  const toasts = new Toasts({ now: () => 1000 });
  const h = makeView({ toasts });
  const member = { id: "member-1", label: "codex #1", warm: false, sessionFile: null };
  const before = h.cx.notifies;
  const result = await h.view.openMemberTab(member, h.cx);
  assert.equal(result, null);
  assert.ok(h.cx.notifies > before, "the missing session toast notifies the view immediately");
  const toast = toasts.items[0];
  assert.ok(toast, "the warning toast renders in the pane");
  assert.equal(toast.level, "warning");
  assert.equal(toast.text, "codex #1 has no saved session to open");
});
