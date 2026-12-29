import test from "node:test";
import assert from "node:assert/strict";
import {
  CLAUDE_REWIND_CONTROL_PREFIX,
  CLAUDE_REWIND_LIST_CONTROL,
  RewindSessionAliases,
  cleanRewindPointText,
  rewindDraftScopeKey,
  rewindImageMarker,
  rewindPointRows,
  rewindPointTimestampMs,
  rewindPreview,
  resolveRewindSession,
} from "../mods/chat/rewind.js";

function store() {
  const files = new Map();
  return new RewindSessionAliases({
    path: "/state/rewind-session-aliases.json",
    io: {
      async readFile(path) { return files.get(path) ?? null; },
      async write(path, text, expected) {
        assert.equal(files.get(path) ?? null, expected);
        files.set(path, text);
      },
    },
  });
}

test("Claude replacement aliases atomically retain pending native cutpoint and composer draft", async () => {
  const sourcePath = "/sessions/source.jsonl";
  const replacementPath = "/sessions/replacement.jsonl";
  const sourceId = "11111111-1111-4111-8111-111111111111";
  const replacementId = "33333333-3333-4333-8333-333333333333";
  const aliases = store();
  await aliases.load();
  await aliases.saveDraft(rewindDraftScopeKey("claude", sourcePath), { text: "older unsent draft" });

  await aliases.link("claude", sourcePath, replacementPath, {
    sourceId,
    beforeTurnId: "22222222-2222-4222-8222-222222222222",
    beforeAssistantId: "44444444-4444-4444-8444-444444444444",
    replacementId,
    pending: true,
    forkSourcePath: "/sessions/native-source.jsonl",
    forkSourceId: "55555555-5555-4555-8555-555555555555",
    draft: { text: "corrected prompt", images: [], quotes: [] },
  });

  assert.equal(aliases.resolve("claude", sourcePath), replacementPath);
  assert.equal(aliases.history("claude", sourcePath), null, "the Codex raw-source history lookup keeps its exact-path contract");
  assert.deepEqual(aliases.resolvedHistory("claude", sourcePath), {
    sourcePath,
    beforeTurnId: "22222222-2222-4222-8222-222222222222",
    sourceId,
    beforeAssistantId: "44444444-4444-4444-8444-444444444444",
    replacementId,
    forkSourcePath: "/sessions/native-source.jsonl",
    forkSourceId: "55555555-5555-4555-8555-555555555555",
    pending: true,
  });
  assert.deepEqual(aliases.recovery("claude", sourcePath), {
    sourcePath,
    beforeTurnId: "22222222-2222-4222-8222-222222222222",
    sourceId,
    beforeAssistantId: "44444444-4444-4444-8444-444444444444",
    replacementId,
    forkSourcePath: "/sessions/native-source.jsonl",
    forkSourceId: "55555555-5555-4555-8555-555555555555",
    pending: true,
    replacementPath,
  });
  const draft = aliases.draft(rewindDraftScopeKey("claude", replacementPath));
  assert.equal(draft.text, "corrected prompt");
  assert.equal(draft.recoveries.at(-1).text, "older unsent draft", "the previous Composer draft remains recoverable");

  await aliases.link("claude", sourcePath, replacementPath, {
    sourceId,
    beforeTurnId: "22222222-2222-4222-8222-222222222222",
    beforeAssistantId: "44444444-4444-4444-8444-444444444444",
    replacementId,
    pending: false,
  });
  assert.equal(aliases.resolvedHistory("claude", replacementPath).pending, false);
  assert.equal(aliases.resolve("claude", sourcePath), replacementPath);
});

test("a staged exact replacement alias can roll back after a provider commit race", async () => {
  const sourcePath = "/sessions/agy-source.db";
  const replacementPath = "/sessions/agy-replacement.db";
  const aliases = store();
  await aliases.load();
  await aliases.saveDraft(rewindDraftScopeKey("agy", sourcePath), { text: "original source draft" });

  const staged = await aliases.linkReversible("agy", sourcePath, replacementPath, {
    mode: "exact",
    sourceId: "source-session",
    replacementId: "replacement-session",
    beforeTurnId: "stable-assistant-id",
    draft: { text: "selected correction", images: [], quotes: [] },
  });
  assert.equal(staged.reference, replacementPath);
  assert.equal(aliases.resolve("agy", sourcePath), replacementPath);
  assert.equal(aliases.draft(rewindDraftScopeKey("agy", replacementPath)).text, "selected correction");

  assert.equal(await staged.rollback(), true);
  assert.equal(aliases.resolve("agy", sourcePath), sourcePath);
  assert.equal(aliases.history("agy", replacementPath), null);
  const restoredDraft = aliases.draft(rewindDraftScopeKey("agy", sourcePath));
  assert.equal(restoredDraft.text, "original source draft");
  assert.deepEqual(restoredDraft.images, []);
  assert.deepEqual(restoredDraft.quotes, []);
  assert.deepEqual(restoredDraft.recoveries, []);
  assert.equal(aliases.draft(rewindDraftScopeKey("agy", replacementPath)), null);
});

