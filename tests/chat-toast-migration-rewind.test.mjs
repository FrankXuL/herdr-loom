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

const { Toasts, toastStack } = new Function(
  "div", "v_flex", "h_flex", "alpha", "icon", "spinner",
  `${moduleBody(toastSource)}\nreturn { Toasts, toastStack };`,
)(div, v_flex, h_flex, alpha, icon, spinner);

const classSource = mainSource.slice(
  mainSource.indexOf("export default class HerdrChat extends View {"),
  mainSource.indexOf("\n}\n\n// The open picker in the debug dump"),
).replace("export default", "") + "\n}";

const overlays = [];
const runs = [];
const editor = { impl: async () => { throw new Error("no editor"); } };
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
  toastStack,
  samePlan: () => true,
  message: (error) => String(error?.message ?? error),
  PROVIDER_NAMES: { codex: "Codex", myflicker: "MyFlicker" },
  DEFAULT_PROVIDER: "codex",
  MOD: "chat",
  panes: () => [],
  modPanes: () => [],
  readDoc: async () => ({}),
  spaces: () => [],
  run: (...args) => runs.push(args),
  openOverlay: (payload) => { overlays.push(payload); return { close() {} }; },
  delegatedRecipientId: (id) => `delegated:${id}`,
  isLoomLayout: () => false,
  shared: () => "other",
  homeRel: () => null,
  appHome: () => "/app",
  openInExternalEditor: (...args) => editor.impl(...args),
  readConfig: async () => { throw new Error("missing config"); },
  hc: async () => ({ code: 1, stdout: "", stderr: "" }),
};

const ChatClass = new Function(
  ...Object.keys(bindings),
  `${classSource}\nreturn HerdrChat;`,
)(...Object.values(bindings));

function makeView({ overrides = {}, delegations = null } = {}) {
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
  const restored = [];
  const quotes = [];
  const state = {
    provider: "codex",
    providerName: "Codex",
    capabilities: { codexRewind: true },
    phase: "idle",
    items: [],
    commands: [],
    sessionFile: "/sessions/current.jsonl",
    cwd: "/work",
    dialog: null,
    conflict: null,
  };
  const view = Object.create(ChatClass.prototype);
  Object.assign(view, {
    chat: "c-rewind-test",
    cwd: "/work",
    groupMode: false,
    sub: null,
    peekMode: false,
    place: null,
    toasts: new Toasts({ now: () => 1000 }),
    debug: { marks: 0, mark() { this.marks++; } },
    logLines: [],
    rewindPending: null,
    rewindBlocked: null,
    rewindAliases: { saveDraft: async () => true, draft: () => null },
    delegation: delegations,
    handoff: null,
    autonomous: null,
    store: {
      state,
      items: state.items,
      hasOlder: true,
      prepend() {},
      working() { return this.state.phase === "working"; },
      sentPrompts: () => [],
    },
    composer: {
      value: "",
      chips: [],
      quotes: [],
      recoveries: [],
      menu: null,
      message() { return this.value; },
      clear() { this.value = ""; },
      focus() {},
      addQuote(quote) { quotes.push(quote); },
      restoreDraft(draft) { restored.push(draft); },
      hasDraft() { return Boolean(this.value); },
      draft() { return { text: this.value, images: [], quotes: [] }; },
    },
    timeline: { prepended() {}, toBottom() {} },
    log() {},
    req: async () => ({ disposition: "handled" }),
    openPicker() {},
    closePicker() {},
    fire() {},
    myPane: () => null,
    runAutonomousWatch() {},
  });
  Object.assign(view, overrides);
  const settle = async () => {
    while (tasks.length) await Promise.all(tasks.splice(0));
  };
  return { view, cx, settle, restored, quotes };
}

const makeBlocked = () => ({
  sessionFile: "/sessions/current.jsonl",
  checking: false,
  pending: {
    provider: "codex",
    oldSessionFile: "/sessions/current.jsonl",
    newSessionFile: "/sessions/current.jsonl",
    expectedTurnIds: ["t1", "t2"],
    snapshotTurnIds: ["t1", "t2", "t3"],
    beforeTurnId: "t2",
    draft: { text: "original draft", images: [], quotes: [] },
    previousRewindDraftActive: false,
    previousRewindRequiresAttachments: false,
    pauseAdded: false,
    previousPause: null,
    preview: { text: "kept message", quotes: [] },
  },
});

