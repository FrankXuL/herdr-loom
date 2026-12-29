import assert from "node:assert/strict";
import test from "node:test";

import {
  RewindSessionAliases,
  rewindPointRows,
  rewindPreview,
  rewindKeptAnchorIds,
  resolveRewindSession,
  codexRewindTurnId,
  cleanRewindPointText,
  rewindDraftScopeKey,
} from "../mods/chat/rewind.js";

test("rewind choices distinguish repeated prompts by turn position and adjacent messages", () => {
  const points = [
    { id: "turn-6", text: "finish" },
    { id: "turn-4", text: "Continue" },
    { id: "turn-2", text: "Continue" },
    { id: "turn-1", text: "start" },
  ];

  const rows = rewindPointRows(points, (text) => text);

  assert.equal(rows[1].meta, "Turn 3 of 4");
  assert.match(rows[1].detail, /Before: Continue/);
  assert.match(rows[1].detail, /After: finish/);
  assert.notEqual(rows[1].value, rows[2].value);
});

test("rewind preview uses the selected round itself as the cut point", () => {
  const points = Array.from({ length: 6 }, (_, index) => ({ id: `turn-${6 - index}`, text: `prompt ${6 - index}` }));
  const rows = rewindPointRows(points, (text) => text);

  assert.deepEqual(rewindPreview(rows[2]), {
    turn: 4,
    total: 6,
    keep: 3,
    remove: 3,
    text: "prompt 4",
    requiresAttachments: false,
  });
  assert.deepEqual(rewindPreview(rows[0]), { turn: 6, total: 6, keep: 5, remove: 1, text: "prompt 6", requiresAttachments: false });
  assert.deepEqual(rewindPreview(rows[5]), { turn: 1, total: 6, keep: 0, remove: 6, text: "prompt 1", requiresAttachments: false });
});

test("rewind turns flag missing images without restoring an internal marker as prompt text", () => {
  const value = `Look at this\n\u0000herdr-loom:codex-rewind:image:v1`;
  assert.deepEqual(cleanRewindPointText(value), { text: "Look at this", requiresAttachments: true });
  assert.deepEqual(cleanRewindPointText("plain prompt"), { text: "plain prompt", requiresAttachments: false });
});

test("an older rewind choice remains addressable in a 201-turn history", () => {
  const points = Array.from({ length: 201 }, (_, index) => ({ id: `turn-${201 - index}`, text: `prompt ${201 - index}` }));
  const rows = rewindPointRows(points, (text) => text);
  const second = rows.find((row) => row.value === "turn-2");

  assert.ok(second);
  assert.deepEqual(rewindPreview(second), { turn: 2, total: 201, keep: 1, remove: 200, text: "prompt 2", requiresAttachments: false });
});

test("rewind retains every top-level anchor before the selected turn, even for duplicate prompts", () => {
  const items = [
    { id: "user-1", kind: "user", text: "Continue" },
    { id: "assistant-1", kind: "assistant", text: "first reply" },
    { id: "nested-tool", kind: "tool", parent: "assistant-1" },
    { id: "user-2", kind: "user", text: "Continue" },
    { id: "assistant-2", kind: "assistant", text: "second reply" },
    { id: "user-3", kind: "user", text: "finish" },
  ];

  assert.deepEqual(rewindKeptAnchorIds(items, { turn: 2, keep: 1, total: 3 }), ["user-1", "assistant-1"]);
  assert.deepEqual(rewindKeptAnchorIds(items, { turn: 3, keep: 2, total: 3 }), ["user-1", "assistant-1", "user-2", "assistant-2"]);
  assert.deepEqual(rewindKeptAnchorIds(items.slice(2), { turn: 2, keep: 1, total: 3 }), []);
});

test("Codex rewind choices expose their native cutpoint only through the opaque ref suffix", () => {
  assert.equal(codexRewindTurnId("random-ref~turn%2Fwith%20spaces"), "turn/with spaces");
  assert.equal(codexRewindTurnId("random-ref~turn%7Epart"), "turn~part");
  assert.equal(codexRewindTurnId("legacy-ref"), null);
  assert.equal(codexRewindTurnId("random-ref~%E0%A4%A"), null);
});

test("session alias chains resolve old Codex paths to the latest rewind and leave other providers alone", () => {
  const aliases = { version: 1, aliases: { codex: { "/old.jsonl": "/rewound-1.jsonl", "/rewound-1.jsonl": "/rewound-2.jsonl" } } };

  assert.equal(resolveRewindSession(aliases, "codex", "/old.jsonl"), "/rewound-2.jsonl");
  assert.equal(resolveRewindSession(aliases, "claude", "/old.jsonl"), "/old.jsonl");
});