test("replacement migration keeps one complete recovery for the unsent source draft", async () => {
  const sourcePath = "/sessions/myflicker-source.jsonl";
  const replacementPath = "/sessions/myflicker-replacement.jsonl";
  const scope = rewindDraftScopeKey("myflicker", sourcePath);
  const aliases = store();
  const pendingDraft = {
    text: "unsent correction",
    images: [{ path: "/tmp/diagram.png", size: { w: 32, h: 24 }, label: "diagram.png", pending: false }],
    quotes: [{ id: "reply:prior", source: "Primary Agent", label: "prior reply", text: "review this" }],
    requiresAttachments: true,
  };
  await aliases.load();
  await aliases.saveDraft(scope, pendingDraft);
  await aliases.saveRecoveryDraft(scope, "view-recovery", { ...pendingDraft, label: "Before rewind" });

  await aliases.link("myflicker", sourcePath, replacementPath, {
    mode: "context",
    draft: { text: "Continue", images: [], quotes: [] },
  });

  const migrated = aliases.draft(rewindDraftScopeKey("myflicker", replacementPath));
  assert.deepEqual(migrated.recoveries, [{
    id: "view-recovery",
    text: "unsent correction",
    label: "Before rewind",
    images: [{ path: "/tmp/diagram.png", size: { w: 32, h: 24 }, label: "diagram.png", pending: false }],
    quotes: [{ id: "reply:prior", source: "Primary Agent", label: "prior reply", text: "review this" }],
    requiresAttachments: true,
  }]);
});

test("replacement migration retains distinct same-text recoveries and attachment requirements", async () => {
  const sourcePath = "/sessions/myflicker-source.jsonl";
  const replacementPath = "/sessions/myflicker-replacement.jsonl";
  const scope = rewindDraftScopeKey("myflicker", sourcePath);
  const aliases = store();
  const imageA = { path: "/tmp/diagram-a.png", size: { w: 40, h: 30 }, label: "diagram-a.png", pending: false };
  const imageB = { path: "/tmp/diagram-b.png", size: { w: 48, h: 36 }, label: "diagram-b.png", pending: true };
  const quoteA = { id: "reply:prior-a", source: "Primary Agent", label: "prior A", text: "review A" };
  const quoteB = { id: "run:prior-b", source: "Delegation Run", label: "prior B", text: "review B" };
  const pendingDraft = { text: "unsent correction", images: [imageA], quotes: [quoteA], requiresAttachments: true };
  await aliases.load();
  await aliases.saveDraft(scope, pendingDraft);
  await aliases.saveRecoveryDraft(scope, "different-image", { ...pendingDraft, images: [imageB] });
  await aliases.saveRecoveryDraft(scope, "different-quote", { ...pendingDraft, quotes: [quoteB] });
  await aliases.saveRecoveryDraft(scope, "different-attachment-state", { ...pendingDraft, requiresAttachments: false });
  await aliases.saveRecoveryDraft(scope, "different-route", {
    ...pendingDraft, kind: "session", provider: "claude", sessionId: "delegate-1", label: "Claude #1",
  });

  await aliases.link("myflicker", sourcePath, replacementPath, {
    mode: "context",
    draft: { text: "Continue", images: [], quotes: [] },
  });

  const recoveries = aliases.draft(rewindDraftScopeKey("myflicker", replacementPath)).recoveries;
  assert.deepEqual(recoveries.map(({ id }) => id), [
    "different-image", "different-quote", "different-attachment-state", "different-route", `rewind:${scope}`,
  ]);
  assert.deepEqual(recoveries[0].images, [imageB]);
  assert.deepEqual(recoveries[1].quotes, [quoteB]);
  assert.equal(recoveries[2].requiresAttachments, undefined);
  assert.deepEqual(recoveries[3], {
    id: "different-route",
    text: "unsent correction",
    kind: "session",
    provider: "claude",
    label: "Claude #1",
    sessionId: "delegate-1",
    images: [imageA],
    quotes: [quoteA],
    requiresAttachments: true,
  });
  assert.deepEqual(recoveries[4].images, [imageA]);
  assert.deepEqual(recoveries[4].quotes, [quoteA]);
  assert.equal(recoveries[4].requiresAttachments, true);
});

