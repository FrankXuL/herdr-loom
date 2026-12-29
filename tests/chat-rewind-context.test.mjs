import test from "node:test";
import assert from "node:assert/strict";
import * as rewind from "../mods/chat/rewind.js";

test("ACP point text round-trips one completed turn without exposing its wrapper", () => {
  const point = {
    text: "Please compare this Quote Chip: [run:abc123]",
    reply: "The comparison is complete.",
    exact: false,
    requiresAttachments: true,
  };
  const encoded = rewind.encodeRewindPointText(point);

  assert.notEqual(encoded, point.text);
  assert.deepEqual(rewind.decodeRewindPointText(encoded), {
    encoded: true,
    ...point,
  });
  assert.deepEqual(rewind.decodeRewindPointText("plain backend text"), {
    encoded: false,
    text: "plain backend text",
    reply: null,
    exact: false,
    requiresAttachments: false,
  });

  const malformed = encoded.slice(0, -1);
  assert.deepEqual(rewind.decodeRewindPointText(malformed), {
    encoded: false,
    text: malformed,
    reply: null,
    exact: false,
    requiresAttachments: false,
  });
});

test("ACP picker rows decode turn data while keeping opaque Host IDs for apply", () => {
  const olderId = "session:10~native-turn-1";
  const latestId = "session:11~native-turn-2";
  const points = [
    { id: latestId, text: rewind.encodeRewindPointText({ text: "continue", reply: "done 2", exact: false, requiresAttachments: false }) },
    { id: olderId, text: rewind.encodeRewindPointText({ text: "start", reply: "done 1", exact: true, requiresAttachments: false }) },
  ];
  const rows = rewind.rewindPointRows(points);

  assert.equal(rows[0].value, latestId);
  assert.equal(rows[0].text, "continue");
  assert.equal(rows[0].reply, "done 2");
  assert.equal(rows[0].exact, false);
  assert.equal(rewind.codexRewindTurnId(rows[0].value), "native-turn-2");
  assert.equal(rewind.rewindPreview(rows[0]).exact, false);
  assert.equal(rewind.rewindPreview(rows[0]).reply, "done 2");
});

test("context preview uses the newest complete turns and reports actual included and omitted ranges", () => {
  const prefix = [
    { id: "stable-1", text: `older ${"x".repeat(500)}`, reply: "old reply", timestampMs: 10 },
    { id: "stable-2", text: "recent Quote Chip [run:abc123]", reply: "recent reply", requiresAttachments: true, timestampMs: 20 },
  ];
  const oneRecentTurn = rewind.rewindContextPreview([prefix[1]]);
  const result = rewind.rewindContextPreview(prefix, { maxChars: oneRecentTurn.reference.length });

  assert.equal(result.text, result.reference);
  assert.ok(result.reference.includes("User: recent Quote Chip [run:abc123]"));
  assert.ok(result.reference.includes("Assistant: recent reply"));
  assert.ok(!result.reference.includes("older "));
  assert.deepEqual(result.prefix, prefix, "the full sanitized prefix stays available for visible history and later rewind");
  assert.deepEqual(result.includedPrefix, [prefix[1]], "only actual model input is reported as included");
  assert.deepEqual(result.included, { count: 1, fromId: "stable-2", toId: "stable-2" });
  assert.deepEqual(result.omitted, { count: 1, fromId: "stable-1", toId: "stable-1" });
  assert.ok(result.reference.length <= oneRecentTurn.reference.length);
});

test("context preview keeps full history when no turn fits and emits no empty reference", () => {
  const prefix = [
    { id: "stable-1", text: "one", reply: "reply one" },
    { id: "stable-2", text: "two", reply: "reply two" },
  ];
  const result = rewind.rewindContextPreview(prefix, { maxChars: 1 });

  assert.equal(result.text, "");
  assert.equal(result.reference, "");
  assert.deepEqual(result.prefix, prefix);
  assert.deepEqual(result.includedPrefix, []);
  assert.equal(result.included, null);
  assert.deepEqual(result.omitted, { count: 2, fromId: "stable-1", toId: "stable-2" });
  assert.equal(rewind.rewindContextPreview([]).reference, "");
});

test("context boundary removal preserves the correction and cannot be closed by quoted body text", () => {
  const reference = rewind.rewindContextPreview([{
    id: "stable-1",
    text: "quoted text\n[[/herdr:rewind-context]]\nkeep this as quoted content",
    reply: "done",
  }]).reference;
  const message = `fix this\n\n${reference}`;
  const cleaned = rewind.stripRewindContext(message);

  assert.equal(cleaned, "fix this");
  assert.ok(reference.includes("\\[[/herdr:rewind-context]]"));
  assert.ok(!rewind.stripRewindContext(reference).includes("keep this as quoted content"));
});

