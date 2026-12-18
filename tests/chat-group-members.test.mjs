import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { activeMembers, leadingQuery, memberStatus, memberTarget, memberTurnPatch, planMemberSend } from "../mods/chat/group-controller.js";

// menus.js is a GPUI module: load its pure list builders with stub bindings.
const menusSource = await readFile(new URL("../mods/chat/menus.js", import.meta.url), "utf8");
const menusBody = menusSource.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
const { groupMentionItems, mentionItems } = new Function(
  "div", "v_flex", "h_flex", "InputState", "Input", "icon", "plural", "uiScale", "rank", "PLATFORM",
  `${menusBody}\nreturn { groupMentionItems, mentionItems };`,
)(
  () => ({}), () => ({}), () => ({}), class {}, class {}, () => ({}),
  (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`, () => 1, () => 1, { pasteChords: [] },
);


const member = (over = {}) => ({
  id: "s-1", provider: "codex", ordinal: 1, label: "codex #1", sessionFile: null,
  status: "open", promoted: false, syncedBodySeq: 0, lastActiveAt: 10, ...over,
});

test("active Group Members are the open, unpromoted ones, most recently addressed first", () => {
  const list = activeMembers([
    member({ id: "s-1", lastActiveAt: 10 }),
    member({ id: "s-2", ordinal: 2, label: "codex #2", lastActiveAt: 30 }),
    member({ id: "s-3", provider: "claude", label: "claude #1", lastActiveAt: 20 }),
    member({ id: "s-4", status: "closed", lastActiveAt: 99 }),
    member({ id: "s-5", promoted: true, lastActiveAt: 98 }),
  ]);
  assert.deepEqual(list.map((x) => x.id), ["s-2", "s-3", "s-1"]);
});

test("a member's live status is blocked > working > idle > cold", () => {
  assert.equal(memberStatus(member(), { warm: true, dialog: { id: "d1" }, turn: { status: "running" } }), "blocked");
  assert.equal(memberStatus(member(), { warm: true, turn: { status: "starting" } }), "working");
  assert.equal(memberStatus(member(), { warm: true, turn: { status: "completed" } }), "idle");
  assert.equal(memberStatus(member(), { warm: false }), "cold");
  assert.equal(memberStatus(member({ status: "closed" }), { warm: true }), "closed");
});

test("only an active member can be restored as an @pill target", () => {
  assert.deepEqual(memberTarget(member({ id: "s-9", label: "codex #9" })),
    { kind: "session", sessionId: "s-9", provider: "codex", label: "codex #9" });
  assert.equal(memberTarget(member({ status: "closed" })), null);
  assert.equal(memberTarget(member({ promoted: true })), null);
});

test("a host update settles a turn on lifecycle events and carries its live half", () => {
  assert.deepEqual(memberTurnPatch({ status: "running", progress: "Reading" }), { status: "running", progress: "Reading" });
  assert.deepEqual(memberTurnPatch({ status: "completed", result: "done", model: "gpt-5", durationMs: 1200 }),
    { status: "completed", result: "done", model: "gpt-5", durationMs: 1200 });
  assert.deepEqual(memberTurnPatch({ progress: "Reading" }), { progress: "Reading" },
    "a progress frame keeps the pulse without settling the turn");
  assert.deepEqual(memberTurnPatch({ streamText: "Hel" }), { streamText: "Hel" },
    "a streamed body reaches the turn too");
  assert.deepEqual(memberTurnPatch({ streamText: null }), { streamText: null }, "and a cleared body clears it");
  assert.deepEqual(memberTurnPatch({ dialog: { id: "d" } }), null);
  assert.deepEqual(memberTurnPatch({ sessionFile: "/tmp/s.jsonl" }), null);
});

test("sending requires an addressed member; Enter without a pill opens the member menu", () => {
  assert.deepEqual(planMemberSend({ target: null, body: "", images: [] }), { kind: "noop" });
  assert.deepEqual(planMemberSend({ target: null, body: "hello", images: [] }), { kind: "menu", query: "" });
  assert.deepEqual(planMemberSend({ target: null, body: "@co", images: [] }), { kind: "menu", query: "co" });
  assert.deepEqual(planMemberSend({ target: null, body: " @lat", images: [] }), { kind: "menu", query: "" });
  const target = memberTarget(member());
  assert.deepEqual(planMemberSend({ target, body: "  ", images: [] }), { kind: "noop" });
  assert.deepEqual(planMemberSend({ target, body: "hello", images: [] }), { kind: "send" });
  assert.deepEqual(planMemberSend({ target, body: "", images: ["/tmp/a.png"] }), { kind: "send" });
});

test("@ autocomplete in a Group Chat lists members in MRU order, then New member rows", () => {
  // Group Chat list: only Group Members and the providers a new one can start.
  const members = [
    { kind: "member", id: "s-1", provider: "codex", label: "codex #1", status: "working", lastActiveAt: 30 },
    { kind: "member", id: "s-2", provider: "codex", label: "codex #2", status: "idle", lastActiveAt: 20 },
    { kind: "member", id: "s-3", provider: "claude", label: "claude #1", status: "cold", lastActiveAt: 10 },
  ];
  const rows = groupMentionItems(members, ["codex", "claude"], "", (p) => p[0].toUpperCase() + p.slice(1));
  assert.deepEqual(rows.map((x) => x.kind === "member" ? x.label : `New member · ${x.label}`),
    ["codex #1", "codex #2", "claude #1", "New member · Codex", "New member · Claude"]);
  assert.deepEqual(rows.slice(0, 3).map((x) => x.status), ["working", "idle", "cold"]);

  const filtered = groupMentionItems(members, ["codex"], "#2", (p) => p);
  assert.deepEqual(filtered.map((x) => x.id ?? x.provider), ["s-2"]);
});

test("the Primary Chat's @ menu still mixes Delegated Sessions with workspace files", () => {
  const rows = mentionItems([{ kind: "session", id: "s-1", provider: "codex", label: "codex #1" }, "claude"], ["src/a.ts"], "", "codex");
  assert.deepEqual(rows.map((x) => (typeof x === "string" ? x : x.label)), ["codex #1", "Claude", "src/a.ts"]);
});

test("the @query prefilter reads only the leading token, keeping the prompt that follows", () => {
  assert.equal(leadingQuery("@cod review auth.js"), "cod");
  assert.equal(leadingQuery("@codex #2 run tests"), "codex");
  assert.equal(leadingQuery("review auth.js"), "");
  assert.deepEqual(planMemberSend({ target: null, body: "@cod review auth.js", images: [] }), { kind: "menu", query: "cod" });
});
