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
    view.onRecord({ t: "toast", level: entry.level, text }, cx);
    const newest = view.toasts.items[0];
    assert.equal(newest?.text, text, `runtime ${entry.level} toast renders in-pane`);
    assert.equal(newest?.level, entry.expected, `runtime ${entry.level} maps to ${entry.expected}`);
    assert.ok(view.logLines.some((line) => line.endsWith(`toast ${entry.level}: ${text}`)), "the Chat log still records the runtime toast");
  }
  assert.deepEqual(notifications, [], "runtime toasts never escape to app-wide notifications");
  assert.equal(cx.notifies, cases.length, "each runtime toast refreshes the view");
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