test("blocked rewind recovery emits success or error toasts keyed by rewind-recovery", async () => {
  const restored = makeView();
  const blocked = makeBlocked();
  restored.view.rewindBlocked = blocked;
  restored.view.rewindPending = blocked.pending;
  restored.view.removePreviousRewindDraft = async () => {};
  restored.view.loadRewindTurnIds = async () => ["t1", "t2", "t3"];
  restored.view.retryBlockedRewind(restored.cx);
  await restored.settle();
  const success = restored.view.toasts.items[0];
  assert.equal(success.level, "success");
  assert.equal(success.key, "rewind-recovery");
  assert.equal(success.text, "Codex history and draft were restored.");
  assert.equal(restored.restored.length, 1, "the blocked draft is restored");

  const failed = makeView();
  const blocked2 = makeBlocked();
  failed.view.rewindBlocked = blocked2;
  failed.view.rewindPending = blocked2.pending;
  failed.view.loadRewindTurnIds = async () => ["unexpected"];
  failed.view.retryBlockedRewind(failed.cx);
  await failed.settle();
  const error = failed.view.toasts.items[0];
  assert.equal(error.level, "error");
  assert.equal(error.key, "rewind-recovery");
  assert.match(error.text, /history is still blocked because neither the original nor selected cut could be verified/);
  assert.ok(failed.view.rewindBlocked, "the blocked state stays active");
});

test("rewind guardrails emit warning toasts", () => {
  const h = makeView();
  h.view.rewindPending = { oldSessionFile: "/sessions/current.jsonl" };
  h.view.openRewindPicker(h.cx);
  const warning = h.view.toasts.items[0];
  assert.equal(warning.level, "warning");
  assert.equal(warning.text, "A Codex rewind is already in progress");
});

