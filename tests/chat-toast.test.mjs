import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const toastSource = await readFile(new URL("../mods/chat/toast.js", import.meta.url), "utf8");
const body = toastSource.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

class FakeElement {
  constructor(kind = "element") {
    this._isFake = true;
    this.kind = kind;
    this.nodes = [];
    this.props = {};
    this.methods = [];
    this.idValue = null;
    this.clickHandler = null;
    this.hoverHandler = null;
    this.keyHandler = null;
    this.iconName = null;
    this.iconSize = null;
    this.spinnerSize = null;
    this.spinnerColor = null;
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
            case "on_hover": target.hoverHandler = args[0]; target.props[property] = args; return receiver;
            case "on_key_down": target.keyHandler = args[0]; target.props[property] = args; return receiver;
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

const bindings = { div, v_flex, h_flex, alpha, icon, spinner };
const toastModule = new Function(
  ...Object.keys(bindings),
  `${body}\nreturn { Toasts, toastStack, toastMaxWidth };`,
)(...Object.values(bindings));
const { Toasts, toastStack, toastMaxWidth } = toastModule;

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
const iconOf = (node) => walk(node).find((entry) => entry.kind === "icon");
const spinnerOf = (node) => walk(node).find((entry) => entry.kind === "spinner");

function cxStub() {
  return {
    copied: [],
    notifies: 0,
    write_to_clipboard(text) { this.copied.push(text); },
    notify() { this.notifies++; },
  };
}

test("the four semantic levels render distinct icons, tinted borders, popover surfaces, shadows and action buttons", () => {
  const long = "This validation message is deliberately long so that it must wrap across multiple lines without ever being cut off by truncation.";
  const expectations = [
    ["success", "Copied the last answer", "circle-check", theme.ansi2],
    ["info", "Thinking: high", "info", theme.accent],
    ["warning", long, "alert", theme.blocked],
    ["error", `send: ${long}`, "alert", theme.ansi1],
  ];
  for (const [level, text, iconName, color] of expectations) {
    const toasts = new Toasts({ now: () => 1000 });
    const item = toasts.push({ text, level });
    const cx = cxStub();
    const stack = toastStack(toasts, theme, { width: 900, cx });
    assert.ok(stack, "a non-empty stack renders");
    assert.equal(stack.idValue, "chat-toasts");
    assert.ok(stack.props.absolute, "the stack floats over the pane");
    assert.equal(stack.props.right[0], 16);
    assert.equal(stack.props.top[0], 8);
    const card = byId(stack, `chat-toast-${item.id}`);
    assert.ok(card, `card ${level} renders`);
    assert.equal(card.props.bg[0], theme.popover, "card uses the popover surface");
    assert.ok(card.props.shadow_md, "card uses a medium shadow");
    assert.ok(card.props.border_1, "card has an explicit hairline border");
    assert.equal(card.props.border_color[0], `${color}@0.35`, "border is alpha-tinted with the semantic color");
    const lead = card.nodes[0];
    assert.equal(lead?.iconName, iconName, `level ${level} uses its semantic icon`);
    assert.equal(lead?.props.text_color?.[0], color, `level ${level} uses its semantic color`);
    assert.ok(byId(card, `chat-toast-close-${item.id}`), "every card has a close button");
    assert.equal(Boolean(byId(card, `chat-toast-copy-${item.id}`)), level === "error", "only error cards have a copy button");
    const body = walk(card).find((node) => node.nodes?.some((child) => typeof child === "string" && child.length > 0));
    assert.ok(body, "the card renders its text body");
    assert.ok(body.props.whitespace_normal, "body text wraps");
    assert.equal("truncate" in body.props, false, "body text is never truncated");
    assert.equal(textIn(card), text, "the full text is preserved");
  }

  const ordered = new Toasts({ now: () => 1000 });
  const first = ordered.push({ text: "first", level: "success" });
  const second = ordered.push({ text: "second", level: "info" });
  const third = ordered.push({ text: "third", level: "warning" });
  const stack = toastStack(ordered, theme, { width: 900, cx: cxStub() });
  const cards = stack.nodes.filter((node) => node.idValue?.startsWith("chat-toast-") && !node.idValue.startsWith("chat-toast-copy-") && !node.idValue.startsWith("chat-toast-close-"));
  assert.deepEqual(cards.map((card) => card.idValue), [
    `chat-toast-${third.id}`, `chat-toast-${second.id}`, `chat-toast-${first.id}`,
  ], "cards stack newest first");
});

test("cards cap their width at 360px and shrink for narrow panes while wrapping full text", () => {
  const toasts = new Toasts({ now: () => 1000 });
  const long = "A detailed error message that must remain readable at every pane width without truncation, including in narrow split layouts.";
  const item = toasts.push({ text: long, level: "error" });

  assert.equal(toastMaxWidth(900), 360);
  assert.equal(toastMaxWidth(0), 360, "an unmeasured pane keeps the 360px cap");
  assert.equal(toastMaxWidth(260), 228, "narrow panes shrink the card to fit the inset");
  assert.ok(toastMaxWidth(260) < toastMaxWidth(900));

  const wide = toastStack(toasts, theme, { width: 900, cx: cxStub() });
  assert.equal(byId(wide, `chat-toast-${item.id}`).props.max_w[0], 360);
  const narrow = toastStack(toasts, theme, { width: 260, cx: cxStub() });
  const narrowCard = byId(narrow, `chat-toast-${item.id}`);
  assert.equal(narrowCard.props.max_w[0], 228);
  assert.equal(textIn(narrowCard), long);
  const body = walk(narrowCard).find((node) => node.nodes?.includes(long));
  assert.ok(body.props.whitespace_normal);
  assert.equal("truncate" in body.props, false);
});

test("lifetimes follow semantic tiers and loading toasts use a 30s safety timeout", () => {
  const short = new Toasts({ now: () => 1000 });
  const success = short.push({ text: "Saved", level: "success" });
  const info = short.push({ text: "Mode: plan", level: "info" });
  assert.equal(short.tick(3999), false);
  assert.equal(short.items.length, 2);
  assert.equal(short.tick(4000), true, "success and info expire after 3 seconds");
  assert.equal(short.items.length, 0);
  assert.equal(short.items.some((item) => item.id === success.id || item.id === info.id), false);

  const warningToasts = new Toasts({ now: () => 1000 });
  const warning = warningToasts.push({ text: "Check the input", level: "warning" });
  const error = warningToasts.push({ text: "send failed", level: "error" });
  warningToasts.tick(6999);
  assert.ok(warningToasts.items.some((item) => item.id === warning.id), "warning is still visible before 6 seconds");
  warningToasts.tick(7000);
  assert.equal(warningToasts.items.some((item) => item.id === warning.id), false, "warning expires after 6 seconds");
  assert.ok(warningToasts.items.some((item) => item.id === error.id), "error remains until dismissed");

  const loadingToasts = new Toasts({ now: () => 1000 });
  const loading = loadingToasts.push({ text: "Switching Provider Runtime…", level: "info", loading: true, key: "runtime" });
  const persistentError = loadingToasts.push({ text: "persistent error", level: "error" });
  loadingToasts.tick(30999);
  assert.ok(loadingToasts.items.some((item) => item.id === loading.id), "loading stays past the 3s window");
  assert.ok(loadingToasts.items.some((item) => item.id === persistentError.id), "error remains until dismissed");
  loadingToasts.tick(31000);
  assert.equal(loadingToasts.items.some((item) => item.id === loading.id), false, "loading falls back after 30 seconds");
  assert.equal(loadingToasts.items.some((item) => item.id === persistentError.id), true, "persistent errors outlive the loading safety timeout");
});

test("a loading toast shows a spinner and morphs in place when the same key completes", () => {
  let now = 1000;
  const toasts = new Toasts({ now: () => now });
  const started = toasts.push({ text: "Switching Provider Runtime to Codex…", level: "info", loading: true, key: "provider-runtime" });
  assert.equal(started.id, 1);

  const pendingView = toastStack(toasts, theme, { width: 900, cx: cxStub() });
  const pendingCard = byId(pendingView, "chat-toast-1");
  assert.ok(spinnerOf(pendingCard.nodes[0]), "a loading toast shows the spinner");
  assert.equal(pendingCard.nodes[0].kind, "spinner", "the spinner replaces the static icon while loading");

  now = 1500;
  const completed = toasts.push({ text: "Provider Runtime: Codex", level: "success", key: "provider-runtime" });
  assert.equal(completed.id, started.id, "the completion keeps the same card identity");
  assert.equal(toasts.items.length, 1, "the completion replaces the loading card in place");
  assert.equal(toasts.items[0].text, "Provider Runtime: Codex");
  assert.equal(toasts.items[0].level, "success");
  assert.equal(toasts.items[0].loading, false);

  const doneView = toastStack(toasts, theme, { width: 900, cx: cxStub() });
  const doneCard = byId(doneView, "chat-toast-1");
  assert.equal(spinnerOf(doneCard), undefined, "the spinner is gone once complete");
  assert.equal(doneCard.nodes[0].iconName, "circle-check");
  assert.equal(doneCard.nodes[0].props.text_color?.[0], theme.ansi2);

  toasts.tick(4499);
  assert.equal(toasts.items.length, 1, "the completion resets the lifetime from the update time");
  toasts.tick(4500);
  assert.equal(toasts.items.length, 0, "the completed success toast expires after 3 seconds");
});

test("hovering an auto-dismissing card pauses its countdown and leaving resumes it", () => {
  let now = 1000;
  const toasts = new Toasts({ now: () => now });
  const item = toasts.push({ text: "Read this carefully", level: "warning" });
  const cx = cxStub();
  const stack = toastStack(toasts, theme, { width: 900, cx });
  const card = byId(stack, `chat-toast-${item.id}`);
  assert.ok(card.hoverHandler, "the card tracks pointer hover");

  now = 3000;
  card.hoverHandler(true, cx);
  assert.equal(toasts.items[0].hovered, true);
  assert.ok(cx.notifies > 0, "hover updates the view");

  now = 9000;
  toasts.tick(now);
  assert.equal(toasts.items.length, 1, "a hovered toast never expires");

  card.hoverHandler(false, cx);
  assert.equal(toasts.items[0].hovered, false);
  assert.equal(toasts.items[0].expiresAt, 13000, "leaving resumes the remaining 4 seconds");
  toasts.tick(12999);
  assert.equal(toasts.items.length, 1);
  toasts.tick(13000);
  assert.equal(toasts.items.length, 0);
});

test("every card has a working close button and no toast element binds Esc", () => {
  const toasts = new Toasts({ now: () => 1000 });
  const item = toasts.push({ text: "Dismiss me", level: "info" });
  const cx = cxStub();
  let changes = 0;
  const stack = toastStack(toasts, theme, { width: 900, onChange: () => { changes += 1; } });
  const close = byId(stack, `chat-toast-close-${item.id}`);
  assert.ok(close, "the close button exists");
  assert.equal(iconOf(close)?.iconName, "x");

  for (const node of walk(stack)) {
    assert.equal(node.keyHandler, null, "toasts never bind key handlers");
    assert.equal("key_context" in node.props, false, "toasts never claim an Esc key context");
    assert.equal("on_key_down" in node.props, false);
  }

  close.clickHandler({}, cx);
  assert.equal(toasts.items.length, 0, "clicking close dismisses the toast");
  assert.ok(cx.notifies > 0);
  assert.equal(changes, 1, "dismissing a toast invokes onChange");
});

test("the error copy button copies the full message and flips to a green check for 1.5 seconds without a new toast", () => {
  let now = 1000;
  const toasts = new Toasts({ now: () => now });
  const errorText = "send: connection closed after the provider accepted the prompt (it may have been sent)";
  const error = toasts.push({ text: errorText, level: "error" });
  const warning = toasts.push({ text: "Another active toast", level: "warning" });
  const cx = cxStub();
  let changes = 0;

  const before = toastStack(toasts, theme, { width: 900, onChange: () => { changes += 1; } });
  const copyButton = byId(before, `chat-toast-copy-${error.id}`);
  assert.equal(iconOf(copyButton).iconName, "copy");

  copyButton.clickHandler({}, cx);
  assert.deepEqual(cx.copied, [errorText], "the full error text lands on the clipboard");
  assert.equal(toasts.items.length, 2, "copying never spawns a recursive toast");
  assert.equal(toasts.newestText(), warning.text, "the stack order is unchanged");
  assert.equal(toasts.items.find((entry) => entry.id === error.id).copiedAt, 1000);
  assert.ok(cx.notifies > 0);
  assert.equal(changes, 1, "marking a copied error invokes onChange");

  const copied = toastStack(toasts, theme, { width: 900, cx });
  const copiedIcon = iconOf(byId(copied, `chat-toast-copy-${error.id}`));
  assert.equal(copiedIcon.iconName, "check");
  assert.equal(copiedIcon.props.text_color?.[0], theme.ansi2, "the confirmation check is green");

  now = 2499;
  toasts.tick(now);
  assert.equal(toasts.items.find((entry) => entry.id === error.id).copiedAt, 1000, "the check stays before 1.5 seconds");
  now = 2500;
  toasts.tick(now);
  assert.equal(toasts.items.find((entry) => entry.id === error.id).copiedAt, null, "the check resets after 1.5 seconds");
  const reset = toastStack(toasts, theme, { width: 900, cx });
  assert.equal(iconOf(byId(reset, `chat-toast-copy-${error.id}`)).iconName, "copy");
});

test("explicit keys and duplicate level plus text replace entries in place and move them to the top", () => {
  const toasts = new Toasts({ now: () => 1000 });
  const thinking = toasts.push({ text: "Thinking: low", level: "info", key: "thinking" });
  const mode = toasts.push({ text: "Mode: plan", level: "info", key: "mode" });
  const updated = toasts.push({ text: "Thinking: high", level: "success", key: "thinking" });
  assert.equal(updated.id, thinking.id, "the explicit key keeps the same toast identity");
  assert.equal(toasts.items.length, 2, "no extra card is added");
  assert.deepEqual(toasts.items.map((item) => item.id), [thinking.id, mode.id], "the updated toast moves to the top");
  assert.equal(toasts.items[0].text, "Thinking: high");
  assert.equal(toasts.items[0].level, "success");
  assert.equal(toasts.items[0].expiresAt, 4000, "the lifetime is reset on update");

  const repeated = new Toasts({ now: () => 1000 });
  const first = repeated.push({ text: "Same message", level: "warning" });
  const second = repeated.push({ text: "Same message", level: "warning" });
  assert.equal(second.id, first.id, "identical level + text refreshes in place");
  assert.equal(repeated.items.length, 1);
  assert.equal(repeated.items[0].expiresAt, 7000);
  const differentLevel = repeated.push({ text: "Same message", level: "info" });
  assert.notEqual(differentLevel.id, first.id, "the same text at another level is a distinct toast");
  assert.equal(repeated.items.length, 2);
  const moved = repeated.push({ text: "Same message", level: "warning" });
  assert.equal(moved.id, first.id);
  assert.deepEqual(repeated.items.map((item) => item.id), [first.id, differentLevel.id], "the duplicate moves to the top");
});

test("dismissKey removes only the matching keyed toast and reports whether it cleared one", () => {
  const toasts = new Toasts({ now: () => 1000 });
  const loading = toasts.push({ text: "Switching Provider Runtime…", level: "info", loading: true, key: "provider-runtime" });
  const error = toasts.push({ text: "Send failed", level: "error" });

  assert.equal(toasts.dismissKey("provider-runtime"), true, "a keyed loading toast can be cleared in place");
  assert.equal(toasts.items.some((item) => item.id === loading.id), false);
  assert.equal(toasts.items.some((item) => item.id === error.id), true, "unkeyed errors stay");
  assert.equal(toasts.dismissKey("provider-runtime"), false, "a missing key reports no change");
  assert.equal(toasts.dismissKey(null), false, "a null key never matches unkeyed toasts");
  assert.equal(toasts.items.length, 1, "unkeyed toasts remain untouched");
});

test("the stack caps at three cards, evicting the oldest auto-dismissing card before older persistent errors", () => {
  const toasts = new Toasts({ now: () => 1000 });
  const first = toasts.push({ text: "first error", level: "error" });
  const second = toasts.push({ text: "second error", level: "error" });
  const warning = toasts.push({ text: "a warning", level: "warning" });
  const success = toasts.push({ text: "a confirmation", level: "success" });
  assert.deepEqual(toasts.items.map((item) => item.id), [success.id, second.id, first.id]);
  assert.equal(toasts.items.some((item) => item.id === warning.id), false, "the oldest auto-dismissing toast is evicted first");
  assert.equal(toasts.newestText(), "a confirmation");

  const persistent = new Toasts({ now: () => 1000 });
  const errors = ["e1", "e2", "e3", "e4"].map((text) => persistent.push({ text, level: "error" }));
  assert.deepEqual(persistent.items.map((item) => item.text), ["e4", "e3", "e2"], "with all persistent cards, the oldest persistent card is evicted");
  assert.equal(persistent.items.some((item) => item.id === errors[0].id), false);
  assert.equal(persistent.newestText(), "e4");
});

test("the toast stack shifts down while the in-Chat find bar is open and renders nothing when empty", () => {
  const empty = new Toasts({ now: () => 1000 });
  assert.equal(toastStack(empty, theme, { width: 900, cx: cxStub() }), null);

  const toasts = new Toasts({ now: () => 1000 });
  toasts.push({ text: "Find is open", level: "info" });
  const closed = toastStack(toasts, theme, { width: 900, findOpen: false, cx: cxStub() });
  const open = toastStack(toasts, theme, { width: 900, findOpen: true, cx: cxStub() });
  assert.equal(closed.props.top[0], 8);
  assert.equal(open.props.top[0], 56, "the stack clears the 40px find bar at top: 8");
  assert.equal(open.props.right[0], 16);
});
