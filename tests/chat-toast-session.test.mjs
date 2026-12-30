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

const notifications = [];
const sharedState = {};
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
  message: (error) => String(error?.message ?? error),
  notify: (payload) => notifications.push(payload),
  updates: () => ({ app: { version: "1.2.3" } }),
  shared: (key) => sharedState[key] ?? null,
  setShared: (key, value) => { sharedState[key] = value; },
};

const ChatClass = new Function(
  ...Object.keys(bindings),
  `${classSource}\nreturn HerdrChat;`,
)(...Object.values(bindings));

function makeView({ toasts = null } = {}) {
  const view = Object.create(ChatClass.prototype);
  Object.assign(view, {
    chat: "c-session-test",
    groupMode: false,
    sub: null,
    provider: "codex",
    toasts: toasts ?? new Toasts({ now: () => 1000 }),
    debug: { marks: 0, mark() { this.marks++; } },
    logLines: [],
    primaryQueueSessionFile: null,
    primaryQueueBindingInitialized: false,
    rewindPending: null,
    delegation: null,
    dialog: { sync() {} },
    composer: { menu: null, dialogKeys: false, askCard: null },
    asyncQuestions: null,
    editorAcked: null,
    planShown: null,
    store: {
      state: {
        sessionFile: null,
        editorText: undefined,
        plan: null,
      },
    },
    syncRewindDraftScope() {},
    syncPrimaryQueueScope(file) {
      this.primaryQueueSessionFile = file;
      this.primaryQueueBindingInitialized = true;
    },
    observePrimaryQueue() {},
    publishContext() {},
    providerName() { return "Codex"; },
  });
  return view;
}

const cxStub = () => ({ notifies: 0, notify() { this.notifies++; } });

test("runtime toast records route into the in-pane stack at matching levels while staying in the Chat log", () => {
  notifications.length = 0;
  const view = makeView();
  const cx = cxStub();

  const cases = [
    { level: "info", expected: "info" },
    { level: "warning", expected: "warning" },
    { level: "error", expected: "error" },
    { level: "unknown", expected: "info" },
    { level: undefined, expected: "info" },
  ];
  for (const [index, entry] of cases.entries()) {
    const text = `Runtime notice ${index}`;
    const before = view.logLines.length;
    view.onRecord({ t: "toast", level: entry.level, text }, cx);
    const newest = view.toasts.items[0];
    assert.equal(newest?.text, text, `runtime ${entry.level} toast renders in-pane`);
    assert.equal(newest?.level, entry.expected, `runtime ${entry.level} maps to ${entry.expected}`);
    const added = view.logLines.slice(before);
    assert.equal(added.length, 1, "a runtime toast logs exactly one Chat log entry");
    assert.ok(added[0].endsWith(`toast ${entry.expected}: ${text}`), "the Chat log records the normalized runtime toast level");
  }
  assert.deepEqual(notifications, [], "runtime toasts never escape to app-wide notifications");
  assert.equal(cx.notifies, cases.length, "each runtime toast refreshes the view");
});

test("flash logs every emitted notification including cards evicted by the stack cap", () => {
  const view = makeView();
  const cx = cxStub();
  const before = view.logLines.length;
  const texts = ["first warning", "second warning", "third warning", "fourth warning"];
  for (const text of texts) view.flash(text, cx, { level: "warning" });

  assert.equal(view.toasts.items.length, 3, "the stack caps at three cards");
  assert.equal(view.toasts.items.some((item) => item.text === texts[0]), false, "the oldest warning was evicted");
  const added = view.logLines.slice(before);
  assert.equal(added.length, texts.length, "every emitted toast logs once even when evicted");
  for (const text of texts) {
    assert.ok(added.some((line) => line.endsWith(`toast warning: ${text}`)), `the Chat log records ${text}`);
  }

  const beforeClear = view.logLines.length;
  view.flash("", cx);
  assert.equal(view.logLines.length, beforeClear, "an empty flash clears the stack without logging a toast");
});