test("a later replacement keeps an older recovery when its migration ID is already used", async () => {
  const sourcePath = "/sessions/myflicker-source.jsonl";
  const replacementPath = "/sessions/myflicker-replacement.jsonl";
  const scope = rewindDraftScopeKey("myflicker", sourcePath);
  const aliases = store();
  await aliases.load();
  await aliases.saveDraft(scope, { text: "newer unsent correction" });
  await aliases.saveRecoveryDraft(scope, `rewind:${scope}`, { text: "older unsent correction" });

  await aliases.link("myflicker", sourcePath, replacementPath, {
    draft: { text: "selected turn", images: [], quotes: [] },
  });

  const recoveries = aliases.draft(rewindDraftScopeKey("myflicker", replacementPath)).recoveries;
  assert.deepEqual(recoveries.map(({ id, text }) => ({ id, text })), [
    { id: `rewind:${scope}`, text: "older unsent correction" },
    { id: `rewind:${scope}:1`, text: "newer unsent correction" },
  ]);
});

test("MyFlicker physical ID rewrites stay in their recorded project while explicit and legacy aliases still resolve", () => {
  const sourceOne = "/takumi/projects/project-one/shared-id.jsonl";
  const sourceTwo = "/takumi/projects/project-two/shared-id.jsonl";
  const replacementTwo = "/takumi/projects/project-two/replacement-id.jsonl";
  const sourceTwoRef = "/home/user/.local/state/herdr-chat/acp/myflicker/shared-id.jsonl";
  const replacementTwoRef = "/home/user/.local/state/herdr-chat/acp/myflicker/replacement-id.jsonl";
  const explicitSource = "/takumi/projects/project-one/explicit-source.jsonl";
  const explicitReplacement = "/takumi/projects/project-one/explicit-replacement.jsonl";
  const legacySource = "/takumi/projects/project-three/legacy-id.jsonl";
  const legacyReplacement = "/takumi/projects/project-three/legacy-replacement.jsonl";
  const state = {
    version: 1,
    aliases: { myflicker: { [explicitSource]: explicitReplacement } },
    drafts: {},
    rewindHistory: { myflicker: {
      [replacementTwoRef]: {
        sourcePath: sourceTwoRef,
        sourceId: "shared-id",
        replacementId: "replacement-id",
        beforeTurnId: "selected-turn",
        mode: "context",
        projectDir: "/takumi/projects/project-two",
      },
      [legacyReplacement]: {
        sourcePath: legacySource,
        sourceId: "legacy-id",
        replacementId: "legacy-replacement",
        beforeTurnId: "selected-turn",
        mode: "context",
      },
    } },
  };

  assert.equal(resolveRewindSession(state, "myflicker", sourceTwo), replacementTwo);
  assert.equal(resolveRewindSession(state, "myflicker", sourceOne), sourceOne, "same basename in another project is untouched");
  assert.equal(resolveRewindSession(state, "myflicker", explicitSource), explicitReplacement, "explicit path alias keeps its behavior");
  assert.equal(resolveRewindSession(state, "myflicker", legacySource), legacyReplacement, "old metadata without projectDir remains readable");
});

test("rewind image markers are provider-specific and keep the Codex default signature", () => {
  assert.equal(rewindImageMarker("claude"), "\u0000herdr-loom:claude-rewind:image:v1");
  assert.equal(rewindImageMarker("pi"), "\u0000herdr-loom:pi-rewind:image:v1");
  assert.deepEqual(cleanRewindPointText(`look\n${rewindImageMarker("claude")}`, "claude"), {
    text: "look",
    requiresAttachments: true,
  });
  assert.deepEqual(cleanRewindPointText(`look\n${rewindImageMarker()}`), {
    text: "look",
    requiresAttachments: true,
  });
  const [row] = rewindPointRows([{ id: "p", text: `fix\n${rewindImageMarker("pi")}` }], "pi");
  assert.equal(row.text, "fix");
  assert.equal(row.requiresAttachments, true);
  assert.equal(rewindPreview(row, "pi").text, "fix");
});

test("rewind timestamps are parsed only from the optional ref prefix", () => {
  assert.equal(rewindPointTimestampMs("33333333-3333-4333-8333-333333333333:1798553702123~native-id"), 1798553702123);
  assert.equal(rewindPointTimestampMs("33333333-3333-4333-8333-333333333333~native-id"), null);
  assert.equal(rewindPointTimestampMs("ref:not-a-time~native-id"), null);
  assert.equal(rewindPointTimestampMs("ref:999999999999999999999~native-id"), null);
});