test("Quote Chip attachment confirms with a success toast and copy selection is a keyed copy confirmation", () => {
  const h = makeView();
  assert.equal(h.view.attachQuote({ text: "quoted reply", source: "Primary Agent", label: "Earlier answer" }, h.cx), true);
  assert.equal(h.quotes.length, 1);
  const quote = h.view.toasts.items[0];
  assert.equal(quote.level, "success");
  assert.equal(quote.key, "quote");
  assert.equal(quote.text, "Quote attached · Primary Agent Earlier answer");

  h.view.toasts.clear();
  h.view.copySelection("selection", h.cx);
  const copy = h.view.toasts.items[0];
  assert.equal(copy.level, "success");
  assert.equal(copy.key, "copy");
  assert.equal(copy.text, "Copied 9 characters");
  assert.deepEqual(h.cx.copied, ["selection"]);
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test("reopening a cold Delegated Session shows a keyed loading toast that clears on success or becomes an error", async () => {
  const gate = deferred();
  const opened = makeView({
    delegations: {
      sessionState: () => ({ terminal: null, resumable: true, reopenable: false }),
      peek: () => gate.promise,
    },
  });
  opened.view.peekDelegation("s-1", opened.cx);
  await Promise.resolve();
  const loading = opened.view.toasts.items[0];
  assert.equal(loading.level, "info");
  assert.equal(loading.key, "delegation-reopen");
  assert.equal(loading.loading, true);
  assert.equal(loading.text, "Reopening Delegated Session…");
  gate.resolve({ terminal: "term-1", chat: "s-1", provider: "codex", label: "codex #1" });
  await opened.settle();
  assert.equal(opened.view.toasts.items.length, 0, "a clean reopen dismisses the loading toast");
  assert.equal(overlays.length >= 1, true, "Peek opens over the Chat");
  assert.equal(opened.view.lastPeek.terminal, "term-1");

  const failGate = deferred();
  const failed = makeView({
    delegations: {
      sessionState: () => ({ terminal: null, resumable: true, reopenable: false }),
      peek: async () => {
        await failGate.promise;
        throw new Error("host failed");
      },
    },
  });
  failed.view.peekDelegation("s-2", failed.cx);
  await Promise.resolve();
  const pending = failed.view.toasts.items[0];
  assert.equal(pending.loading, true, "the loading toast is visible while reopening");
  failGate.resolve();
  await failed.settle();
  const error = failed.view.toasts.items[0];
  assert.equal(error.id, pending.id, "the failure replaces the loading toast in place");
  assert.equal(error.level, "error");
  assert.equal(error.key, "delegation-reopen");
  assert.equal(error.loading, false);
  assert.equal(error.text, "Peek: host failed");
});

test("cold Peek Delegated Session host-start failure emits a persistent error toast", async () => {
  const h = makeView({
    delegations: {
      sessionState: () => ({ terminal: null, resumable: true }),
      peek: async () => ({ terminal: null, reason: "failed" }),
    },
  });
  h.view.peekDelegation("s-4", h.cx);
  await h.settle();
  const error = h.view.toasts.items[0];
  assert.ok(error, "the failed Peek surfaces a toast");
  assert.equal(error.level, "error");
  assert.equal(error.key, "delegation-reopen");
  assert.equal(error.loading, false);
  assert.equal(error.durationMs, null, "error toasts persist until dismissed");
  assert.equal(error.text, "That Delegated Session's host didn't start");
});

test("promoting a cold Delegated Session replaces loading with a warning guardrail when unresumable", async () => {
  const gate = deferred();
  const h = makeView({
    delegations: {
      sessionState: () => ({ terminal: null, resumable: true }),
      promote: () => gate.promise,
    },
  });
  h.view.promoteDelegation("s-3", h.cx);
  await Promise.resolve();
  const loading = h.view.toasts.items[0];
  assert.equal(loading.level, "info");
  assert.equal(loading.key, "delegation-reopen");
  gate.resolve({ ok: false, reason: "unresumable" });
  await h.settle();
  const warning = h.view.toasts.items[0];
  assert.equal(warning.id, loading.id);
  assert.equal(warning.level, "warning");
  assert.equal(warning.key, "delegation-reopen");
  assert.equal(warning.text, "That Delegated Session has no saved conversation to resume yet");
});

test("autonomous delegation toggles share an info key while enable failures emit error", async () => {
  let enabled = false;
  const h = makeView({
    overrides: {
      autonomous: {
        isEnabled: () => enabled,
        enable: async () => { enabled = true; return { ok: true }; },
        disable: async () => { enabled = false; },
        snapshot: () => ({ enabled }),
      },
    },
  });
  h.view.toggleAutoDelegation(true, h.cx);
  await h.settle();
  const on = h.view.toasts.items[0];
  assert.equal(on.level, "info");
  assert.equal(on.key, "auto-delegate");
  assert.equal(on.text, "Autonomous delegation on · active for later turns");

  h.view.toggleAutoDelegation(false, h.cx);
  await h.settle();
  assert.equal(h.view.toasts.items.length, 1, "the off toggle replaces the on toast in place");
  assert.equal(h.view.toasts.items[0].id, on.id);
  assert.equal(h.view.toasts.items[0].level, "info");
  assert.equal(h.view.toasts.items[0].text, "Autonomous delegation off");

  const failed = makeView({
    overrides: {
      autonomous: {
        isEnabled: () => false,
        enable: async () => ({ ok: false, message: "skills folder missing" }),
        disable: async () => {},
        snapshot: () => ({}),
      },
    },
  });
  failed.view.toggleAutoDelegation(true, failed.cx);
  await failed.settle();
  const error = failed.view.toasts.items[0];
  assert.equal(error.level, "error");
  assert.equal(error.text, "skills folder missing");
});

test("slash hand-off and history failures surface as warning or error toasts", async () => {
  const transcript = makeView();
  transcript.view.conn = { hostTerminal: () => null };
  transcript.view.showTranscript(transcript.cx);
  assert.equal(transcript.view.toasts.items[0].level, "warning");
  assert.equal(transcript.view.toasts.items[0].text, "The chat's host isn't running");

  const handoff = makeView();
  handoff.view.startHandoff("session", "tui", handoff.cx);
  await handoff.settle();
  const slashError = handoff.view.toasts.items[0];
  assert.equal(slashError.level, "error");
  assert.equal(slashError.text, "/tui: missing config");

  const history = makeView();
  history.view.store.items = [{ id: "item-1" }];
  history.view.req = async () => { throw new Error("offline"); };
  history.view.fetchOlder(history.cx);
  await history.settle();
  const loadError = history.view.toasts.items[0];
  assert.equal(loadError.level, "error");
  assert.equal(loadError.text, "history: offline");
});

test("file links emit warning for out-of-folder previews and error when opening fails", async () => {
  const h = makeView();
  h.view.enlarge("/outside/image.png", null, h.cx);
  const guard = h.view.toasts.items[0];
  assert.equal(guard.level, "warning");
  assert.equal(guard.text, "Can't show a file outside the app's folder");

  h.view.toasts.clear();
  editor.impl = async () => { throw new Error("no editor"); };
  h.view.openFile("src/app.js", 10, h.cx);
  await h.settle();
  const error = h.view.toasts.items[0];
  assert.equal(error.level, "error");
  assert.equal(error.text, "open src/app.js: no editor");
});
