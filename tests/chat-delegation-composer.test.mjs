import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DelegationController, composeOutgoingMessage, normalizeQuoteChip, quoteChipLabel } from "../mods/chat/delegation.js";
import { delegatedRecipientId, primaryRecipientId } from "../mods/chat/send-queue.js";

const composerSource = await readFile(new URL("../mods/chat/composer.js", import.meta.url), "utf8");
const menusSource = await readFile(new URL("../mods/chat/menus.js", import.meta.url), "utf8");
const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
const alpha = (color, opacity) => `${color}@${opacity}`;

class FakeTextareaState {
  static new() { return new FakeTextareaState(); }

  constructor() {
    this.text = "";
    this.inlineTokens = [];
    this.range = { start: 0, end: 0 };
    this.handlers = new Map();
  }

  set_auto_grow() { return this; }
  on(name, handler) { this.handlers.set(name, handler); }
  set_value(value) {
    this.text = typeof value === "string" ? value : value.text;
    this.inlineTokens = typeof value === "string" ? [] : value.tokens.map((token) => structuredClone(token));
  }
  value() { return this.text; }
  tokens() { return this.inlineTokens.map((token) => structuredClone(token)); }
  set_selected_range(range) { this.range = { ...range }; }
  replace_with_token(token) { this.replaceValue(token.text, token); }
  replace(value) { this.replaceValue(value, null); }

  replaceValue(value, insertedToken) {
    const { start, end } = this.range;
    const delta = value.length - (end - start);
    const keep = [];
    for (const entry of this.inlineTokens) {
      if (entry.range.end <= start) keep.push(entry);
      else if (entry.range.start >= end) keep.push({
        ...entry,
        range: { start: entry.range.start + delta, end: entry.range.end + delta },
      });
    }
    if (insertedToken) keep.push({ range: { start, end: start + value.length }, token: insertedToken });
    this.text = `${this.text.slice(0, start)}${value}${this.text.slice(end)}`;
    this.inlineTokens = keep.sort((a, b) => a.range.start - b.range.start);
    this.range = { start: start + value.length, end: start + value.length };
  }
}

class FakeElement {
  constructor() { this.childNodes = []; this.styles = {}; }
  id(value) { this.idValue = value; return this; }
  child(value) { this.childNodes.push(value); return this; }
  children(values) { this.childNodes.push(...values); return this; }
  when(condition, build) { return condition ? build(this) : this; }
  on_click(handler) { this.click = handler; return this; }

  static new() {
    return new Proxy(new FakeElement(), {
      get(target, property, receiver) {
        if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
        if (typeof property === "string") return (...args) => {
          target.styles[property] = args;
          return receiver;
        };
        return undefined;
      },
    });
  }
}

function element() { return FakeElement.new(); }
const FakeTextarea = { new: () => element() };

function moduleBody(source) {
  return source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
}

function loadComposerModule() {
  return new Function(
    "TextareaState", "Textarea", "div", "v_flex", "h_flex", "alpha", "baseName", "fileChip", "icon", "thumbnail", "follow", "keyHint", "PLATFORM", "normalizeQuoteChip", "quoteChipLabel",
    `${moduleBody(composerSource)}\nreturn { Composer, skillToken, delegationToken, rank };`,
  )(FakeTextareaState, FakeTextarea, element, element, element, alpha, (path) => path.split("/").at(-1), element, element, element, () => {}, () => null, { pasteChords: [], submitChord: "enter" }, normalizeQuoteChip, quoteChipLabel);
}

function makeComposer({ skills = [] } = {}) {
  const { Composer } = loadComposerModule();
  return new Composer(null, { skills: () => skills });
}

function visit(element) {
  return element instanceof FakeElement ? [element, ...element.childNodes.flatMap(visit)] : [];
}

function edit(composer, start, end, text) {
  composer.ta.set_selected_range({ start, end });
  composer.ta.replace(text);
  composer.ta.handlers.get("change")?.(null, {});
}

function renderSendButton(composer, theme, working = false) {
  const tree = composer.view(theme, { working, footer: element(), action() {} });
  return visit(tree).find((node) => node.idValue === (working && !composer.hasContent() ? "stop" : "send"));
}

