import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
const toastSource = await readFile(new URL("../mods/chat/toast.js", import.meta.url), "utf8");

class FakeElement {
  constructor(kind = "element") {
    this._isFake = true;
    this.kind = kind;
    this.nodes = [];
    this.props = {};
    this.methods = [];
    this.idValue = null;
    this.clickHandler = null;
    this.iconName = null;
    return new Proxy(this, {
      get(target, property, receiver) {
        if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
        if (typeof property !== "string" || property === "then" || property === "toJSON") return undefined;
        return (...args) => {
          target.methods.push([property, ...args]);
          switch (property) {
            case "id": target.idValue = args[0]; return receiver;
            case "child": target.nodes.push(args[0]); return receiver;
            case "children": target.nodes.push(...(args[0] ?? [])); return receiver;
            case "when": {
              const [condition, render] = args;
              if (!condition) return receiver;
              return render(receiver) ?? receiver;
            }
            case "on_click": target.clickHandler = args[0]; target.props[property] = args; return receiver;
            default: target.props[property] = args; return receiver;
          }
        };
      },
    });
  }
}

const div = () => new FakeElement("div");
const v_flex = () => new FakeElement("v_flex");
const h_flex = () => new FakeElement("h_flex");
const icon = (name, size) => {
  const el = new FakeElement("icon");
  el.iconName = name;
  el.iconSize = size;
  return el;
};
const spinner = (size, color) => {
  const el = new FakeElement("spinner");
  el.spinnerSize = size;
  el.spinnerColor = color ?? null;
  return el;
};
const alpha = (color, amount) => `${color}@${amount}`;
const message = (error) => String(error?.message ?? error);

const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

const toastBindings = { div, v_flex, h_flex, alpha, icon, spinner };
const { Toasts } = new Function(
  ...Object.keys(toastBindings),
  `${moduleBody(toastSource)}\nreturn { Toasts };`,
)(...Object.values(toastBindings));

const classSource = mainSource.slice(
  mainSource.indexOf("export default class HerdrChat extends View {"),
  mainSource.indexOf("\n}\n\n// The open picker in the debug dump"),
).replace("export default", "") + "\n}";

const chatBindings = {
  View: class {},
  div,
  v_flex,
  h_flex,
  Popup: { new: () => new FakeElement("popup") },
  alpha,
  icon,
  spinner,
  Toasts,
  message,
};
const ChatClass = new Function(
  ...Object.keys(chatBindings),
  `${classSource}\nreturn HerdrChat;`,
)(...Object.values(chatBindings));

const theme = {
  background: "background",
  foreground: "foreground",
  popover: "popover",
  muted: "muted",
  dim: "dim",
  hover: "hover",
  border: "border",
  input: "input",
  accent: "accent",
  ansi1: "red",
  ansi2: "green",
  blocked: "amber",
  solid: "solid",
  solid_foreground: "solid-fg",
};

const walk = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  out.push(node);
  for (const child of node.nodes ?? []) walk(child, out);
  return out;
};
const byId = (root, id) => walk(root).find((node) => node.idValue === id);
const textIn = (node) => typeof node === "string" ? node : (node?.nodes ?? []).map(textIn).join("");

function makeView({ rewindBlocked = null, updater = null, conn = {}, phase = "idle", conflict = null, toasts = null } = {}) {
  const view = Object.create(ChatClass.prototype);
  Object.assign(view, {
    chat: "c-banner-test",
    groupMode: false,
    sub: null,
    peekMode: false,
    handoff: null,
    confirmClose: null,
    byeAt: null,
    editingSendQueue: null,
    rewindBlocked,
    rewindPending: null,
    debug: { marks: 0, mark() { this.marks++; } },
    logLines: [],
    toasts: toasts ?? new Toasts({ now: () => 1000 }),
    updater: { bar: () => updater },
    conn: { status: "connected", error: null, welcome: {}, ...conn },
    store: {
      state: {
        provider: "codex",
        providerName: "Codex",
        capabilities: { codexRewind: true },
        phase,
        error: null,
        conflict,
        sessionFile: "/sessions/current.jsonl",
      },
    },
    composer: {
      value: "",
      chips: [],
      quotes: [],
      draft: () => ({ text: "", images: [], quotes: [] }),
      delegationTarget: () => null,
    },
  });
  view.providerName = () => "Codex";
  view.providerId = () => "codex";
  view.caps = () => view.store.state.capabilities;
  return view;
}

const blockedState = (checking = false) => ({
  sessionFile: "/sessions/current.jsonl",
  checking,
  pending: {
    provider: "codex",
    oldSessionFile: "/sessions/current.jsonl",
    newSessionFile: "/sessions/current.jsonl",
    expectedTurnIds: ["t1", "t2"],
    snapshotTurnIds: ["t1", "t2", "t3"],
    beforeTurnId: "t2",
    preview: { text: "kept message", quotes: [] },
  },
});

