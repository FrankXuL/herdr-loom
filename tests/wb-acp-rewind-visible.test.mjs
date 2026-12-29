import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { rewindContextPreview } from "../mods/chat/rewind.js";
import { listSessions, previewSession } from "../mods/wb-history/history-cli.mjs";
import { indexSessions, searchSessions } from "../mods/wb-search/indexer.mjs";
import { myflickerProjectSlug } from "../runtime/providers/history-paths.mjs";

const jsonl = (...rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

function varint(value) {
  const bytes = [];
  let number = BigInt(value);
  while (number > 0x7fn) {
    bytes.push(Number(number & 0x7fn) | 0x80);
    number >>= 7n;
  }
  bytes.push(Number(number));
  return Buffer.from(bytes);
}

function protoBytes(number, value) {
  const payload = Buffer.from(value);
  return Buffer.concat([varint((number << 3) | 2), varint(payload.length), payload]);
}

function agyWorkspaceBlob(cwd) {
  return protoBytes(1, protoBytes(1, pathToFileURL(cwd).href));
}

function agyDatabaseStep(type, text) {
  return type === 14 ? protoBytes(19, protoBytes(2, text)) : protoBytes(20, protoBytes(1, text));
}

async function writeAliases(appHome, value) {
  const file = path.join(appHome, "data", "herdr-chat", "rewind-session-aliases.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, ...value }));
}

test("MyFlicker context rewind exposes one clean latest history through old ACP refs and nested JSONL", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-acp-visible-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-acp-visible-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const configHome = path.join(home, "takumi");
  const project = path.join(configHome, ".myflicker", "projects", myflickerProjectSlug(normalizedCwd));
  const sourceId = "11111111222233334444555555555555";
  const replacementId = "aaaaaaaaBBBBccccDDDDeeeeFFFFFFFF";
  const sourceRef = path.join(home, ".local", "state", "herdr-chat", "acp", "myflicker", `${encodeURIComponent(sourceId)}.jsonl`);
  const replacementRef = path.join(home, ".local", "state", "herdr-chat", "acp", "myflicker", `${encodeURIComponent(replacementId)}.jsonl`);
  const sourcePath = path.join(project, `${sourceId}.jsonl`);
  const replacementPath = path.join(project, `${replacementId}.jsonl`);
  await mkdir(project, { recursive: true });

  await writeFile(sourcePath, jsonl(
    { type: "session", cwd: normalizedCwd },
    { type: "custom-title", customTitle: "REMOVED_TITLE_SECRET" },
    { type: "message", role: "user", text: "KEPT_USER_ONE" },
    { type: "message", role: "assistant", text: "KEPT_REPLY_ONE" },
    { type: "message", role: "user", text: "REJECTED_FULL_COPY_SECRET" },
    { type: "message", role: "assistant", text: "REMOVED_REPLY_SECRET" },
  ));
  const prefix = [
    { id: "stable-one", text: "KEPT_USER_ONE", reply: "KEPT_REPLY_ONE" },
  ];
  const metadata = {
    sourcePath: sourceRef,
    sourceId,
    replacementId,
    mode: "context",
    cwd: normalizedCwd,
    pending: true,
    prefix,
  };
  const aliases = { myflicker: { [sourceRef]: replacementRef } };
  const rewindHistory = { myflicker: { [replacementRef]: metadata } };
  await writeFile(replacementPath, jsonl(
    { type: "session", cwd: normalizedCwd },
    { type: "custom-title", customTitle: "REMOVED_TITLE_SECRET" },
  ));
  const options = { appHome, home, env: { TAKUMI_CONFIG_HOME: configHome } };
  await indexSessions(options);
  assert.equal((await searchSessions({ ...options, query: "REJECTED_FULL_COPY_SECRET" })).length, 1);
  assert.equal((await searchSessions({ ...options, query: "REMOVED_TITLE_SECRET" })).length, 2);
  await writeAliases(appHome, { aliases, rewindHistory, drafts: { myflicker: { [replacementRef]: { text: "DRAFT_SECRET" } } } });

  const listed = await listSessions({ ...options, cwd, provider: "myflicker" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionRef, replacementRef);
  assert.equal(listed[0].firstMessage, "KEPT_USER_ONE");
  assert.equal(listed[0].title, null);
  assert.deepEqual((await previewSession({ ...options, provider: "myflicker", ref: sourceRef })).turns, [
    { role: "user", text: "KEPT_USER_ONE" },
    { role: "assistant", text: "KEPT_REPLY_ONE" },
  ]);
  assert.deepEqual((await previewSession({ ...options, provider: "myflicker", ref: sourcePath })).turns, [
    { role: "user", text: "KEPT_USER_ONE" },
    { role: "assistant", text: "KEPT_REPLY_ONE" },
  ], "a saved physical MyFlicker path resolves the same metadata projection");

  await indexSessions(options);
  for (const secret of ["REJECTED_FULL_COPY_SECRET", "REMOVED_REPLY_SECRET", "REMOVED_TITLE_SECRET", "DRAFT_SECRET"]) {
    assert.deepEqual(await searchSessions({ ...options, query: secret }), [], `removed ${secret} stays out of full-text search`);
  }
  const kept = await searchSessions({ ...options, query: "KEPT_REPLY_ONE" });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].sessionRef, replacementRef);

  const reference = rewindContextPreview(prefix).reference;
  await writeFile(replacementPath, jsonl(
    { type: "session", cwd: normalizedCwd },
    { type: "custom-title", customTitle: "REMOVED_TITLE_SECRET" },
    { type: "message", role: "user", text: `CORRECTION_BODY\n\n${reference}` },
    { type: "message", role: "assistant", text: "CORRECTION_REPLY" },
  ));
  const visibleAfterSend = await previewSession({ ...options, provider: "myflicker", ref: sourceRef });
  assert.deepEqual(visibleAfterSend.turns, [
    { role: "user", text: "KEPT_USER_ONE" },
    { role: "assistant", text: "KEPT_REPLY_ONE" },
    { role: "user", text: "CORRECTION_BODY" },
    { role: "assistant", text: "CORRECTION_REPLY" },
  ]);
  await indexSessions(options);
  const correction = await searchSessions({ ...options, query: "CORRECTION_BODY" });
  assert.equal(correction.length, 1);
  assert.equal(correction[0].sessionRef, replacementRef);
  assert.equal((await searchSessions({ ...options, query: "REMOVED_TITLE_SECRET" })).length, 0);
});