function extractMethod(source, signature, bindings = {}) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `could not find method ${signature}`);
  const signatureEnd = source.indexOf(") {", start);
  const open = signatureEnd < 0 ? -1 : signatureEnd + 2;
  assert.ok(open >= start, `could not find the method body for ${signature}`);
  let depth = 0, quote = null, escaped = false, lineComment = false, blockComment = false;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
    if (lineComment) { if (ch === "\n") lineComment = false; continue; }
    if (blockComment) { if (ch === "*" && next === "/") { blockComment = false; i++; } continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") { lineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { blockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > open, `could not find the end of method ${signature}`);
  const method = source.slice(start, end).trim();
  const name = /(?:async\s+)?([\w$]+)\s*\(/.exec(signature)?.[1];
  assert.ok(name, `could not parse method name from ${signature}`);
  return new Function(...Object.keys(bindings), `return ({ ${method} }).${name};`)(...Object.values(bindings));
}

const getSendDelegation = () => extractMethod(mainSource, '  sendDelegation(cx, mode = "auto", options = {}) {', {
  message: (error) => error?.message ?? String(error), composeOutgoingMessage, delegatedRecipientId,
});
const getSendPrimary = () => extractMethod(mainSource, '  send(cx, mode = "auto", options = {}) {', {
  NotTaken: class NotTaken extends Error {}, message: (error) => error?.message ?? String(error), primaryRecipientId,
});

test("a leading @ menu ranks matching new-task providers before workspace files", () => {
  assert.match(menusSource, /export function mentionItems\(/, "menus should expose the combined, ranked mention list");
  const { mentionItems } = new Function(
    "div", "v_flex", "h_flex", "InputState", "Input", "icon", "plural", "uiScale", "rank", "PLATFORM",
    `${moduleBody(menusSource)}\nreturn { mentionItems };`,
  )({}, {}, {}, {}, {}, () => ({}), (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`, () => 1, loadComposerModule().rank, {});

  assert.deepEqual(mentionItems(["codex", "claude", "pi"], ["src/codex.md", "src/main.ts"], "co", "codex"), [
    { kind: "provider", provider: "codex", label: "Codex", current: true },
    "src/codex.md",
    "src/main.ts",
  ]);
  assert.deepEqual(mentionItems(["codex", "claude"], [], "new"), [], "the fixed New task label should not make every provider match");
});

test("only a composer-leading @ opens the combined target menu; later @ remains a file reference", () => {
  const composer = makeComposer();
  composer.set("@co");
  assert.deepEqual(composer.wanted(), { kind: "mentions", query: "co", start: 0 });

  composer.set("summarize @co");
  assert.deepEqual(composer.wanted(), { kind: "files", query: "co", start: 10 });
});

test("@ menus follow the cursor instead of matching text after it", () => {
  const composer = makeComposer();
  composer.set("@c later text");
  edit(composer, 2, 2, "o");

  assert.deepEqual(composer.wanted(), { kind: "mentions", query: "co", start: 0 });
});

test("provider insertion replaces only the @query before the cursor and keeps later pills and images", () => {
  const composer = makeComposer({ skills: [{ command: "skill:review", name: "Review" }] });
  composer.set("@c /skill:review @src/main.ts");
  const chip = composer.addChip("/tmp/screenshot.png");
  edit(composer, 2, 2, "o");
  const wanted = composer.wanted();
  composer.menu = { ...wanted, items: [] };

  composer.insertDelegation("codex", "Codex");

  assert.equal(composer.value, "@codex /skill:review @src/main.ts");
  assert.deepEqual(composer.tokens().map((entry) => entry.token.id), ["delegation:codex", "skill:skill:review"]);
  assert.deepEqual(composer.chips, [chip]);
});

test("file insertion replaces only the @query before the cursor and keeps later pills and images", () => {
  const composer = makeComposer({ skills: [{ command: "skill:review", name: "Review" }] });
  composer.set("see @m /skill:review @tail");
  const chip = composer.addChip("/tmp/screenshot.png");
  edit(composer, 6, 6, "a");
  const wanted = composer.wanted();
  composer.menu = { ...wanted, items: [] };

  assert.equal(composer.wanted().kind, "files");
  assert.equal(composer.insertFile("src/main.js"), true);
  assert.equal(composer.value, "see @src/main.js /skill:review @tail");
  assert.deepEqual(composer.tokens().map((entry) => entry.token.id), ["skill:skill:review"]);
  assert.deepEqual(composer.chips, [chip]);
});

test("editing past the target boundary removes the route, and file completion still works without a menu", () => {
  const composer = makeComposer();
  composer.set("@codex task", { provider: "codex", label: "Codex" });
  composer.set("@codexfile is a reference", { provider: "codex", label: "Codex" });
  assert.equal(composer.delegationTarget(), null, "a provider prefix must not swallow a longer @file name");

  composer.set("@src");
  assert.equal(composer.insertFile("src/main.ts"), true);
  assert.equal(composer.value, "@src/main.ts ");
});

test("selecting a provider creates a removable inline target pill while payload keeps only prompt and file refs", () => {
  const composer = makeComposer({ skills: [{ command: "skill:review", name: "Review" }] });
  composer.set("@co");
  composer.menu = { kind: "mentions", query: "co", start: 0 };
  composer.insertDelegation("codex", "Codex");
  composer.set("@codex /skill:review @src/main.ts", { provider: "codex", label: "Codex" });

  assert.deepEqual(composer.delegationTarget(), { kind: "provider", provider: "codex", label: "Codex" });
  assert.deepEqual(composer.tokens().map((token) => token.token.id), ["delegation:codex", "skill:skill:review"]);
  assert.equal(composer.message(), "/skill:review @src/main.ts");
  const token = composer.tokens().find((item) => item.token.id === "delegation:codex");
  const pill = composer.pillEl({ token: token.token, line_height: 20, selected: false }, { accent: "accent", hover: "hover" });
  const remove = visit(pill).find((el) => el.idValue === "delegation-pill-remove");
  assert.ok(remove?.click, "the inline target pill should render its delete affordance");
  remove.click({ stop_propagation() {} }, { stop_propagation() {}, notify() {} });
  assert.equal(composer.delegationTarget(), null, "the target can be removed without deleting the prompt");
});

test("picking a member after plain text or a raw @query never eats the prompt's first character", () => {
  const plain = makeComposer();
  plain.set("review auth.js");
  plain.menu = { kind: "mentions", query: "", start: 0 };
  plain.insertDelegation("codex", "Codex");
  assert.equal(plain.value, "@codex review auth.js", "plain text keeps its first character");

  const raw = makeComposer();
  raw.set("@cod review auth.js");
  raw.menu = { kind: "mentions", query: "cod", start: 0 };
  raw.insertDelegation("codex", "Codex");
  assert.equal(raw.value, "@codex review auth.js", "the raw @query prefix is replaced whole");
});

test("removing a target also removes its one following space", () => {
  const composer = makeComposer();
  composer.set("@codex  task", { provider: "codex", label: "Codex" });

  assert.equal(composer.removeDelegation(), true);
  assert.equal(composer.value, " task", "only one space after the target is removed");
});

test("typing before a provider token demotes it to ordinary visible text", () => {
  const composer = makeComposer();
  composer.set("@codex task", { provider: "codex", label: "Codex" });

  edit(composer, 0, 0, "keep ");

  assert.equal(composer.value, "keep @codex task");
  assert.equal(composer.delegationTarget(), null);
  assert.equal(composer.tokens().length, 0);
});

test("demoting a target keeps its visible text for a child chat", () => {
  const composer = makeComposer();
  composer.set("@codex task", { provider: "codex", label: "Codex" });

  assert.equal(composer.demoteDelegation(), true);
  assert.equal(composer.value, "@codex task");
  assert.equal(composer.delegationTarget(), null);
  assert.equal(composer.tokens().length, 0);
});

test("restoring a draft keeps a still-pending image attach pending", () => {
  const composer = makeComposer();
  const chip = composer.addChip("/tmp/pending.png", { pending: true });

  composer.restoreDraft(composer.draft());

  assert.equal(composer.chips[0], chip);
  assert.equal(composer.chips[0].pending, true);
});

test("delegation menu rows show one New task prefix around the provider display name", () => {
  const { mentionItems, menuView } = new Function(
    "div", "v_flex", "h_flex", "InputState", "Input", "icon", "plural", "uiScale", "rank", "PLATFORM",
    `${moduleBody(menusSource)}\nreturn { mentionItems, menuView };`,
  )(element, element, element, {}, {}, () => element(), (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`, () => 1, loadComposerModule().rank, {});
  const items = mentionItems(["codex"], [], "co", null, () => "Codex");
  const tree = menuView({ kind: "mentions", items, sel: 0 }, { border: "border", popover: "popover", hover: "hover", selected: "selected", accent: "accent", foreground: "foreground", dim: "dim" }, { onPick() {} });
  const text = visit(tree).flatMap((node) => node.childNodes.filter((child) => typeof child === "string"));

  assert.equal(items[0].label, "Codex");
  assert.equal(text.filter((value) => value === "New task · Codex").length, 1);
});

test("composer view keeps Primary Stop for a target pill and uses its dismiss callback for recoveries", () => {
  const composer = makeComposer();
  composer.set("@codex", { provider: "codex", label: "Codex" });
  const recovery = composer.addRecovery({ label: "Codex", text: "@codex task", images: [] });
  const dismissed = [];
  const tree = composer.view({ accent: "accent", input: "input", surface: "surface", border: "border", foreground: "foreground", background: "background", solid: "solid", solid_foreground: "solid-foreground", raised: "raised", dim: "dim", blocked: "blocked", hover: "hover" }, {
    working: true,
    footer: element(),
    action() {},
    dismissRecovery(id, cx) { dismissed.push([id, cx]); },
  });
  const nodes = visit(tree);
  const labels = nodes.flatMap((node) => node.childNodes.filter((child) => typeof child === "string"));
  const close = nodes.find((node) => node.idValue === `delegation-recovery-dismiss-${recovery.id}`);
  const cx = { stop_propagation() {}, notify() {} };

  assert.ok(nodes.some((node) => node.idValue === "stop"), "a target-only draft keeps the Primary Stop action");
  assert.ok(labels.includes("Failed new task · Codex"));
  assert.ok(close?.click, "each recovery has a dismiss affordance");
  close.click({ stop_propagation() {} }, cx);
  assert.deepEqual(dismissed, [[recovery.id, cx]]);
});

test("idle send button has a visible edge when the light raised and surface colors match", () => {
  const composer = makeComposer();
  const light = {
    accent: "#0a66c2", input: "#d1d1d1", surface: "#ffffff", border: "#d1d1d1",
    foreground: "#242424", background: "#ffffff", solid: "#0a66c2", solid_foreground: "#ffffff",
    raised: "#ffffff", dim: "#666666", blocked: "#b42318", hover: "#eeeeee",
  };
  const send = renderSendButton(composer, light);

  assert.ok(send, "the idle send action renders");
  assert.equal(send.styles.bg?.[0], alpha(light.foreground, 0.08), "the same-color raised fill gets a subtle foreground tint");
  assert.deepEqual(send.styles.border_1, [], "the same-color idle button gets a one pixel hairline");
  assert.equal(send.styles.border_color?.[0], alpha(light.foreground, 0.16), "the hairline uses a low alpha foreground");
  assert.deepEqual([send.styles.w?.[0], send.styles.h?.[0]], [30, 30], "the send button keeps its existing size");

  const dark = { ...light, surface: "#1e1e1e", background: "#181818", raised: "#292929", foreground: "#e6e6e6" };
  const darkSend = renderSendButton(makeComposer(), dark);
  assert.equal(darkSend.styles.bg?.[0], dark.raised, "contrasting raised and surface colors keep the theme fill");
  assert.equal(darkSend.styles.border_1, undefined, "contrasting themes do not get the extra hairline");

  const typedComposer = makeComposer();
  typedComposer.set("draft");
  const typedSend = renderSendButton(typedComposer, light);
  assert.equal(typedSend.styles.bg?.[0], light.solid, "the typed send action keeps its solid fill");
  assert.equal(typedSend.styles.border_1, undefined, "the typed send action keeps its existing border treatment");

  const stop = renderSendButton(makeComposer(), light, true);
  assert.equal(stop?.idValue, "stop", "working with an empty composer keeps the Stop action");
  assert.equal(stop.styles.bg?.[0], light.foreground, "Stop keeps its existing foreground fill");
  assert.equal(stop.styles.border_1, undefined, "Stop does not get the idle send hairline");
});


test("a rejected Delegated Session resolution keeps its target, skill pill, and images in a separate draft", async () => {
  assert.match(mainSource, /sendDelegation\(cx, mode/, "delegation sends should have their own async path and carry the queue mode");
  const sendDelegation = getSendDelegation();
  const admitted = [];
  const detached = [];
  const composer = makeComposer({ skills: [{ command: "skill:review", name: "Review" }] });
  composer.set("@claude /skill:review inspect @src/main.ts", { provider: "claude", label: "Claude" });
  const image = composer.addChip("/app/data/attached/screenshot.png", { size: { w: 640, h: 480 } });
  const draft = composer.draft();
  let rejectDispatch;
  let rejectResolve;
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  const main = {
    composer,
    timeline: { toBottom() {} },
    delegation: { resolveRecipient() { return new Promise((_resolve, reject) => { rejectResolve = reject; }); } },
    admitSend(payload) { admitted.push(payload); },
    req(op, args) { detached.push([op, args]); return Promise.resolve({}); },
    flash(text) { this.lastFlash = text; },
    debug: { mark() {} },
  };
  sendDelegation.call(main, cx);
  await Promise.resolve();
  composer.set("@pi compare these", { provider: "pi", label: "Pi" });
  rejectResolve(new Error("child start failed"));
  await cx.task;

  assert.deepEqual(admitted, [], "a route rejected before admission never enters a recipient queue");
  assert.equal(composer.recoveries.length, 1, "a failed target must remain explicit when another draft exists");
  assert.equal(composer.recoveries[0].provider, "claude");
  assert.equal(composer.recoveries[0].label, "Claude");
  assert.equal(composer.recoveries[0].text, "@claude /skill:review inspect @src/main.ts");
  assert.deepEqual(composer.recoveries[0].images, [image], "the failed image remains owned by the recovery draft");
  assert.deepEqual(composer.tokens().map((token) => token.token.id), ["delegation:pi"]);
  assert.deepEqual(detached, [], "failed dispatch must keep the primary image copies for recovery");
  assert.match(main.lastFlash, /child start failed/);
  assert.equal(composer.pendingDrafts.size, 0, "failed dispatch releases its in-flight ownership lock");
});

test("a rejected Delegated Session resolution restores target, skill pill, and image while an attach finishes", async () => {
  const sendDelegation = getSendDelegation();
  const attachImage = extractMethod(mainSource, "  attachImage(chip, cx) {");
  const composer = makeComposer({ skills: [{ command: "skill:review", name: "Review" }] });
  composer.set("@codex /skill:review inspect @src/main.ts", { provider: "codex", label: "Codex" });
  const image = composer.addChip("/app/data/attached/primary.png", { size: { w: 320, h: 240 } });
  const pendingImage = composer.addChip("/tmp/pending-primary.png", { pending: true });
  const detach = [];
  let resolveAttach;
  const main = {
    composer,
    timeline: { toBottom() {} },
    delegation: { async resolveRecipient() { throw new Error("session route unavailable"); } },
    admitSend() { assert.fail("a rejected route must not enter the queue"); },
    req(op, args) {
      if (op === "attach_image") return new Promise((resolve) => { resolveAttach = resolve; });
      if (op === "detach_image") detach.push(args.path);
      return Promise.resolve({});
    },
    flash(text) { this.lastFlash = text; },
    debug: { mark() {} },
  };
  const attachCx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  attachImage.call(main, pendingImage, attachCx);
  await Promise.resolve();
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };

  sendDelegation.call(main, cx);
  await cx.task;

  assert.match(main.lastFlash, /session route unavailable/);
  assert.equal(composer.value, "@codex /skill:review inspect @src/main.ts");
  assert.deepEqual(composer.tokens().map((token) => token.token.id), ["delegation:codex", "skill:skill:review"]);
  assert.deepEqual(composer.chips, [image, pendingImage]);
  assert.equal(pendingImage.pending, true, "restoring a draft does not claim that an in-flight attach is ready");
  assert.deepEqual(detach, [], "a rejected child send must not detach its image cache");
  assert.equal(composer.hasDraft(), true);
  assert.equal(composer.pendingDrafts.size, 0);

  resolveAttach({ path: "/app/data/attached/late-after-failure.png", size: { w: 160, h: 120 } });
  await attachCx.task;
  assert.equal(composer.chips[1].path, "/app/data/attached/late-after-failure.png");
  assert.equal(composer.chips[1].pending, false);
  assert.deepEqual(detach, [], "the restored draft still owns the late attached copy");
});

test("a queued delegation retains attached primary copies while a pending attach resolves separately", async () => {
  const sendDelegation = getSendDelegation();
  const attachImage = extractMethod(mainSource, "  attachImage(chip, cx) {");
  const calls = [];
  const admitted = [];
  const attached = { path: "/app/data/attached/ready.png", size: { w: 640, h: 480 }, pending: false };
  const pending = { path: "/tmp/pending.png", size: null, pending: true };
  const draft = { provider: "codex", label: "New task · Codex", text: "@codex inspect", message: "inspect", images: [attached, pending] };
  const composer = {
    current: draft,
    draft() { return this.current; },
    clear() { this.current = null; },
    holdDraft() { return "pending"; },
    releaseDraft(id) { calls.push(["releaseDraft", id]); },
    hasDraft() { return false; },
    ownsChip() { return false; },
    chips: [],
  };
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  let resolveAttach;
  const main = {
    composer,
    timeline: { toBottom() {} },
    delegation: { resolveRecipient: async (draft) => ({ recipientId: "delegated:s-codex", target: draft }) },
    admitSend(payload) { admitted.push(payload); },
    req(op, args) {
      calls.push([op, args]);
      if (op === "attach_image") return new Promise((resolve) => { resolveAttach = resolve; });
      return Promise.resolve({});
    },
    flash() {},
    debug: { mark() {} },
  };

  sendDelegation.call(main, cx);
  await cx.task;
  assert.equal(admitted.length, 1);
  assert.deepEqual(admitted[0].images, [attached, pending], "the FIFO keeps full attachment references with the queued item");
  assert.equal(admitted[0].target.provider, "codex");
  assert.equal(admitted[0].mode, "auto");

  const attachCx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  attachImage.call(main, pending, attachCx);
  await Promise.resolve();
  resolveAttach({ path: "/app/data/attached/late.png", size: { w: 320, h: 240 } });
  await attachCx.task;
  assert.deepEqual(calls.filter(([op]) => op === "detach_image"), [
    ["detach_image", { path: "/app/data/attached/late.png" }],
  ], "the still-unowned late attach copy is released exactly once");
});

test("successful delegation retains a primary image still owned by a separate recovery draft", async () => {
  const sendDelegation = getSendDelegation();
  const composer = makeComposer();
  composer.set("@codex inspect", { provider: "codex", label: "Codex" });
  const image = composer.addChip("/app/data/attached/shared.png");
  const draft = composer.draft();
  const saved = composer.addRecovery({ ...draft, images: [image] }, "saved");
  const detached = [];
  const main = {
    composer,
    timeline: { toBottom() {} },
    delegation: { resolveRecipient: async (target) => ({ recipientId: "delegated:s-codex", target }) },
    admitSend() { return true; },
    req(op, args) { if (op === "detach_image") detached.push(args.path); return Promise.resolve({}); },
    debug: { mark() {} },
  };
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };

  sendDelegation.call(main, cx);
  await cx.task;

  assert.deepEqual(composer.recoveries, [saved]);
  assert.equal(composer.ownsChip(image), true);
  assert.deepEqual(detached, [], "a second draft owner keeps the primary cached image");
});

test("canceling before recipient resolution silently restores ready and pending images", async () => {
  const sendDelegation = getSendDelegation();
  const attachImage = extractMethod(mainSource, "  attachImage(chip, cx) {");
  const composer = makeComposer();
  composer.set("@codex inspect", { provider: "codex", label: "Codex" });
  const ready = composer.addChip("/app/data/attached/ready.png", { size: { w: 640, h: 480 } });
  const pending = composer.addChip("/tmp/pending.png", { pending: true });
  const detached = [];
  const flashes = [];
  let resolveAttach;
  let rejectResolve;
  const main = {
    composer,
    timeline: { toBottom() {} },
    delegation: { resolveRecipient() { return new Promise((_resolve, reject) => { rejectResolve = reject; }); } },
    admitSend() { assert.fail("a rejected route must not be admitted"); },
    req(op, args) {
      if (op === "attach_image") return new Promise((resolve) => { resolveAttach = resolve; });
      if (op === "detach_image") detached.push(args.path);
      return Promise.resolve({});
    },
    flash(text) { flashes.push(text); },
    debug: { mark() {} },
  };
  const attachCx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  attachImage.call(main, pending, attachCx);
  await Promise.resolve();
  const sendCx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  sendDelegation.call(main, sendCx);
  await Promise.resolve();

  const stopped = new Error("Delegation stopped before sending");
  stopped.name = "AbortError";
  rejectResolve(stopped);
  await sendCx.task;

  assert.equal(composer.hasDraft(), true, "a canceled unresolved route restores its draft for another attempt");
  assert.deepEqual(composer.recoveries, [], "a stop is not a failed task recovery");
  assert.deepEqual(flashes, [], "a stop should not show a failure message");
  assert.deepEqual(composer.chips, [ready, pending]);
  assert.deepEqual(detached, [], "ready images stay attached to the restored draft");
  assert.equal(composer.pendingDrafts.size, 0, "the stopped send releases its temporary draft lock");
  assert.equal(composer.ownsChip(pending), true, "the late attach remains owned by the restored draft");

  resolveAttach({ path: "/app/data/attached/late.png", size: { w: 320, h: 240 } });
  await attachCx.task;
  assert.deepEqual(detached, [], "the late primary cache stays with the restored draft");
});

test("dismissing recovery releases only unshared ready images and preserves current and other drafts", async () => {
  const dismissRecovery = extractMethod(mainSource, "  dismissDelegationRecovery(id, cx) {");
  const attachImage = extractMethod(mainSource, "  attachImage(chip, cx) {");
  const composer = makeComposer();
  composer.set("keep this draft");
  const current = composer.addChip("/app/data/attached/current.png");
  const unique = { path: "/app/data/attached/unique.png", size: { w: 640, h: 480 }, pending: false };
  const shared = { path: "/app/data/attached/shared.png", size: { w: 640, h: 480 }, pending: false };
  const pending = { path: "/tmp/pending-dismissed.png", size: null, label: "pending-dismissed.png", pending: true };
  const target = composer.addRecovery({ provider: "codex", label: "Codex", text: "@codex inspect", message: "inspect", images: [unique, shared, pending] });
  const other = composer.addRecovery({ provider: "pi", label: "Pi", text: "@pi compare", message: "compare", images: [shared] }, "saved");
  const detached = [];
  let resolveAttach;
  const main = {
    composer,
    guardRewindPending: () => true,
    req(op, args) {
      if (op === "attach_image") return new Promise((resolve) => { resolveAttach = resolve; });
      if (op === "detach_image") detached.push(args.path);
      return Promise.resolve({});
    },
    debug: { mark() {} },
  };
  const attachCx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  attachImage.call(main, pending, attachCx);
  await Promise.resolve();
  const cx = { notify() {} };

  dismissRecovery.call(main, target.id, cx);

  assert.deepEqual(composer.recoveries, [other], "only the selected recovery is removed");
  assert.equal(composer.value, "keep this draft");
  assert.deepEqual(composer.chips, [current], "the current composer draft remains untouched");
  assert.deepEqual(detached, [unique.path], "only ready images owned solely by the dismissed recovery are released");
  assert.equal(composer.ownsChip(shared), true, "another saved draft keeps ownership of a shared image");
  assert.equal(composer.ownsChip(pending), false, "the dismissed recovery releases its pending source ownership");

  resolveAttach({ path: "/app/data/attached/late-dismissed.png", size: { w: 320, h: 240 } });
  await attachCx.task;
  assert.deepEqual(detached, [unique.path, "/app/data/attached/late-dismissed.png"],
    "a pending image that finishes after dismissal is released by its callback");
});

test("child chats keep file mentions and normal sends without delegation providers", async () => {
  assert.match(mainSource, /if\s*\(!this\.sub\)\s*\{[\s\S]*?this\.delegation\s*=\s*new DelegationController\(/,
    "only a primary agent chat should own a delegation controller");
  const delegationProviders = extractMethod(mainSource, "  delegationProviders() {", { message: (error) => error?.message ?? String(error) });
  const updateMenu = extractMethod(mainSource, "  updateMenu(cx, forced = null) {", {
    mentionItems(providers, files) { seen.providers = providers; return files; },
  });
  const seen = {};
  const composer = {
    menu: null,
    wanted: () => ({ kind: "mentions", query: "src", start: 0 }),
  };
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  const child = {
    composer,
    groupMode: false,
    delegation: null,
    guardRewindPending: () => true,
    delegationProviders,
    req: async () => ({ files: ["src/main.js"] }),
    providerId: () => "claude",
    debug: { mark() {} },
  };
  updateMenu.call(child, cx);
  await cx.task;
  assert.deepEqual(composer.menu.items, ["src/main.js"]);
  assert.deepEqual(seen.providers, [],
    "peek/sub chats should retain workspace file completion without provider choices");

  const send = getSendPrimary();
  const admitted = [];
  const childComposer = makeComposer();
  childComposer.set("@codex inspect this", { provider: "codex", label: "Codex" });
  child.composer = childComposer;
  const sendCx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  Object.assign(child, {
    editingQueued: null,
    updater: { canRestart: () => false },
    commandList: () => [],
    timeline: { toBottom() {} },
    chat: "child-chat",
    primaryQueueRecipientId: primaryRecipientId("child-chat"),
    admitSend(payload) { admitted.push(payload); return true; },
    delegation: null,
    sendDelegation() { assert.fail("a child chat must not dispatch a provider pill"); },
  });
  send.call(child, sendCx);
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].recipientId, primaryRecipientId("child-chat"));
  assert.equal(admitted[0].text, "@codex inspect this");
  assert.equal(admitted[0].mode, "auto");
  assert.equal(admitted[0].route, "primary", "a no-controller pill is ordinary text in the child recipient queue");
});

test("sending a provider-target draft uses delegation dispatch before the primary send path", () => {
  const send = getSendPrimary();
  const calls = [];
  const main = {
    composer: { value: "", delegationTarget: () => ({ provider: "codex", label: "New task · Codex" }) },
    delegation: {},
    guardRewindPending: () => true,
    sendDelegation(cx) { calls.push(["delegation", cx]); return "delegated"; },
  };
  const cx = {};
  assert.equal(send.call(main, cx), "delegated");
  assert.deepEqual(calls, [["delegation", cx]]);
});

test("a pending dropped image remains owned while its draft is in flight or saved for recovery", () => {
  const composer = makeComposer();
  const chip = composer.addChip("/tmp/drop.png", { pending: true });
  const draft = composer.draft();
  const pending = composer.holdDraft(draft);
  composer.clear();
  assert.equal(composer.ownsChip(chip), true);

  composer.addRecovery(draft, "failed");
  composer.releaseDraft(pending);
  assert.equal(composer.ownsChip(chip), true);
  composer.restoreDraft(draft);
  assert.equal(composer.chips[0], chip, "restoring should keep the attach_image chip identity");
  assert.equal(composer.chips[0].path, "/tmp/drop.png");
});

test("the main composer installs provider choices without changing its normal send and footer shortcuts", () => {
  assert.match(mainSource, /this\.delegation\s*=\s*new DelegationController/);
  assert.match(mainSource, /this\.send\(cx\);/);
  assert.match(mainSource, /keyName\("followUp", null\)/);
  assert.match(mainSource, /this\.delegation\?\.runs/);
});

test("the @ menu filters existing Delegated Sessions alongside new providers", () => {
  const { mentionItems } = new Function(
    "div", "v_flex", "h_flex", "InputState", "Input", "icon", "plural", "uiScale", "rank", "PLATFORM",
    `${moduleBody(menusSource)}\nreturn { mentionItems };`,
  )({}, {}, {}, {}, {}, () => ({}), (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`, () => 1, loadComposerModule().rank, {});
  const targets = [
    { kind: "session", id: "s-1", provider: "codex", label: "codex #1" },
    { kind: "session", id: "s-2", provider: "codex", label: "codex #2" },
    { kind: "provider", provider: "codex" },
    { kind: "provider", provider: "claude" },
  ];
  const ids = (items) => items.map((item) => (typeof item === "string" ? item : `${item.kind}:${item.id ?? item.provider}`));

  assert.deepEqual(ids(mentionItems(targets, ["src/main.ts"], "codex #1", null, (p) => p)), ["session:s-1", "src/main.ts"],
    "typing a number narrows the existing sessions; file results stay available below them");
  assert.deepEqual(ids(mentionItems(targets, [], "co", null, (p) => p)), ["session:s-1", "session:s-2", "provider:codex"],
    "existing sessions and the matching new provider share one ranked list");
});

test("picking an existing Delegated Session queues for its session id and preserves follow-up mode", async () => {
  const composer = makeComposer();
  composer.set("@co");
  composer.menu = { kind: "mentions", query: "co", start: 0 };
  composer.insertDelegation({ kind: "session", id: "s-1", provider: "codex", label: "codex #1" });

  assert.equal(composer.value, "@codex #1 ");
  assert.deepEqual(composer.delegationTarget(), { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" });
  composer.set("@codex #1 inspect this", { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" });
  assert.equal(composer.message(), "inspect this", "the session pill is never part of the prompt");
  const token = composer.tokens().find((item) => item.token.id === "delegation:session:s-1");
  const pill = composer.pillEl({ token: token.token, line_height: 20, selected: false }, { accent: "accent", hover: "hover" });
  const text = visit(pill).flatMap((node) => node.childNodes.filter((child) => typeof child === "string"));
  assert.ok(text.includes("codex #1"), "the pill shows the same Delegated Session label");
  assert.equal(text.some((value) => String(value).startsWith("New task")), false);

  const sendDelegation = getSendDelegation();
  const admitted = [];
  const cx = { spawn(fn) { this.task = fn(this); }, notify() {} };
  const main = {
    composer,
    timeline: { toBottom() {} },
    delegation: { async resolveRecipient(draft) { return {
      recipientId: delegatedRecipientId(draft.sessionId),
      target: { kind: "session", sessionId: draft.sessionId, provider: draft.provider, label: draft.label },
    }; } },
    admitSend(payload) { admitted.push(payload); return true; },
    flash() {},
    debug: { mark() {} },
  };
  sendDelegation.call(main, cx, "followUp");
  await cx.task;

  assert.equal(admitted.length, 1);
  assert.deepEqual(admitted[0], {
    recipientId: delegatedRecipientId("s-1"), route: "delegated",
    target: { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" },
    text: "inspect this", rawText: "inspect this", images: [], quotes: [], mode: "followUp",
    sendNow: false, editing: null, cx,
    composerCleared: true,
  }, "Alt+Enter preserves the Delegated Session identity and queues a follow-up for it");
});

test("a failed recovery keeps its target route, shows Failed text, and restores the session", () => {
  const t = { accent: "accent", input: "input", surface: "surface", border: "border", foreground: "foreground", background: "background", solid: "solid", solid_foreground: "solid-foreground", raised: "raised", dim: "dim", blocked: "blocked", hover: "hover" };
  const composer = makeComposer();
  const provider = composer.addRecovery({ kind: "provider", provider: "codex", label: "Codex", text: "@codex task", message: "task", images: [] }, "failed");
  const session = composer.addRecovery({ kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1", text: "@codex #1 task", message: "task", images: [] }, "failed");
  composer.addRecovery({ kind: "provider", provider: "pi", label: "Pi", text: "@pi task", message: "task", images: [] }, "saved");

  assert.equal(provider.status, "failed");
  assert.equal(provider.kind, "provider", "the routing target survives alongside the recovery status");
  assert.equal(session.kind, "session");

  const tree = composer.view(t, { working: false, footer: element(), action() {}, restoreRecovery() {}, dismissRecovery() {} });
  const labels = visit(tree).flatMap((node) => node.childNodes.filter((child) => typeof child === "string"));
  assert.ok(labels.includes("Failed new task · Codex"), "a failed provider recovery is not labelled Saved draft");
  assert.ok(labels.includes("Failed · codex #1"), "an existing Delegated Session recovery names the session");
  assert.ok(labels.includes("Saved draft · Pi"));

  composer.restoreDraft(session);
  assert.deepEqual(composer.delegationTarget(), { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" },
    "restoring a session recovery restores its route, not just its text");
});

test("typing @codex #1 at the start keeps the target menu open while a later @ stays files", () => {
  const composer = makeComposer();
  composer.set("@codex #1");
  assert.deepEqual(composer.wanted(), { kind: "mentions", query: "codex #1", start: 0 },
    "the number filter is reachable by typing, with a space before #n");
  composer.menu = { kind: "mentions", query: "codex #1", start: 0 };
  composer.insertDelegation({ kind: "session", id: "s-1", provider: "codex", label: "codex #1" });
  assert.equal(composer.value, "@codex #1 ");
  assert.deepEqual(composer.delegationTarget(), { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" });

  composer.set("@codex ");
  assert.deepEqual(composer.wanted(), { kind: "mentions", query: "codex", start: 0 },
    "a trailing space no longer closes the leading target menu");

  composer.set("summarize @codex");
  assert.deepEqual(composer.wanted(), { kind: "files", query: "codex", start: 10 },
    "a mid-message @ stays pure file autocomplete");
});