test("blocked-rewind banner renders in error semantics after host/conflict/handoff banners and before the updater bar", () => {
  const blocked = blockedState();
  const view = makeView({ rewindBlocked: blocked, updater: { text: "Update ready", button: true } });

  const banner = view.banner(theme);
  assert.ok(banner, "the blocked-rewind banner renders");
  assert.equal(banner.props.border_color[0], `${theme.ansi1}@0.35`, "banner uses the error border tint");
  assert.equal(banner.props.bg[0], `${theme.ansi1}@0.08`, "banner uses the error background tint");
  const lead = banner.nodes[0];
  assert.equal(lead.kind, "icon");
  assert.equal(lead.iconName, "alert");
  assert.equal(lead.props.text_color[0], theme.ansi1, "the alert icon is error-colored");
  const text = textIn(banner);
  assert.match(text, /Codex history could not be verified/);
  assert.match(text, /Sending is paused until history verification succeeds/);
  assert.doesNotMatch(text, /Update ready/, "the blocked-rewind banner outranks the pending-update bar");
  const button = byId(banner, "banner-rewind-retry");
  assert.ok(button, "the Retry /rewind button renders");
  assert.match(textIn(button), /Retry \/rewind/);

  view.conn.status = "failed";
  view.conn.error = "Host failed to start";
  assert.match(textIn(view.banner(theme)), /Host failed to start/, "host failures outrank blocked rewind");
  assert.equal(byId(view.banner(theme), "banner-rewind-retry"), undefined);

  view.conn.status = "connected";
  view.store.state.phase = "conflict";
  view.store.state.conflict = { chat: false };
  assert.match(textIn(view.banner(theme)), /This session is open in another Codex/, "conflict banners outrank blocked rewind");
  assert.equal(byId(view.banner(theme), "banner-rewind-retry"), undefined);

  view.store.state.phase = "handoff";
  assert.match(textIn(view.banner(theme)), /open in its terminal UI/, "handoff banners outrank blocked rewind");
  assert.equal(byId(view.banner(theme), "banner-rewind-retry"), undefined);

  view.store.state.phase = "exited";
  view.store.state.error = "Codex exited";
  assert.match(textIn(view.banner(theme)), /Codex exited/, "exited phases outrank blocked rewind");
  assert.equal(byId(view.banner(theme), "banner-rewind-retry"), undefined);
});

test("clicking Retry /rewind verifies history, shows Verifying… while checking, and clears the banner once unblocked", async () => {
  const blocked = blockedState();
  const view = makeView({ rewindBlocked: blocked });
  view.rewindPending = blocked.pending;
  view.store.state.sessionFile = "/sessions/current.jsonl";
  const requests = [];
  const finished = [];
  let releaseCheck;
  const gate = new Promise((resolve) => { releaseCheck = resolve; });
  let loaderStarted = 0;
  view.req = async (op, args) => {
    requests.push({ op, args });
    return { disposition: "handled" };
  };
  view.loadRewindTurnIds = async () => {
    loaderStarted += 1;
    return gate;
  };
  view.finishRewind = async (pending, sessionFile) => {
    finished.push({ pending, sessionFile });
    view.rewindBlocked = null;
    view.rewindPending = null;
  };

  const tasks = [];
  const cx = {
    notifies: 0,
    spawn(fn) {
      const task = Promise.resolve().then(() => fn(cx));
      tasks.push(task);
      return null;
    },
    notify() { this.notifies++; },
  };
  const settle = async () => {
    while (tasks.length) await Promise.all(tasks.splice(0));
  };

  const initial = view.banner(theme);
  const retry = byId(initial, "banner-rewind-retry");
  assert.ok(retry.clickHandler, "the Retry /rewind button is wired to a control");
  const notifiesBefore = cx.notifies;
  const marksBefore = view.debug.marks;
  retry.clickHandler({}, cx);

  assert.equal(blocked.checking, true, "clicking the button marks verification as checking");
  assert.ok(cx.notifies > notifiesBefore, "clicking Retry /rewind repaints immediately before verification settles");
  assert.ok(view.debug.marks > marksBefore, "clicking Retry /rewind marks the debug view dirty immediately");
  const checking = view.banner(theme);
  assert.match(textIn(checking), /Sending is paused/, "the banner stays visible while checking");
  const checkingButton = byId(checking, "banner-rewind-retry");
  assert.match(textIn(checkingButton), /Verifying…/, "the button reflects the Verifying… state");
  assert.doesNotMatch(textIn(checkingButton), /Retry \/rewind/);

  checkingButton.clickHandler({}, cx);

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(loaderStarted, 1, "a second click while checking does not start another verification");
  assert.deepEqual(requests.map((entry) => entry.op), ["switch_session"], "recovery reloads the blocked session first");
  assert.equal(requests[0].args.path, "/sessions/current.jsonl");
  assert.equal(loaderStarted, 1, "verification is in progress");

  releaseCheck(["t1", "t2"]);
  await settle();

  assert.equal(finished.length, 1, "verified history completes the pending rewind");
  assert.equal(finished[0].pending, blocked.pending);
  assert.equal(finished[0].sessionFile, "/sessions/current.jsonl");
  assert.equal(view.rewindBlocked, null, "the blocked state clears once verification succeeds");
  assert.equal(view.banner(theme), null, "the banner disappears cleanly after recovery");
});

test("sending while blocked emits an immediate warning toast instead of failing silently", () => {
  const view = makeView({ rewindBlocked: blockedState() });
  const cx = { notifies: 0, notify() { this.notifies++; } };

  view.composer.value = "try to send";
  assert.equal(view.send(cx), false);
  assert.equal(view.toasts.items.length, 1);
  assert.equal(view.toasts.items[0].level, "warning");
  assert.match(view.toasts.items[0].text, /history is blocked.*retry history verification/i);
  assert.ok(cx.notifies > 0);

  view.toasts.clear();
  view.composer.value = "/copy";
  assert.equal(view.send(cx), false, "local commands are also paused while history is blocked");
  assert.equal(view.toasts.items.length, 1);
  assert.equal(view.toasts.items[0].level, "warning");
  assert.match(view.toasts.items[0].text, /history needs to be reloaded before sending/);
});