test("correction drafts follow Codex rewind aliases and stay separate from other native sessions", async () => {
  let text = null;
  const io = {
    async readFile() { return text; },
    async write(_path, next, expected) {
      if (expected !== text) throw Object.assign(new Error("changed"), { conflict: true });
      text = next;
    },
  };
  const aliases = new RewindSessionAliases({ path: "/state/rewinds.json", io });
  const originalKey = rewindDraftScopeKey("codex", "/sessions/original.jsonl");
  const targetKey = rewindDraftScopeKey("codex", "/sessions/rewound.jsonl");
  const otherSessionKey = rewindDraftScopeKey("codex", "/sessions/other.jsonl");
  const otherProviderKey = rewindDraftScopeKey("claude", "/sessions/original.jsonl");

  assert.notEqual(originalKey, targetKey);
  assert.notEqual(originalKey, otherSessionKey);
  assert.notEqual(originalKey, otherProviderKey);
  await aliases.saveDraft(originalKey, { text: "edit this turn" });
  await aliases.saveRecoveryDraft(originalKey, "before-1", { text: "prior unsent correction" });
  await aliases.saveDraft(otherSessionKey, { text: "another conversation" });
  await aliases.saveDraft(otherProviderKey, { text: "another provider" });

  await aliases.link("codex", "/sessions/original.jsonl", "/sessions/rewound.jsonl", { beforeTurnId: "turn-2" });

  assert.equal(aliases.draft(originalKey), null);
  assert.equal(aliases.draft(targetKey).text, "edit this turn");
  assert.equal(aliases.draft(targetKey).recoveries[0].text, "prior unsent correction");
  assert.equal(aliases.draft(otherSessionKey).text, "another conversation");
  assert.equal(aliases.draft(otherProviderKey).text, "another provider");
});

test("each Codex rewind path keeps its exact source cutpoint for chained history reconstruction", async () => {
  let text = null;
  const io = {
    async readFile() { return text; },
    async write(_path, next, expected) {
      if (text !== expected) throw Object.assign(new Error("changed on disk"), { conflict: true });
      text = next;
    },
  };
  const aliases = new RewindSessionAliases({ path: "/state/rewinds.json", io });
  await aliases.link("codex", "/source.jsonl", "/rewound-1.jsonl", { beforeTurnId: "turn-4" });
  await aliases.link("codex", "/rewound-1.jsonl", "/rewound-2.jsonl", { beforeTurnId: "correction-1" });

  const afterRestart = new RewindSessionAliases({ path: "/state/rewinds.json", io });
  await afterRestart.load();
  assert.deepEqual(afterRestart.history("codex", "/rewound-1.jsonl"), {
    sourcePath: "/source.jsonl",
    beforeTurnId: "turn-4",
  });
  assert.deepEqual(afterRestart.history("codex", "/rewound-2.jsonl"), {
    sourcePath: "/rewound-1.jsonl",
    beforeTurnId: "correction-1",
  });
  assert.equal(afterRestart.resolve("codex", "/source.jsonl"), "/rewound-2.jsonl");
});

test("persisted rewind aliases merge concurrent updates with compare-and-swap", async () => {
  let text = null;
  const io = {
    async readFile() { return text; },
    async write(_path, next, expected) {
      if (text !== expected) throw Object.assign(new Error("changed on disk"), { conflict: true });
      text = next;
    },
  };
  const first = new RewindSessionAliases({ path: "/state/rewinds.json", io });
  const second = new RewindSessionAliases({ path: "/state/rewinds.json", io });

  await first.link("codex", "/old.jsonl", "/rewound-1.jsonl");
  await second.link("codex", "/rewound-1.jsonl", "/rewound-2.jsonl");
  await first.load();

  assert.equal(first.resolve("codex", "/old.jsonl"), "/rewound-2.jsonl");
  assert.equal(first.resolve("codex", "/rewound-1.jsonl"), "/rewound-2.jsonl");
});

test("rewind drafts survive reload and clear after the corrected message is accepted", async () => {
  let text = null;
  const io = {
    async readFile() { return text; },
    async write(_path, next, expected) {
      if (text !== expected) throw Object.assign(new Error("changed on disk"), { conflict: true });
      text = next;
    },
  };
  const first = new RewindSessionAliases({ path: "/state/rewinds.json", io });
  await first.saveDraft("chat-1", {
    text: "correct turn",
    requiresAttachments: true,
    quotes: [{ id: "run:run-1", source: "Delegation Run", label: "codex #1", text: "quoted result" }],
  });
  await first.saveRecoveryDraft("chat-1", "rewind-recovery-1", {
    text: "my other draft",
    kind: "session",
    sessionId: "delegated-1",
    images: [{ path: "/tmp/attachment.png", size: { w: 123, h: 92 }, label: "attachment.png", pending: false }],
    quotes: [{ id: "reply:reply-1", source: "Primary Agent", label: "reply", text: "reply text" }],
  });
  const afterRestart = new RewindSessionAliases({ path: "/state/rewinds.json", io });
  await afterRestart.load();

  assert.equal(afterRestart.draft("chat-1").text, "correct turn");
  assert.equal(afterRestart.draft("chat-1").requiresAttachments, true);
  assert.deepEqual(afterRestart.draft("chat-1").quotes, [{
    id: "run:run-1",
    source: "Delegation Run",
    label: "codex #1",
    text: "quoted result",
  }]);
  assert.deepEqual(afterRestart.draft("chat-1").recoveries, [{
    id: "rewind-recovery-1",
    text: "my other draft",
    kind: "session",
    sessionId: "delegated-1",
    images: [{ path: "/tmp/attachment.png", size: { w: 123, h: 92 }, label: "attachment.png", pending: false }],
    quotes: [{ id: "reply:reply-1", source: "Primary Agent", label: "reply", text: "reply text" }],
  }]);
  await afterRestart.removeRecoveryDraft("chat-1", "rewind-recovery-1");
  assert.deepEqual(afterRestart.draft("chat-1").recoveries, []);
  await afterRestart.clearDraft("chat-1");
  assert.equal(afterRestart.draft("chat-1"), null);
});