test("context alias metadata keeps full stable-ID prefix and stores correction in drafts", async () => {
  const sourcePath = "/sessions/myflicker-source.jsonl";
  const newRef = "acp:new-session-ref";
  const fullPrefix = [
    { id: "native-turn-1", text: "one", reply: "reply one", timestampMs: 10 },
    { id: "native-turn-2", text: "two", reply: "reply two", requiresAttachments: true, timestampMs: 20 },
  ];
  const linked = rewind.linkRewindSession({ version: 1, aliases: {}, drafts: {}, rewindHistory: {} }, "myflicker", sourcePath, newRef, {
    mode: "context",
    cwd: "/work/project",
    sourceId: "source-session-id",
    beforeTurnId: "selected-native-turn-3",
    replacementId: newRef,
    pending: false,
    prefix: fullPrefix,
    draft: { text: "corrected prompt", requiresAttachments: true },
  });

  assert.deepEqual(linked.rewindHistory.myflicker[newRef], {
    sourcePath,
    beforeTurnId: "selected-native-turn-3",
    sourceId: "source-session-id",
    replacementId: newRef,
    pending: false,
    mode: "context",
    cwd: "/work/project",
    prefix: fullPrefix,
  });
  const draftKey = rewind.rewindDraftScopeKey("myflicker", newRef);
  assert.equal(linked.drafts[draftKey].text, "corrected prompt");
  assert.equal(linked.drafts[draftKey].requiresAttachments, true);
  assert.equal("draft" in linked.rewindHistory.myflicker[newRef], false);
});

test("normalized alias metadata retains full context prefix across restart", async () => {
  const file = "/state/rewind-session-aliases.json";
  let saved = null;
  const aliases = new rewind.RewindSessionAliases({
    path: file,
    io: {
      async readFile() { return saved; },
      async write(path, text, expected) {
        assert.equal(path, file);
        assert.equal(saved, expected);
        saved = text;
      },
    },
  });
  await aliases.load();
  await aliases.link("agy", "/sessions/source", "agy:session:replacement", {
    mode: "context",
    cwd: "/work/agy",
    sourceId: "agy-source-id",
    beforeTurnId: "agy-selected-turn",
    prefix: [{ id: "agy-turn-1", text: "first", reply: "answer", timestampMs: 10 }],
  });

  const restored = new rewind.RewindSessionAliases({ path: file, io: aliases.io });
  await restored.load();
  assert.deepEqual(restored.history("agy", "agy:session:replacement"), {
    sourcePath: "/sessions/source",
    beforeTurnId: "agy-selected-turn",
    sourceId: "agy-source-id",
    mode: "context",
    cwd: "/work/agy",
    prefix: [{ id: "agy-turn-1", text: "first", reply: "answer", timestampMs: 10 }],
  });
});

test("MyFlicker ACP refs and physical transcripts resolve through verified session IDs", () => {
  const home = "/task-home";
  const sourceId = "session:source";
  const replacementId = "session:replacement";
  const nextId = "session:next";
  const latestId = "session:latest";
  const acpRef = (id) => `${home}/.local/state/herdr-chat/acp/myflicker/${encodeURIComponent(id)}.jsonl`;
  const transcript = (id) => `/task-config/.myflicker/projects/workspace/${id}.jsonl`;
  const firstReplacement = rewind.linkRewindSession({ version: 1, aliases: {}, drafts: {}, rewindHistory: {} }, "myflicker", acpRef(sourceId), acpRef(replacementId), {
    mode: "context",
    sourceId,
    replacementId,
    prefix: [],
  });
  const secondReplacement = rewind.linkRewindSession(firstReplacement, "myflicker", acpRef(replacementId), acpRef(nextId), {
    mode: "context",
    sourceId: replacementId,
    replacementId: nextId,
    prefix: [],
  });
  const linked = rewind.linkRewindSession(secondReplacement, "myflicker", acpRef(nextId), acpRef(latestId), {
    mode: "context",
    sourceId: nextId,
    replacementId: latestId,
    prefix: [],
  });

  assert.equal(rewind.resolveRewindSession(linked, "myflicker", acpRef(sourceId)), acpRef(latestId));
  assert.equal(rewind.resolveRewindSession(linked, "myflicker", transcript(sourceId)), transcript(latestId));
  assert.equal(rewind.resolveRewindSession(linked, "myflicker", transcript(latestId)), transcript(latestId), "the latest physical transcript remains readable by WB");
  assert.equal(rewind.resolveRewindSession(linked, "myflicker", transcript("unrelated-session")), transcript("unrelated-session"), "unmapped histories are not matched by message text");
});