test("Agy exact rewind reads the verified native database transcript and hides the old session", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-acp-agy-visible-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-acp-agy-visible-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));
  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const geminiRoot = path.join(home, ".gemini");
  const profile = path.join(geminiRoot, "antigravity-cli");
  const sourceId = "11111111-2222-3333-4444-555555555555";
  const replacementId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const sourceRef = path.join(profile, "conversations", `${sourceId}.db`);
  const replacementRef = path.join(profile, "conversations", `${replacementId}.db`);
  const sourceTranscript = path.join(profile, "brain", sourceId, ".system_generated", "logs", "transcript_full.jsonl");
  const replacementTranscript = path.join(profile, "brain", replacementId, ".system_generated", "logs", "transcript_full.jsonl");
  await Promise.all([sourceRef, replacementRef, sourceTranscript, replacementTranscript].map((file) => mkdir(path.dirname(file), { recursive: true })));
  await Promise.all([sourceRef, replacementRef].map((file) => writeFile(file, "SQLite format 3\0fixture")));
  await writeFile(path.join(profile, "history.jsonl"), jsonl(
    { conversationId: sourceId, workspace: normalizedCwd, display: "REMOVED_AGY_TITLE" },
    { conversationId: replacementId, workspace: normalizedCwd, display: "REMOVED_AGY_TITLE" },
  ));
  await writeFile(sourceTranscript, jsonl(
    { type: "USER_INPUT", content: "REMOVED_AGY_PROMPT" },
    { type: "PLANNER_RESPONSE", content: "REMOVED_AGY_REPLY" },
  ));
  await writeFile(replacementTranscript, jsonl(
    { type: "USER_INPUT", content: "KEPT_AGY_PROMPT" },
    { type: "PLANNER_RESPONSE", content: "KEPT_AGY_REPLY" },
  ));
  const options = {
    appHome,
    home,
    env: { GEMINI_HOME: geminiRoot },
    runCommand: async () => ({ code: 1, stdout: "", stderr: "offline fixture" }),
  };
  await indexSessions(options);
  assert.equal((await searchSessions({ ...options, query: "REMOVED_AGY_PROMPT" })).length, 1);
  assert.equal((await searchSessions({ ...options, query: "REMOVED_AGY_TITLE" })).length, 2);
  await writeAliases(appHome, {
    aliases: { agy: { [sourceRef]: replacementRef } },
    rewindHistory: { agy: { [replacementRef]: {
      sourcePath: sourceRef,
      sourceId,
      beforeTurnId: "verified-cutpoint",
      replacementId,
      mode: "exact",
      cwd: normalizedCwd,
      pending: false,
    } } },
  });

  const listed = await listSessions({ ...options, cwd, provider: "agy" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionRef, replacementRef);
  assert.equal(listed[0].id, replacementId);
  assert.equal(listed[0].title, null);
  assert.equal(listed[0].firstMessage, "KEPT_AGY_PROMPT");
  assert.deepEqual((await previewSession({ ...options, provider: "agy", ref: sourceRef })).turns, [
    { role: "user", text: "KEPT_AGY_PROMPT" },
    { role: "assistant", text: "KEPT_AGY_REPLY" },
  ]);

  await indexSessions(options);
  for (const secret of ["REMOVED_AGY_PROMPT", "REMOVED_AGY_REPLY", "REMOVED_AGY_TITLE"]) {
    assert.deepEqual(await searchSessions({ ...options, query: secret }), [], `removed ${secret} stays out of Agy search`);
  }
  const kept = await searchSessions({ ...options, query: "KEPT_AGY_REPLY" });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].sessionRef, replacementRef);
});

