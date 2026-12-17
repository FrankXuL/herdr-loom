import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { GroupController } from "../mods/chat/group-controller.js";
import { GroupStore } from "../mods/chat/groups.js";

// ↑/↓ in a Group Chat's Composer (spec #34 story 35): a recalled prompt must
// come back as the person sent it — with its @member pill while that member can
// still take a prompt, and as plain words otherwise.

const composerSource = await readFile(new URL("../mods/chat/composer.js", import.meta.url), "utf8");

class FakeTextareaState {
  static new() { return new FakeTextareaState(); }

  constructor() {
    this.text = "";
    this.inlineTokens = [];
    this.range = { start: 0, end: 0 };
    this.handlers = new Map();
  }

  set_auto_grow() { return this; }
  focus() { this.focused = true; }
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
      else if (entry.range.start >= end) keep.push({ ...entry, range: { start: entry.range.start + delta, end: entry.range.end + delta } });
    }
    if (insertedToken) keep.push({ range: { start, end: start + value.length }, token: insertedToken });
    this.text = `${this.text.slice(0, start)}${value}${this.text.slice(end)}`;
    this.inlineTokens = keep.sort((a, b) => a.range.start - b.range.start);
    this.range = { start: start + value.length, end: start + value.length };
  }
}

class FakeElement {
  constructor() { this.childNodes = []; }
  id(value) { this.idValue = value; return this; }
  child(value) { this.childNodes.push(value); return this; }
  children(values) { this.childNodes.push(...values); return this; }
  when(condition, build) { return condition ? build(this) : this; }
  on_click(handler) { this.click = handler; return this; }

  static new() {
    return new Proxy(new FakeElement(), {
      get(target, property, receiver) {
        if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
        if (typeof property === "string") return () => receiver;
        return undefined;
      },
    });
  }
}

const element = () => FakeElement.new();
const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

function loadComposer() {
  return new Function(
    "TextareaState", "Textarea", "div", "v_flex", "h_flex", "alpha", "baseName", "fileChip", "icon", "thumbnail", "follow", "keyHint", "PLATFORM", "normalizeQuoteChip", "quoteChipLabel",
    `${moduleBody(composerSource)}\nreturn { Composer };`,
  )(FakeTextareaState, { new: () => element() }, element, element, element, () => ({}), (path) => path.split("/").at(-1), element, element, element,
    () => {}, () => null, { pasteChords: [], submitChord: "enter" }, (chip) => chip, () => "quoted");
}

function makeComposer() {
  const { Composer } = loadComposer();
  const composer = new Composer(null, { skills: () => [] });
  composer.groupMode = true;
  return composer;
}

const codex = { text: "outline the store", memberId: "s-1", label: "codex #1" };
const target = { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" };

test("a recalled Group Chat prompt comes back with its member's @pill", () => {
  const composer = makeComposer();
  composer.set("a newer draft");

  assert.equal(composer.recall([{ ...codex, target }], -1), true);
  assert.equal(composer.value, "@codex #1 outline the store", "the pill leads the prompt again");
  assert.deepEqual(composer.tokens().map((entry) => entry.token.id), ["delegation:session:s-1"]);
  assert.deepEqual(composer.delegationTarget(), { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" });
  assert.equal(composer.message(), "outline the store", "the pill is routing, not part of what is sent");
  assert.equal(composer.context(), "HerdrChatEmpty", "a recalled prompt still walks the history with ↑↓");
});

test("a prompt whose member is gone comes back as plain words, with no route", () => {
  const composer = makeComposer();

  assert.equal(composer.recall([{ ...codex, target: null }], -1), true);
  assert.equal(composer.value, "outline the store", "no pill: the prompt must not name a member that left");
  assert.deepEqual(composer.tokens(), []);
  assert.equal(composer.delegationTarget(), null, "nothing routes this draft anywhere by itself");
  assert.equal(composer.history.entry.target, null);
});

test("↑↓ still walk past a recalled pill and back to the draft", () => {
  const composer = makeComposer();
  composer.set("draft");
  const list = [{ text: "second", memberId: "s-1", label: "codex #1", target }, { text: "first", memberId: "s-1", label: "codex #1", target }];

  composer.recall(list, -1);
  assert.equal(composer.value, "@codex #1 second");
  composer.recall(list, -1);
  assert.equal(composer.value, "@codex #1 first", "older prompts keep their pill");
  composer.recall(list, 1);
  assert.equal(composer.value, "@codex #1 second");
  composer.recall(list, 1);
  assert.equal(composer.value, "draft", "back at what the person was writing, untouched");
  assert.equal(composer.history, null);
});

test("a plain string history entry (a Chat's own prompts) is still recalled as text", () => {
  const composer = makeComposer();
  composer.groupMode = false;
  composer.recall(["fix the test"], -1);
  assert.equal(composer.value, "fix the test");
  assert.deepEqual(composer.tokens(), []);
});

// ---- the Group Chat's own history: entries name their member -----------------

function memoryIo() {
  const disk = new Map();
  return { readFile: async (file) => disk.get(file) ?? null, write: async (file, text) => { disk.set(file, text); } };
}

async function makeGroup() {
  const started = [];
  const adapter = {
    installedProviders: async () => ["codex"],
    async startHost({ memberId, provider, label, onUpdate }) {
      const handle = {
        memberId, provider, label, updates: onUpdate, address: `t-${memberId}`,
        store: { state: { commands: [] } },
        async send() { return { disposition: "queued" }; },
        isAlive() { return true; },
        async shutdown() {},
      };
      started.push(handle);
      return handle;
    },
  };
  const store = new GroupStore({ dir: "/state/groups", groupId: "g-recall", io: memoryIo(), now: () => 1000 });
  await store.load();
  const controller = new GroupController({ groupId: "g-recall", cwd: "/work", store, startHost: adapter, now: () => 1000, io: memoryIo() });
  await controller.load();
  return { controller };
}

test("the Group Chat's prompt history names each prompt's member and never touches the timeline", async () => {
  const { controller } = await makeGroup();
  await controller.addMember("codex");
  const [codex] = controller.active();
  await controller.dispatch({ target: { kind: "session", sessionId: codex.id, provider: "codex", label: codex.label }, text: "first" });
  await controller.dispatch({ target: { kind: "session", sessionId: codex.id, provider: "codex", label: codex.label }, text: "second" });

  const turns = controller.state().turns.length;
  const seq = controller.state().nextBodySeq;
  const prompts = controller.sentPrompts();
  assert.deepEqual(prompts.map((entry) => entry.text), ["second", "first"]);
  assert.deepEqual(prompts.map((entry) => [entry.memberId, entry.label]), [[codex.id, "codex #1"], [codex.id, "codex #1"]]);
  assert.deepEqual(controller.active().map((member) => member.id), [codex.id], "reading the history starts nothing");
  assert.equal(controller.state().turns.length, turns, "no turn is added by a recall");
  assert.equal(controller.state().nextBodySeq, seq, "and no cursor is spent");

  controller.closeMember(codex.id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.pill(codex.id), null, "a closed member can no longer take the pill a recall would restore");
});
