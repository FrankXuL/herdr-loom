import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  ENVELOPE,
  buildActivationEnvelope,
  buildRevocationEnvelope,
  delegationEnv,
  stripClientEnvelopes,
} from "../mods/chat/autonomous-delegation.js";
import { QUOTE_HEADER, composeOutgoingMessage, parseQuotedMessage } from "../mods/chat/delegation.js";
import { SendQueueCoordinator, primaryRecipientId } from "../mods/chat/send-queue.js";
import * as turnEvents from "../mods/chat/turn-events.js";
import { createAutonomousFixture, enable, ROOT } from "./autonomous-test-fixture.mjs";

const DEFAULT_PROVIDER = "pi";
const source = (file) => readFile(new URL(`mods/chat/${file}`, `file://${ROOT}/`), "utf8");
const chromeSource = await source("chrome.js");
const mainSource = await source("main.js");

function block(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.ok(start >= 0, `expected source marker: ${startMarker}`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `expected source marker after ${startMarker}: ${endMarker}`);
  return text.slice(start, end);
}

function boundMethod(text, signature, bindings) {
  const start = text.indexOf(signature);
  assert.ok(start >= 0, `expected method: ${signature}`);
  const bodyStart = text.indexOf(") {", start) + 2;
  assert.ok(bodyStart > start, `expected method body: ${signature}`);
  let depth = 0;
  let quote = null;
  let escaped = false;
  let end = -1;
  for (let i = bodyStart; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > 0, `could not find the end of ${signature}`);
  const name = /(?:async\s+)?([\w$]+)\s*\(/.exec(signature)?.[1];
  return new Function(...Object.keys(bindings), `return ({ ${text.slice(start, end)} }).${name};`)(...Object.values(bindings));
}

class FakeElement {
  constructor(kind = "element") { this.kind = kind; this.nodes = []; }
  id(value) { this.idValue = value; return this; }
  h(value) { this.height = value; return this; }
  p(value) { this.padding = value; return this; }
  min_h(value) { this.minHeight = value; return this; }
  px(value) { this.paddingX = value; return this; }
  py(value) { this.paddingY = value; return this; }
  gap(value) { this.gapValue = value; return this; }
  items_center() { return this; }
  flex_wrap() { this.wraps = true; return this; }
  border_1() { this.bordered = true; return this; }
  border_t_1() { this.borderTop = true; return this; }
  border_color(value) { this.borderColor = value; return this; }
  font_medium() { this.fontMedium = true; return this; }
  rounded(value) { this.radius = value; return this; }
  size(value) { this.iconSize = value; return this; }
  text_size(value) { this.textSize = value; return this; }
  text_color(value) { this.color = value; return this; }
  flex_none() { return this; }
  flex_1() { return this; }
  min_w(value) { this.minWidth = value; return this; }
  max_w(value) { this.maxWidth = value; return this; }
  truncate() { return this; }
  overflow_hidden() { return this; }
  cursor_pointer() { return this; }
  hover(handler) { this.hoverHandler = handler; return this; }
  on_click(handler) { this.clickHandler = handler; return this; }
  tooltip(value) { this.tooltipText = value; return this; }
  bg(value) { this.background = value; return this; }
  shadow_md() { return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

function footerFixture() {
  const statusWidth = block(chromeSource, "const STATUS_MAX = 28;", "function ring(");
  const ring = block(chromeSource, "function ring(", "function chipEl(");
  const chipHelpers = block(chromeSource, "function chipEl(", "function surface(");
  const surfaceHelper = block(chromeSource, "function surface(", "function formatCount(");
  const chatActions = block(chromeSource, "function chatActionsPopover(", "// The composer footer's controls");
  const footer = block(chromeSource, "export function footerTier(", "function statusesPopover(")
    .replaceAll("export function", "function");
  const makeElement = (kind) => () => new FakeElement(kind);
  const icon = (name, size) => Object.assign(new FakeElement("icon"), { iconName: name, iconSize: size });
  const providerIcon = (providerId, size) => Object.assign(new FakeElement("provider"), { providerId, size });
  return new Function(
    "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money",
    "providerIcon", "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps", "statusesPopover",
    `${statusWidth}\n${ring}\n${chipHelpers}\n${surfaceHelper}\n${chatActions}\n${footer}\nreturn { footerControls, footerTier };`,
  )(
    makeElement("div"), makeElement("svg"), makeElement("v_flex"), makeElement("h_flex"), {
      new: () => Object.assign(new FakeElement("popover"), {
        anchor() { return this; }, open() { return this; }, on_open_change() { return this; },
        trigger(value) { this.nodes.push(value); return this; }, content(value) { this.nodes.push(value); return this; },
      }),
    }, "chat",
    () => "alpha", () => "", icon, () => "", providerIcon, () => "", () => "", () => ({}),
    (text) => text, () => ({}), () => [], () => new FakeElement("statuses"),
  );
}

function textIn(node) {
  if (typeof node === "string") return node;
  return node?.nodes?.map(textIn).join("") ?? "";
}

function allElements(node, out = []) {
  if (!node || typeof node !== "object") return out;
  out.push(node);
  for (const child of node.nodes ?? []) allElements(child, out);
  return out;
}

function chatFixture({ commands = [], autonomous = null, capabilities = null } = {}) {
  const chatClass = block(mainSource, "export default class HerdrChat extends View {", "\n}\n\n// The open picker in the debug dump")
    .replace("export default", "");
  const Chat = new Function("View", "Picker", "DEFAULT_PROVIDER", `${chatClass}\n}\nreturn HerdrChat;`)(class View {}, class Picker {}, DEFAULT_PROVIDER);
  const chat = new Chat();
  chat.store = { state: { commands, capabilities, sessionFile: null } };
  chat.autonomous = autonomous;
  chat.composer = { value: "", chips: [], quotes: [], delegationTarget() { return null; }, message() { return this.value; }, clear() { this.value = ""; }, focus() {} };
  chat.timeline = { toBottom() {} };
  chat.debug = { mark() {} };
  return chat;
}

const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", accent: "accent", border: "border", popover: "popover", raised: "raised", surface: "surface", background: "bg" };

test("the footer chip really renders for a top-level Chat and disappears on Peek or a promoted tab", () => {
  const { footerControls } = footerFixture();
  const makeView = (auto) => ({
    store: { state: { model: { name: "Codex" }, usage: { percent: 25, contextTokens: 50_000, contextWindow: 200_000 }, capabilities: { providerRuntime: { options: [{ id: "acp" }, { id: "api" }], current: "acp" }, contextWindow: { options: [{ size: 200_000 }, { size: 1_000_000 }], current: 200_000 } } } },
    providerId: () => "codex",
    providerName: () => "Codex",
    autoDelegateInfo: () => auto,
    control() {},
    visibleStatuses: () => [],
    hiddenStatuses: () => [],
  });

  for (const width of [600, 400, 250, 180]) {
    const view = makeView({ enabled: true, remaining: 7, max: 10 });
    const rendered = footerControls(view, theme, { width });
    const chip = rendered.nodes.find((node) => node?.idValue === "chip-auto-delegate");
    assert.ok(chip, `the top-level Chat shows its chip at ${width}px`);
    assert.equal(chip.bordered, undefined, "Auto toggle uses lightweight borderless dsh-acp-pro styling");
    assert.match(chip.tooltipText, /Autonomous delegation on/);
    assert.match(chip.tooltipText, /7\/10 runs left in this Chat/);
    const elements = allElements(rendered);
    assert.ok(elements.some((node) => node?.idValue === "chip-model"), "unified model pill survives");
    assert.ok(elements.some((node) => node?.idValue === "chip-context"), "the context telemetry survives inside the usage summary popover");
    assert.equal(textIn(chip).includes("Auto 7"), width >= 250, "tiny tiers collapse to an icon");
  }

  const peek = makeView(null);
  const peekRendered = footerControls(peek, theme, { width: 600 });
  assert.equal(peekRendered.nodes.some((node) => node?.idValue === "chip-auto-delegate"), false, "Peek and promoted tabs never render the chip");
});

test("clientCommand and commandList keep /auto-delegate beside /context-window and /runtime", () => {
  const toggles = [];
  const autonomous = { isEnabled: () => false, enable: async () => ({ ok: true }), disable: async () => ({ ok: true }) };
  const chat = chatFixture({ autonomous, commands: [{ name: "new", source: "builtin", handler: "host" }] });
  chat.store.state.capabilities = { providerRuntime: { options: [{ id: "a" }, { id: "b" }] }, contextWindow: { options: [{ size: 1 }, { size: 2 }] } };
  chat.toggleAutoDelegation = (on) => toggles.push(on);
  chat.flash = () => {};
  chat.clientCommand("auto-delegate", "on", { spawn() {}, notify() {} });
  chat.clientCommand("auto-delegate", "off", { spawn() {}, notify() {} });
  chat.clientCommand("auto-delegate", "", { spawn() {}, notify() {} });
  chat.clientCommand("auto-delegate", "maybe", { spawn() {}, notify() {} });
  assert.deepEqual(toggles, [true, false, true], "bare /auto-delegate toggles the current state");

  const names = chat.commandList().map((command) => command.name);
  for (const name of ["new", "context-window", "runtime", "auto-delegate"]) assert.ok(names.includes(name), `${name} is offered`);
});

test("toggleAutoDelegation crosses every await inside AsyncContext and never reuses the stale sync Context", async () => {
  const flashes = [];
  let starts = 0;
  let task = null;
  const autonomous = {
    enable: async () => { await Promise.resolve(); return { ok: true }; },
    disable: async () => { await Promise.resolve(); return { ok: true }; },
    isEnabled: () => false,
    run: async () => {},
  };
  const chat = chatFixture({ autonomous });
  chat.flash = (text) => flashes.push(text);
  chat.runAutonomousWatch = () => { starts += 1; };
  const stale = () => { throw new Error("stale sync Context used after await"); };
  const syncCx = {
    spawn(fn) { task = fn({ notify() {}, sleep: async () => {}, timer: {} }); },
    notify: stale, sleep: stale, write_to_clipboard: stale, timer: {},
  };
  chat.toggleAutoDelegation(true, syncCx);
  await task;
  assert.equal(starts, 1);
  assert.match(flashes[0], /Autonomous delegation on/);

  const failed = chatFixture({ autonomous: { ...autonomous, enable: async () => ({ ok: false, message: "custom enable error" }) } });
  failed.flash = (text) => flashes.push(text);
  failed.runAutonomousWatch = () => { starts += 1; };
  failed.toggleAutoDelegation(true, syncCx);
  await task;
  assert.equal(flashes.at(-1), "custom enable error");
  assert.equal(starts, 1, "a failed enable never starts the watch");
});

test("runAutonomousWatch uses only the AsyncContext after spawning", async () => {
  let task = null;
  const autonomous = { run: async () => { await Promise.resolve(); } };
  const chat = chatFixture({ autonomous });
  const stale = () => { throw new Error("stale sync Context used after await"); };
  chat.runAutonomousWatch({ spawn(fn) { task = fn({ sleep: async () => {} }); }, sleep: stale, notify: stale });
  await task;
});

function envelopeStub() {
  const calls = [];
  return {
    calls,
    syncRuns() {},
    checkpointEnvelope() { calls.push("checkpoint"); return { activation: { skill: "rules" }, revocation: false, turnCount: 1 }; },
    takeTurnEnvelope() { calls.push("take"); return `${ENVELOPE.on[0]}\nRULES\n${ENVELOPE.on[1]}`; },
    restoreEnvelope(snapshot) { calls.push("restore"); this.restored = snapshot; },
  };
}

function sendFixture({ commands = [], autonomous, reject }) {
  const NotTaken = class NotTaken extends Error {};
  const send = boundMethod(mainSource, "  send(cx, mode = \"auto\", options = {}) {", {
    NotTaken,
    message: (error) => error?.message ?? String(error),
    composeOutgoingMessage,
    primaryRecipientId,
  });
  const submitQueueTicket = boundMethod(mainSource, "  submitQueueTicket(recipientId, ticket, cx, { steer = false } = {}) {", {
    NotTaken,
    message: (error) => error?.message ?? String(error),
    turnEvents,
  });
  const sent = [];
  const admitted = [];
  let tasks = [];
  const chat = chatFixture({ autonomous, commands });
  chat.chat = "test-chat";
  chat.store.items = [];
  chat.store.state.phase = "idle";
  let queueState = { version: 1, recipients: {} };
  let nextQueueId = 0;
  chat.sendQueue = new SendQueueCoordinator({
    read: () => queueState,
    write: (value) => { queueState = value; },
    createId: (prefix) => `${prefix}-fixture-${++nextQueueId}`,
  });
  chat.primaryQueueRecipientId = primaryRecipientId(chat.chat);
  chat.primaryQueueAttempt = null;
  chat.observePrimaryQueue = () => {};
  chat.commandList = () => commands;
  chat.flash = () => {};
  chat.toComposer = () => {};
  const cx = { spawn(fn) { tasks.push(fn({ notify() {} })); }, notify() {} };
  chat.admitSend = (payload) => {
    admitted.push(payload);
    chat.sendQueue.enqueue(payload.recipientId, payload);
    const ticket = chat.sendQueue.beginNext(payload.recipientId);
    assert.ok(ticket?.runId, "admission starts a real recipient ticket");
    submitQueueTicket.call(chat, payload.recipientId, ticket, cx);
    return true;
  };
  chat.req = async (op, args) => {
    if (reject) throw new NotTaken("not taken");
    sent.push([op, args]);
  };
  return { chat, sent, run: async (value) => {
    chat.composer.value = value;
    send.call(chat, cx);
    await Promise.all(tasks);
    tasks = [];
    return sent.at(-1)?.[1]?.text;
  } };
}

test("send appends the envelope after ordinary and /skill bodies, skips host builtins, and restores on NotTaken", async () => {
  const autonomous = envelopeStub();
  const fixture = sendFixture({ autonomous });
  assert.equal(await fixture.run("Explain the plan"), `Explain the plan\n\n${ENVELOPE.on[0]}\nRULES\n${ENVELOPE.on[1]}`);

  const skill = sendFixture({ autonomous: envelopeStub(), commands: [{ name: "skill:review", source: "skill", handler: "host" }] });
  const skillText = await skill.run("/skill:review check this");
  assert.match(skillText, /^\/skill:review check this\n\n\[\[herdr:auto-delegate:on\]\]/, "the leading /skill stays first");

  const builtin = sendFixture({ autonomous: envelopeStub(), commands: [{ name: "new", source: "builtin", handler: "host" }] });
  assert.equal(await builtin.run("/new"), "/new");
  assert.deepEqual(builtin.chat.autonomous.calls, [], "a host builtin never consumes the one-shot directive");

  const failing = sendFixture({ autonomous: envelopeStub(), reject: true });
  await failing.run("Retry me");
  assert.deepEqual(failing.chat.autonomous.calls, ["checkpoint", "take", "restore"], "a rejected send restores the envelope for the retry");
});

test("edit-and-resend and failed-send restore fold the envelope out of the Composer", () => {
  // editResend contains a regex literal the brace scanner would misread; slice
  // it by its neighbouring method signature instead.
  const editStart = mainSource.indexOf("  editResend(it, cx) {");
  const editEnd = mainSource.indexOf("\n  editResendRun(", editStart);
  assert.ok(editStart >= 0 && editEnd > editStart);
  const editSource = mainSource.slice(editStart, editEnd);
  const editResend = new Function("stripClientEnvelopes", "parseQuotedMessage", "QUOTE_HEADER", "typedText", "readableRunText",
    `return ({ ${editSource.slice(0, editSource.lastIndexOf("}") + 1)} }).editResend;`)(stripClientEnvelopes, parseQuotedMessage, QUOTE_HEADER, (it) => it.text, stripClientEnvelopes);
  const toComposer = boundMethod(mainSource, "  toComposer(text, images = [], quotes = []) {", {
    stripClientEnvelopes, parseQuotedMessage, QUOTE_HEADER,
  });
  const message = `${ENVELOPE.on[0]}\nRULES\n${ENVELOPE.on[1]}\n\nShip it`;
  const chat = { composer: { value: "", set(value) { this.value = value; }, addQuote() {}, addChip() {}, focus() {} }, debug: { mark() {} } };
  editResend.call(chat, { id: "u1", text: message }, { notify() {} });
  assert.equal(chat.composer.value, "Ship it");
  chat.composer.value = "";
  toComposer.call(chat, `Ship it\n\n${buildRevocationEnvelope()}`);
  assert.equal(chat.composer.value, "Ship it");
});

test("only the primary host receives the bridge variables", async (t) => {
  const h = await createAutonomousFixture(t);
  await enable(h, t);
  const env = await h.auto.env();
  assert.deepEqual(Object.keys(env).sort(), ["HERDR_CHAT_DELEGATE_CLI", "HERDR_CHAT_DELEGATE_DIR", "HERDR_CHAT_DELEGATE_TOKEN", "HERDR_CHAT_ID"]);
  assert.equal(env.HERDR_CHAT_ID, "c-auto");
  assert.match(env.HERDR_CHAT_DELEGATE_DIR, /delegation-ipc\/c-auto$/);
  assert.deepEqual(delegationEnv({ chatId: "c", token: "t", cli: "/x/herdr-delegate", stateDir: "/s" }), {
    HERDR_CHAT_ID: "c", HERDR_CHAT_DELEGATE_DIR: "/s/delegation-ipc/c", HERDR_CHAT_DELEGATE_TOKEN: "t", HERDR_CHAT_DELEGATE_CLI: "/x/herdr-delegate",
  });
  const connection = await source("connection.js");
  const delegated = block(connection, "export function delegationAdapter(", "return { installedProviders: listProviders");
  assert.doesNotMatch(delegated, /HERDR_CHAT_DELEGATE|delegationEnv/, "a Delegated Session host inherits no bridge variables");
});

test("the first session binding never resets and the CLI comes from the install config, not stateDir", async () => {
  const connection = await source("connection.js");
  assert.match(mainSource, /if \(previous !== null\) await this\.autonomous\?\.sessionChanged\(\);/);
  assert.doesNotMatch(mainSource, /delegateCliPath|stateDir\(\)\/quartz\/bin\/herdr-delegate/);
  assert.match(mainSource, /cli: async \(\) => \(await readConfig\(\)\)\.delegate/);
  assert.match(connection, /const delegate = typeof cfg\.delegate === "string"/);
  assert.ok(connection.includes("herdr-chat-host(\\.mjs)?$"), "the host launcher maps to its sibling delegate launcher");
});

test("an async-configured CLI lands in the host environment and the activation envelope", async (t) => {
  const h = await createAutonomousFixture(t, { cli: async () => "/opt/herdr/bin/herdr-delegate" });
  await enable(h, t);
  const env = await h.auto.env();
  assert.equal(env.HERDR_CHAT_DELEGATE_CLI, "/opt/herdr/bin/herdr-delegate");
  assert.match(h.auto.takeTurnEnvelope(), /\/opt\/herdr\/bin\/herdr-delegate/);
});

test("activation and revocation envelopes are one-shot and their text uses the env-var CLI contract", async (t) => {
  const h = await createAutonomousFixture(t);
  await enable(h, t);
  const activation = h.auto.takeTurnEnvelope();
  assert.match(activation, /"\$HERDR_CHAT_DELEGATE_CLI" dispatch/);
  assert.match(activation, /"\$HERDR_CHAT_DELEGATE_CLI" list-quotes/);
  assert.equal(h.auto.takeTurnEnvelope(), "");
  await h.auto.disable();
  assert.match(h.auto.takeTurnEnvelope(), /now disabled/);
  assert.equal(stripClientEnvelopes(`${buildActivationEnvelope({ providers: ["codex"], cli: "/bin/herdr-delegate" })}\n\nDo it`), "Do it");
  assert.equal(stripClientEnvelopes(`${buildActivationEnvelope({ skill: "# Guidance", providers: ["codex"], cli: "/bin/herdr-delegate" })}\n\nDo it`), "Do it");
});