test("Agy exact rewind prefers the complete native database over a correction-only transcript", async (t) => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite?.DatabaseSync) {
    t.skip("node:sqlite is unavailable; Agy transcript tests cover the local fallback");
    return;
  }
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-acp-agy-exact-db-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-acp-agy-exact-db-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));
  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const geminiRoot = path.join(home, ".gemini");
  const profile = path.join(geminiRoot, "antigravity-cli");
  const sourceId = "11111111-2222-3333-4444-555555555555";
  const replacementId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const sourceRef = path.join(profile, "conversations", `${sourceId}.db`);
  const replacementRef = path.join(profile, "conversations", `${replacementId}.db`);
  const replacementTranscript = path.join(profile, "brain", replacementId, ".system_generated", "logs", "transcript_full.jsonl");
  await Promise.all([sourceRef, replacementRef, replacementTranscript].map((file) => mkdir(path.dirname(file), { recursive: true })));
  const writeDatabase = (file, turns) => {
    const database = new sqlite.DatabaseSync(file);
    database.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB); CREATE TABLE trajectory_metadata_blob (data BLOB)");
    database.prepare("INSERT INTO trajectory_metadata_blob VALUES (?)").run(agyWorkspaceBlob(normalizedCwd));
    const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
    turns.forEach((turn, index) => insert.run(index, turn.role === "user" ? 14 : 15,
      agyDatabaseStep(turn.role === "user" ? 14 : 15,
        turn.role === "user" ? `<USER_REQUEST>${turn.text}</USER_REQUEST>` : turn.text)));
    database.close();
  };
  const oldTurns = Array.from({ length: 6 }, (_, index) => [
    { role: "user", text: `SOURCE_ONLY_USER_${index + 1}` },
    { role: "assistant", text: `SOURCE_ONLY_REPLY_${index + 1}` },
  ]).flat();
  const retainedTurns = [
    { role: "user", text: "DB_PREFIX_USER_1" },
    { role: "assistant", text: "DB_PREFIX_REPLY_1" },
    { role: "user", text: "DB_PREFIX_USER_2" },
    { role: "assistant", text: "DB_PREFIX_REPLY_2" },
    { role: "user", text: "DB_PREFIX_USER_3" },
    { role: "assistant", text: "DB_PREFIX_REPLY_3" },
    { role: "user", text: "CORRECTION_BODY" },
    { role: "assistant", text: "CORRECTED_REPLY" },
  ];
  writeDatabase(sourceRef, oldTurns);
  writeDatabase(replacementRef, retainedTurns);
  await writeFile(replacementTranscript, jsonl(
    { type: "USER_INPUT", content: "CORRECTION_BODY" },
    { type: "PLANNER_RESPONSE", content: "CORRECTED_REPLY" },
  ));
  await writeFile(path.join(profile, "history.jsonl"), jsonl(
    { conversationId: sourceId, workspace: normalizedCwd, display: "SOURCE_ONLY_TITLE" },
    { conversationId: replacementId, workspace: normalizedCwd, display: "STALE_REPLACEMENT_TITLE" },
  ));
  const prefix = [1, 2, 3].map((number) => ({
    id: `stable-${number}`,
    text: `DB_PREFIX_USER_${number}`,
    reply: `DB_PREFIX_REPLY_${number}`,
  }));
  const options = {
    appHome,
    home,
    env: { GEMINI_HOME: geminiRoot },
    runCommand: async () => ({ code: 1, stdout: "", stderr: "offline fixture" }),
  };
  await indexSessions(options);
  await writeAliases(appHome, {
    aliases: { agy: { [sourceRef]: replacementRef } },
    rewindHistory: { agy: { [replacementRef]: {
      sourcePath: sourceRef,
      sourceId,
      replacementId,
      mode: "exact",
      pending: false,
      cwd: normalizedCwd,
      prefix,
    } } },
  });

  const listed = await listSessions({ ...options, cwd, provider: "agy" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionRef, replacementRef);
  assert.equal(listed[0].title, null);
  assert.equal(listed[0].firstMessage, "DB_PREFIX_USER_1");
  assert.equal(listed[0].messageCount, 8);
  assert.deepEqual((await previewSession({ ...options, provider: "agy", ref: sourceRef, turns: 30 })).turns, retainedTurns);
  assert.deepEqual((await previewSession({ ...options, provider: "agy", ref: replacementRef, turns: 30 })).turns, retainedTurns);

  await indexSessions(options);
  assert.deepEqual(await searchSessions({ ...options, query: "SOURCE_ONLY_USER_6" }), []);
  const prefixSearch = await searchSessions({ ...options, query: "DB_PREFIX_REPLY_1" });
  assert.equal(prefixSearch.length, 1);
  assert.equal(prefixSearch[0].sessionRef, replacementRef);
  const correctionSearch = await searchSessions({ ...options, query: "CORRECTION_BODY" });
  assert.equal(correctionSearch.length, 1);
  assert.equal(correctionSearch[0].sessionRef, replacementRef);
});

