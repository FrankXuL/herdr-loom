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