test("Claude client control strings differ from Codex only in the provider token", () => {
  assert.equal(CLAUDE_REWIND_LIST_CONTROL, "\u0000herdr-loom:claude-rewind:list:v1");
  assert.equal(CLAUDE_REWIND_CONTROL_PREFIX, "\u0000herdr-loom:claude-rewind:apply:v1:");
});

test("all alias writes rebuild their operation from the latest state after a CAS conflict", async () => {
  const externalAlias = { sourcePath: "/other/source.jsonl", replacementPath: "/other/replacement.jsonl" };
  const cases = [
    {
      name: "saveDraft",
      initial: { version: 1, aliases: {}, drafts: {}, rewindHistory: {} },
      run: (aliases) => aliases.saveDraft("chat-1", { text: "corrected prompt" }),
      check: (aliases) => assert.equal(aliases.draft("chat-1").text, "corrected prompt"),
    },
    {
      name: "saveRecoveryDraft",
      initial: { version: 1, aliases: {}, drafts: {}, rewindHistory: {} },
      run: (aliases) => aliases.saveRecoveryDraft("chat-1", "recovery-1", { text: "unsent prompt" }),
      check: (aliases) => assert.equal(aliases.draft("chat-1").recoveries[0].text, "unsent prompt"),
    },
    {
      name: "removeRecoveryDraft",
      initial: { version: 1, aliases: {}, drafts: {
        "chat-1": { text: "active", images: [], quotes: [], recoveries: [{ id: "recovery-1", text: "old" }] },
      }, rewindHistory: {} },
      run: (aliases) => aliases.removeRecoveryDraft("chat-1", "recovery-1"),
      check: (aliases) => assert.deepEqual(aliases.draft("chat-1").recoveries, []),
    },
    {
      name: "link",
      initial: { version: 1, aliases: {}, drafts: {}, rewindHistory: {} },
      run: (aliases, onCommit) => aliases.link("codex", "/session/source.jsonl", "/session/replacement.jsonl", null, onCommit),
      check: (aliases) => assert.equal(aliases.resolve("codex", "/session/source.jsonl"), "/session/replacement.jsonl"),
    },
  ];

  for (const operation of cases) {
    const files = new Map([["/state/rewind-session-aliases.json", JSON.stringify(operation.initial)]]);
    const aliases = new RewindSessionAliases({
      path: "/state/rewind-session-aliases.json",
      io: {
        async readFile(path) { return files.get(path) ?? null; },
        async write(path, text, expected) {
          if ((files.get(path) ?? null) !== expected) throw Object.assign(new Error("stale alias snapshot"), { conflict: true });
          files.set(path, text);
        },
      },
    });
    await aliases.load();
    files.set("/state/rewind-session-aliases.json", JSON.stringify({
      ...operation.initial,
      aliases: { other: { [externalAlias.sourcePath]: externalAlias.replacementPath } },
    }));

    let commitCount = 0;
    const result = await operation.run(aliases, () => { commitCount++; });
    assert.equal(aliases.resolve("other", externalAlias.sourcePath), externalAlias.replacementPath,
      `${operation.name} retains a concurrent alias after retry`);
    operation.check(aliases);
    if (operation.name === "link") assert.equal(result, "/session/replacement.jsonl");
    assert.equal(commitCount, operation.name === "link" ? 1 : 0, `${operation.name} commits once`);
  }
});

test("alias writes preserve no-op results, propagate other failures, and stop after five CAS conflicts", async () => {
  let writes = 0;
  const failure = new Error("disk unavailable");
  const aliases = new RewindSessionAliases({
    path: "/state/rewind-session-aliases.json",
    io: {
      async readFile() { return null; },
      async write() { writes++; throw failure; },
    },
  });
  assert.equal(await aliases.saveDraft("", { text: "ignored" }), false);
  assert.equal(await aliases.saveRecoveryDraft("chat-1", "", { text: "ignored" }), false);
  assert.equal(await aliases.removeRecoveryDraft("chat-1", "missing"), false);
  assert.equal(writes, 0, "no-op operations do not write");
  await assert.rejects(aliases.saveDraft("chat-1", { text: "draft" }), (error) => error === failure);
  assert.equal(writes, 1, "a non-conflict failure is not retried");

  let conflictWrites = 0;
  const conflict = Object.assign(new Error("snapshot kept changing"), { code: "ESTALE" });
  const conflictedAliases = new RewindSessionAliases({
    path: "/state/rewind-session-aliases.json",
    io: {
      async readFile() { return null; },
      async write() { conflictWrites++; throw conflict; },
    },
  });
  await assert.rejects(conflictedAliases.saveDraft("chat-1", { text: "draft" }), (error) => error === conflict);
  assert.equal(conflictWrites, 5, "the shared retry budget remains five writes");
});