test("Agy context rebuild projects its complete prefix over native SQLite history and strips the one-shot reference", async (t) => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite?.DatabaseSync) {
    t.skip("node:sqlite is unavailable; Agy transcript tests cover the local fallback");
    return;
  }
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-acp-agy-db-visible-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-acp-agy-db-visible-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));
  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const geminiRoot = path.join(home, ".gemini");
  const profile = path.join(geminiRoot, "antigravity-cli");
  const sourceId = "11111111-2222-3333-4444-555555555555";
  const replacementId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const sourceRef = path.join(profile, "conversations", `${sourceId}.db`);
  const replacementRef = path.join(profile, "conversations", `${replacementId}.db`);
  await mkdir(path.dirname(sourceRef), { recursive: true });
  const prefix = [
    { id: "prefix-1", text: "KEPT_AGY_PREFIX_USER", reply: "KEPT_AGY_PREFIX_REPLY" },
  ];
  const reference = rewindContextPreview(prefix).reference;
  const writeDatabase = (file, turns) => {
    const database = new sqlite.DatabaseSync(file);
    database.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB); CREATE TABLE trajectory_metadata_blob (data BLOB)");
    database.prepare("INSERT INTO trajectory_metadata_blob VALUES (?)").run(agyWorkspaceBlob(normalizedCwd));
    const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
    for (const [index, turn] of turns.entries()) insert.run(index, turn.role === "user" ? 14 : 15,
      agyDatabaseStep(turn.role === "user" ? 14 : 15,
        turn.role === "user" ? `<USER_REQUEST>${turn.text}</USER_REQUEST>` : turn.text));
    database.close();
  };
  writeDatabase(sourceRef, [
    { role: "user", text: "REMOVED_AGY_DB_PROMPT" },
    { role: "assistant", text: "REMOVED_AGY_DB_REPLY" },
  ]);
  writeDatabase(replacementRef, [
    { role: "user", text: `CORRECTION_BODY\n\n${reference}` },
    { role: "assistant", text: "CORRECTION_REPLY" },
  ]);
  await writeFile(path.join(profile, "history.jsonl"), jsonl(
    { conversationId: sourceId, workspace: normalizedCwd, display: "REMOVED_AGY_DB_TITLE" },
    { conversationId: replacementId, workspace: normalizedCwd, display: "REMOVED_AGY_DB_TITLE" },
  ));
  await writeAliases(appHome, {
    aliases: { agy: { [sourceRef]: replacementRef } },
    rewindHistory: { agy: { [replacementRef]: {
      sourcePath: sourceRef,
      sourceId,
      beforeTurnId: "cutpoint-2",
      replacementId,
      mode: "context",
      cwd: normalizedCwd,
      pending: false,
      prefix,
    } } },
  });
  const options = {
    appHome,
    home,
    env: { GEMINI_HOME: geminiRoot },
    runCommand: async () => ({ code: 1, stdout: "", stderr: "offline fixture" }),
  };

  const listed = await listSessions({ ...options, cwd, provider: "agy" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionRef, replacementRef);
  assert.equal(listed[0].firstMessage, "KEPT_AGY_PREFIX_USER");
  assert.equal(listed[0].title, null);
  assert.deepEqual((await previewSession({ ...options, provider: "agy", ref: sourceRef })).turns, [
    { role: "user", text: "KEPT_AGY_PREFIX_USER" },
    { role: "assistant", text: "KEPT_AGY_PREFIX_REPLY" },
    { role: "user", text: "CORRECTION_BODY" },
    { role: "assistant", text: "CORRECTION_REPLY" },
  ]);

  await indexSessions(options);
  for (const secret of ["REMOVED_AGY_DB_PROMPT", "REMOVED_AGY_DB_REPLY", "REMOVED_AGY_DB_TITLE"]) {
    assert.deepEqual(await searchSessions({ ...options, query: secret }), [], `removed ${secret} stays out of Agy database search`);
  }
  const kept = await searchSessions({ ...options, query: "KEPT_AGY_PREFIX_USER" });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].sessionRef, replacementRef);
  assert.equal((kept[0].snippet.match(/KEPT_AGY_PREFIX_USER/g) ?? []).length, 1);
});