test("the window-level hidden-pane fallback notification remains on app-wide notifications", () => {
  notifications.length = 0;
  delete sharedState["chat.hiddenPaneFallback"];
  const view = makeView();
  view.toasts.push({ text: "Still here", level: "info" });

  view.noticeFallback("thin seam fallback");

  assert.equal(notifications.length, 1, "the fallback emits one app-wide notification");
  assert.equal(notifications[0].title, "Chat");
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].body, /thin seam fallback/);
  assert.equal(view.toasts.items[0].text, "Still here", "the fallback is not pushed into the in-pane toast stack");
});

test("initial binding preserves active toasts and genuine session switches clear them", () => {
  const view = makeView();
  const cx = cxStub();
  view.flash("Starting up", cx, { level: "info" });
  assert.equal(view.toasts.items.length, 1);

  view.store.state.sessionFile = "/sessions/first.jsonl";
  view.afterState(cx);
  assert.equal(view.toasts.items.length, 1, "binding the initial session file preserves startup toasts");
  assert.equal(view.primaryQueueSessionFile, "/sessions/first.jsonl");

  view.flash("Old session warning", cx, { level: "warning" });
  view.store.state.sessionFile = "/sessions/second.jsonl";
  view.afterState(cx);
  assert.equal(view.toasts.items.length, 0, "switching to another native session file clears stale toasts");
  assert.equal(view.primaryQueueSessionFile, "/sessions/second.jsonl");

  view.flash("Before new conversation", cx, { level: "warning" });
  view.store.state.sessionFile = null;
  view.afterState(cx);
  assert.equal(view.toasts.items.length, 0, "/new clearing the native session file clears stale toasts");

  view.flash("Fresh conversation notice", cx, { level: "info" });
  view.store.state.sessionFile = "/sessions/third.jsonl";
  view.afterState(cx);
  assert.equal(view.toasts.items.length, 1, "binding the new conversation's first session file keeps its toasts");
});

test("sub views preserve toasts on initial binding and clear them on genuine session switches through the real syncPrimaryQueueScope", () => {
  const view = makeView();
  view.sub = { id: "s-1" };
  delete view.syncPrimaryQueueScope; // use the real HerdrChat implementation
  const cx = cxStub();
  view.flash("Reopening Delegated Session…", cx, { level: "info", key: "delegation-reopen", loading: true });
  assert.equal(view.toasts.items.length, 1);

  view.store.state.sessionFile = "/sessions/delegated-a.jsonl";
  view.afterState(cx);
  assert.equal(view.toasts.items.length, 1, "initial binding in a sub view preserves active toasts");
  assert.equal(view.primaryQueueBindingInitialized, false, "the primary queue scope stays untouched in a sub view");

  view.flash("Stale sub-view warning", cx, { level: "warning" });
  view.store.state.sessionFile = "/sessions/delegated-b.jsonl";
  view.afterState(cx);
  assert.equal(view.toasts.items.length, 0, "a genuine session switch in a sub view clears stale toasts");

  view.flash("Sub-view fresh conversation notice", cx, { level: "info" });
  view.store.state.sessionFile = null;
  view.afterState(cx);
  assert.equal(view.toasts.items.length, 0, "/new clearing the session file clears stale toasts in a sub view");
});

test("rewind scope moves preserve active toasts so rewind completion feedback survives", () => {
  const view = makeView();
  const cx = cxStub();
  view.store.state.sessionFile = "/sessions/before-rewind.jsonl";
  view.afterState(cx);
  view.rewindPending = { oldSessionFile: "/sessions/before-rewind.jsonl", newSessionFile: null };
  view.flash("Rewind complete", cx, { level: "success" });

  view.store.state.sessionFile = "/sessions/after-rewind.jsonl";
  view.afterState(cx);

  assert.equal(view.toasts.items.length, 1, "a rewind-driven scope move never clears the rewind toast");
  assert.equal(view.toasts.items[0].text, "Rewind complete");
  assert.equal(view.toasts.items[0].level, "success");
});