test("MyFlicker repeated replacements resolve old refs to one latest prefix without reindexing quoted history", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-acp-chain-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-acp-chain-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));
  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const configHome = path.join(home, "takumi");
  const project = path.join(configHome, ".myflicker", "projects", myflickerProjectSlug(normalizedCwd));
  const ids = ["11111111222233334444555555555555", "aaaaaaaaBBBBccccDDDDffffFFFFFFFF", "99999999888877776666555555555555"];
  const refs = ids.map((id) => path.join(home, ".local", "state", "herdr-chat", "acp", "myflicker", `${encodeURIComponent(id)}.jsonl`));
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, `${ids[0]}.jsonl`), jsonl(
    { type: "session", cwd: normalizedCwd },
    { type: "custom-title", customTitle: "FIRST_OLD_TITLE" },
    { type: "message", role: "user", text: "FIRST_REMOVED_USER" },
    { type: "message", role: "assistant", text: "FIRST_REMOVED_REPLY" },
  ));
  const firstPrefix = [{ id: "stable-1", text: "KEPT_ONE", reply: "KEPT_REPLY_ONE" }];
  const firstReference = rewindContextPreview(firstPrefix).reference;
  await writeFile(path.join(project, `${ids[1]}.jsonl`), jsonl(
    { type: "session", cwd: normalizedCwd },
    { type: "custom-title", customTitle: "MIDDLE_OLD_TITLE" },
    { type: "message", role: "user", text: `CORRECTED_ONE_SENTENCE\n\n${firstReference}` },
    { type: "message", role: "assistant", text: "FIRST_CORRECTION_REPLY" },
  ));
  const latestPrefix = [
    ...firstPrefix,
    { id: "stable-correction-one", text: "CORRECTED_ONE_SENTENCE", reply: "FIRST_CORRECTION_REPLY" },
  ];
  const latestReference = rewindContextPreview(latestPrefix).reference;
  await writeFile(path.join(project, `${ids[2]}.jsonl`), jsonl(
    { type: "session", cwd: normalizedCwd },
    { type: "custom-title", customTitle: "FIRST_OLD_TITLE" },
    { type: "message", role: "user", text: `SECOND_CORRECTION\n\n${latestReference}` },
    { type: "message", role: "assistant", text: "SECOND_CORRECTION_REPLY" },
  ));
  const options = { appHome, home, env: { TAKUMI_CONFIG_HOME: configHome } };
  await indexSessions(options);
  await writeAliases(appHome, {
    aliases: { myflicker: { [refs[0]]: refs[2], [refs[1]]: refs[2] } },
    rewindHistory: { myflicker: {
      [refs[1]]: {
        sourcePath: refs[0], sourceId: ids[0], replacementId: ids[1], mode: "context", cwd: normalizedCwd,
        pending: false, prefix: firstPrefix,
      },
      [refs[2]]: {
        sourcePath: refs[1], sourceId: ids[1], replacementId: ids[2], mode: "context", cwd: normalizedCwd,
        pending: false, prefix: latestPrefix,
      },
    } },
  });

  const listed = await listSessions({ ...options, cwd, provider: "myflicker" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionRef, refs[2]);
  assert.deepEqual((await previewSession({ ...options, provider: "myflicker", ref: refs[0] })).turns, [
    { role: "user", text: "KEPT_ONE" },
    { role: "assistant", text: "KEPT_REPLY_ONE" },
    { role: "user", text: "CORRECTED_ONE_SENTENCE" },
    { role: "assistant", text: "FIRST_CORRECTION_REPLY" },
    { role: "user", text: "SECOND_CORRECTION" },
    { role: "assistant", text: "SECOND_CORRECTION_REPLY" },
  ]);
  await indexSessions(options);
  for (const secret of ["FIRST_REMOVED_USER", "FIRST_REMOVED_REPLY", "FIRST_OLD_TITLE", "MIDDLE_OLD_TITLE"]) {
    assert.deepEqual(await searchSessions({ ...options, query: secret }), [], `removed ${secret} stays out after replacement chain`);
  }
  const correction = await searchSessions({ ...options, query: "CORRECTED_ONE_SENTENCE" });
  assert.equal(correction.length, 1);
  assert.equal(correction[0].sessionRef, refs[2]);
  assert.equal((correction[0].snippet.match(/CORRECTED_ONE_SENTENCE/g) ?? []).length, 1);
});

test("a context rewind before the first MyFlicker turn remains as one blank latest entry", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-acp-empty-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-acp-empty-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));
  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const configHome = path.join(home, "takumi");
  const project = path.join(configHome, ".myflicker", "projects", myflickerProjectSlug(normalizedCwd));
  const sourceId = "11111111222233334444555555555555";
  const replacementId = "aaaaaaaaBBBBccccDDDDeeeeFFFFFFFF";
  const sourceRef = path.join(home, ".local", "state", "herdr-chat", "acp", "myflicker", `${sourceId}.jsonl`);
  const replacementRef = path.join(home, ".local", "state", "herdr-chat", "acp", "myflicker", `${replacementId}.jsonl`);
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, `${sourceId}.jsonl`), jsonl(
    { type: "session", cwd: normalizedCwd },
    { type: "message", role: "user", text: "BLANK_REMOVED_USER" },
  ));
  await writeFile(path.join(project, `${replacementId}.jsonl`), jsonl(
    { type: "session", cwd: normalizedCwd },
    { type: "custom-title", customTitle: "BLANK_OLD_TITLE" },
  ));
  const options = { appHome, home, env: { TAKUMI_CONFIG_HOME: configHome } };
  await indexSessions(options);
  assert.equal((await searchSessions({ ...options, query: "BLANK_REMOVED_USER" })).length, 1);
  await writeAliases(appHome, {
    aliases: { myflicker: { [sourceRef]: replacementRef } },
    rewindHistory: { myflicker: { [replacementRef]: {
      sourcePath: sourceRef,
      sourceId,
      replacementId,
      mode: "context",
      cwd: normalizedCwd,
      pending: true,
      prefix: [],
    } } },
  });
  const listed = await listSessions({ ...options, cwd, provider: "myflicker" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionRef, replacementRef);
  assert.equal(listed[0].title, null);
  assert.equal(listed[0].firstMessage, "");
  assert.equal(listed[0].messageCount, 0);
  assert.deepEqual((await previewSession({ ...options, provider: "myflicker", ref: sourceRef })).turns, []);

  await indexSessions(options);
  assert.deepEqual(await searchSessions({ ...options, query: "BLANK_REMOVED_USER" }), []);
  assert.deepEqual(await searchSessions({ ...options, query: "BLANK_OLD_TITLE" }), []);
  const all = await searchSessions({ ...options, query: "" });
  assert.equal(all.length, 1);
  assert.equal(all[0].sessionRef, replacementRef);
});

test("MyFlicker same-ID copy in another project keeps its normal search row and preview", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-acp-collision-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-acp-collision-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));
  const sourceCwd = path.join(home, "source-project");
  const otherCwd = path.join(home, "other-project");
  await Promise.all([mkdir(sourceCwd), mkdir(otherCwd)]);
  const normalizedSourceCwd = await realpath(sourceCwd);
  const normalizedOtherCwd = await realpath(otherCwd);
  const configHome = path.join(home, "takumi");
  const projectRoot = path.join(configHome, ".myflicker", "projects");
  const sourceProject = path.join(projectRoot, myflickerProjectSlug(normalizedSourceCwd));
  const otherProject = path.join(projectRoot, myflickerProjectSlug(normalizedOtherCwd));
  const sourceId = "11111111222233334444555555555555";
  const replacementId = "aaaaaaaaBBBBccccDDDDeeeeFFFFFFFF";
  const sourceRef = path.join(home, ".local", "state", "herdr-chat", "acp", "myflicker", `${sourceId}.jsonl`);
  const replacementRef = path.join(home, ".local", "state", "herdr-chat", "acp", "myflicker", `${replacementId}.jsonl`);
  const sourcePath = path.join(sourceProject, `${sourceId}.jsonl`);
  const otherCopyPath = path.join(otherProject, `${sourceId}.jsonl`);
  const replacementPath = path.join(sourceProject, `${replacementId}.jsonl`);
  await Promise.all([sourceProject, otherProject].map((directory) => mkdir(directory, { recursive: true })));
  await writeFile(sourcePath, jsonl(
    { type: "session", cwd: normalizedSourceCwd },
    { type: "message", role: "user", text: "REMOVED_SOURCE_ONLY" },
  ));
  await writeFile(otherCopyPath, jsonl(
    { type: "custom-title", customTitle: "OTHER_PROJECT_TITLE" },
    { type: "message", role: "user", text: "OTHER_PROJECT_COPY_BODY" },
    { type: "message", role: "assistant", text: "OTHER_PROJECT_COPY_REPLY" },
  ));
  await writeFile(replacementPath, jsonl(
    { type: "session", cwd: normalizedSourceCwd },
    { type: "message", role: "user", text: "LATEST_REPLACEMENT_BODY" },
    { type: "message", role: "assistant", text: "LATEST_REPLACEMENT_REPLY" },
  ));
  await writeAliases(appHome, {
    aliases: { myflicker: { [sourceRef]: replacementRef } },
    rewindHistory: { myflicker: { [replacementRef]: {
      sourcePath: sourceRef,
      sourceId,
      replacementId,
      mode: "context",
      cwd: normalizedSourceCwd,
      prefix: [{ id: "stable-prefix", text: "KEPT_PREFIX_BODY", reply: "KEPT_PREFIX_REPLY" }],
    } } },
  });
  const options = { appHome, home, env: { TAKUMI_CONFIG_HOME: configHome } };

  await indexSessions(options);
  const sourceSearch = await searchSessions({ ...options, cwd: sourceCwd, query: "REMOVED_SOURCE_ONLY" });
  assert.deepEqual(sourceSearch, []);
  const copySearch = await searchSessions({ ...options, query: "OTHER_PROJECT_COPY_BODY" });
  assert.equal(copySearch.length, 1);
  assert.equal(copySearch[0].sessionRef, otherCopyPath);
  assert.equal(copySearch[0].title, "OTHER_PROJECT_TITLE");

  const sourceList = await listSessions({ ...options, cwd: sourceCwd, provider: "myflicker" });
  assert.equal(sourceList.length, 1);
  assert.equal(sourceList[0].sessionRef, replacementRef);
  const otherList = await listSessions({ ...options, cwd: otherCwd, provider: "myflicker" });
  assert.equal(otherList.length, 1);
  assert.equal(otherList[0].sessionRef, otherCopyPath);
  assert.equal(otherList[0].title, "OTHER_PROJECT_TITLE");

  const oldEntryPreview = await previewSession({ ...options, provider: "myflicker", ref: otherCopyPath });
  assert.deepEqual(oldEntryPreview.turns, [
    { role: "user", text: "OTHER_PROJECT_COPY_BODY" },
    { role: "assistant", text: "OTHER_PROJECT_COPY_REPLY" },
  ]);
});

test("MyFlicker pending restart hides source rows when transcript and lock omit cwd", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-acp-no-cwd-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-acp-no-cwd-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));
  const cwd = path.join(home, "synthetic-workspace");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const configHome = path.join(home, "myflicker");
  const project = path.join(configHome, ".myflicker", "projects", myflickerProjectSlug(normalizedCwd));
  await mkdir(project, { recursive: true });
  const sourceId = "c9ae4cccceb6a570565d782421a65d2f";
  const replacementId = "eea8a6cdf3b25e1d154130b2f65c7158";
  const sourceRef = path.join(home, ".local", "state", "herdr-chat", "acp", "myflicker", `${sourceId}.jsonl`);
  const replacementRef = path.join(home, ".local", "state", "herdr-chat", "acp", "myflicker", `${replacementId}.jsonl`);
  const sourcePath = path.join(project, `${sourceId}.jsonl`);
  const replacementPath = path.join(project, `${replacementId}.jsonl`);
  const rounds = Array.from({ length: 6 }, (_, index) => [
    { type: "message", role: "user", text: `SOURCE_USER_${index + 1}` },
    { type: "message", role: "assistant", text: `SOURCE_REPLY_${index + 1}` },
  ]).flat();
  const prefix = rounds.slice(0, 6).filter((row) => row.role === "user").map((row, index) => ({
    id: `stable-${index + 1}`,
    text: row.text,
    reply: rounds[index * 2 + 1].text,
  }));
  await writeFile(sourcePath, jsonl({ type: "config", config: {} }, ...rounds));
  await writeFile(replacementPath, jsonl({ type: "config", config: {} }, { type: "session-favorite", favorite: false }));
  const options = { appHome, home, env: { TAKUMI_CONFIG_HOME: configHome } };
  await writeAliases(appHome, {
    aliases: { myflicker: { [sourceRef]: replacementRef } },
    rewindHistory: { myflicker: { [replacementRef]: {
      sourcePath: sourceRef,
      sourceId,
      replacementId,
      mode: "context",
      pending: true,
      cwd: normalizedCwd,
      prefix,
    } } },
  });

  await indexSessions(options);
  assert.deepEqual(await searchSessions({ ...options, query: "SOURCE_USER_6" }), []);
  const prefixSearch = await searchSessions({ ...options, query: "SOURCE_USER_1" });
  assert.equal(prefixSearch.length, 1);
  assert.equal(prefixSearch[0].sessionRef, replacementRef);

  const listed = await listSessions({ ...options, cwd, provider: "myflicker" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionRef, replacementRef);
  assert.equal(listed[0].messageCount, 6);
  const oldEntryPreview = await previewSession({ ...options, provider: "myflicker", ref: sourcePath, turns: 30 });
  assert.equal(oldEntryPreview.turns.length, 6);
  assert.equal(oldEntryPreview.turns[0].text, "SOURCE_USER_1");

  await writeFile(replacementPath, jsonl(
    { type: "config", config: {} },
    { type: "message", role: "user", text: "CORRECTION_BODY" },
    { type: "message", role: "assistant", text: "CORRECTED_REPLY" },
  ));
  const corrected = await listSessions({ ...options, cwd, provider: "myflicker" });
  assert.equal(corrected.length, 1);
  assert.equal(corrected[0].messageCount, 8);
  const correctedPreview = await previewSession({ ...options, provider: "myflicker", ref: sourcePath, turns: 30 });
  assert.equal(correctedPreview.turns.length, 8);

  await writeFile(replacementPath, jsonl(
    { type: "config", config: {} },
    { type: "message", role: "user", text: "CORRECTION_BODY" },
    { type: "message", role: "assistant", text: "CORRECTED_REPLY" },
    { type: "message", role: "user", text: "FOLLOW_UP_BODY" },
    { type: "message", role: "assistant", text: "FOLLOW_UP_REPLY" },
  ));
  const followedUp = await listSessions({ ...options, cwd, provider: "myflicker" });
  assert.equal(followedUp.length, 1);
  assert.equal(followedUp[0].messageCount, 10);
  const followUpPreview = await previewSession({ ...options, provider: "myflicker", ref: sourcePath, turns: 30 });
  assert.equal(followUpPreview.turns.length, 10);
});
