import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { listSessions, previewSession } from "../mods/wb-history/history-cli.mjs";
import { searchSessions } from "../mods/wb-search/indexer.mjs";

const jsonl = (...rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

test("pending Claude rewind history, old-entry preview, and search expose only the retained parentUuid prefix", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-claude-rewind-history-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-claude-rewind-history-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const project = path.join(home, ".claude", "projects", normalizedCwd.replace(/[^A-Za-z0-9]/g, "-"));
  const sourceId = "17171717-1717-4717-8717-171717171717";
  const replacementId = "39393939-3939-4939-8939-393939393939";
  const sourcePath = path.join(project, `${sourceId}.jsonl`);
  const replacementPath = path.join(project, `${replacementId}.jsonl`);
  await mkdir(project, { recursive: true });

  const user = (uuid, parentUuid, text) => ({
    type: "user", uuid, parentUuid, sessionId: sourceId, cwd: normalizedCwd, isSidechain: false,
    message: { role: "user", content: text },
  });
  const assistant = (uuid, parentUuid, text) => ({
    type: "assistant", uuid, parentUuid, sessionId: sourceId, cwd: normalizedCwd, isSidechain: false,
    message: { id: `msg_${uuid}`, role: "assistant", content: [{ type: "text", text }] },
  });

  await writeFile(sourcePath, jsonl(
    user("c6892cea-68ca-4208-a660-5c31bfd29cb6", null, "USER_R1"),
    { type: "attachment", uuid: "710d1059-1283-4cc0-8a79-f339a472e6f8", parentUuid: "c6892cea-68ca-4208-a660-5c31bfd29cb6", sessionId: sourceId, cwd: normalizedCwd, isSidechain: false },
    { type: "attachment", uuid: "ee018d7d-3cc1-4d80-a72d-7e47ce92d066", parentUuid: "710d1059-1283-4cc0-8a79-f339a472e6f8", sessionId: sourceId, cwd: normalizedCwd, isSidechain: false },
    { type: "attachment", uuid: "6f1561f9-365e-4393-bfac-8a2c74068038", parentUuid: "ee018d7d-3cc1-4d80-a72d-7e47ce92d066", sessionId: sourceId, cwd: normalizedCwd, isSidechain: false },
    assistant("9a7cd411-769d-490e-a387-a4bd792d8f52", "6f1561f9-365e-4393-bfac-8a2c74068038", "ASSISTANT_R1"),
    user("72788534-8643-4e67-8aa8-ead69fefae2a", "9a7cd411-769d-490e-a387-a4bd792d8f52", "USER_R2"),
    assistant("eff54358-8e70-4288-bcf8-5f50610108a8", "72788534-8643-4e67-8aa8-ead69fefae2a", "ASSISTANT_R2"),
    user("d05631f9-489b-469b-855f-deece45ccd59", "eff54358-8e70-4288-bcf8-5f50610108a8", "USER_R3"),
    assistant("aae95f9a-942d-4d7d-8555-649e1b443538", "d05631f9-489b-469b-855f-deece45ccd59", "ASSISTANT_R3"),
    assistant("b56f8f47-08c9-4e60-a170-43f697c6b73a", "eff54358-8e70-4288-bcf8-5f50610108a8", "NON_CURRENT_BRANCH"),
    user("7a378058-602d-499c-8a3a-d938ed9c52c2", "aae95f9a-942d-4d7d-8555-649e1b443538", "REMOVED_USER_R4"),
    assistant("42fac0e2-86a2-4073-8dff-4cb71af28aac", "7a378058-602d-499c-8a3a-d938ed9c52c2", "REMOVED_ASSISTANT_R4"),
    user("126eb562-116b-44f6-96a4-8035561359c1", "42fac0e2-86a2-4073-8dff-4cb71af28aac", "REMOVED_USER_R5"),
    assistant("b3d4ebb7-2657-4b3c-9893-2d5908a53cc0", "126eb562-116b-44f6-96a4-8035561359c1", "REMOVED_ASSISTANT_R5"),
    user("023a2a71-74ad-4388-b836-34a710c20e7c", "b3d4ebb7-2657-4b3c-9893-2d5908a53cc0", "REMOVED_USER_R6"),
    assistant("56545dab-95d6-4356-9ac4-876e806dac8a", "023a2a71-74ad-4388-b836-34a710c20e7c", "REMOVED_ASSISTANT_R6"),
    { ...user("b678921f-10c4-4a82-9ad7-3ebcb837ccf1", "56545dab-95d6-4356-9ac4-876e806dac8a", "SIDECHAIN_SECRET"), isSidechain: true },
    { type: "custom-title", sessionId: sourceId, customTitle: "REMOVED_TITLE_SECRET" },
  ));
  await utimes(sourcePath, 1_900_000_000, 1_900_000_000);

  assert.equal((await searchSessions({ appHome, home, env: {}, query: "REMOVED_USER_R4" })).length, 1);
  await mkdir(path.join(appHome, "data", "herdr-chat"), { recursive: true });
  await writeFile(path.join(appHome, "data", "herdr-chat", "rewind-session-aliases.json"), JSON.stringify({
    version: 1,
    aliases: { claude: { [sourcePath]: replacementPath } },
    rewindHistory: { claude: { [replacementPath]: {
      sourcePath,
      beforeTurnId: "7a378058-602d-499c-8a3a-d938ed9c52c2",
      sourceId,
      beforeAssistantId: "aae95f9a-942d-4d7d-8555-649e1b443538",
      replacementId,
      pending: true,
    } } },
  }));

  const sessions = await listSessions({ cwd, provider: "claude", home, appHome, env: {} });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionRef, replacementPath);
  assert.equal(sessions[0].id, replacementId);
  assert.equal(sessions[0].title, null);
  assert.equal(sessions[0].firstMessage, "USER_R1");
  assert.equal(sessions[0].messageCount, 6);
  assert.equal(sessions[0].updatedAt, 0, "the missing replacement must use the retained prefix timestamp, not the old file mtime");

  assert.deepEqual((await previewSession({ provider: "claude", ref: sourcePath, home, appHome, env: {} })).turns, [
    { role: "user", text: "USER_R1" },
    { role: "assistant", text: "ASSISTANT_R1" },
    { role: "user", text: "USER_R2" },
    { role: "assistant", text: "ASSISTANT_R2" },
    { role: "user", text: "USER_R3" },
    { role: "assistant", text: "ASSISTANT_R3" },
  ]);

  assert.deepEqual(await searchSessions({ appHome, home, env: {}, query: "REMOVED_USER_R4" }), []);
  const retainedSearch = await searchSessions({ appHome, home, env: {}, query: "ASSISTANT_R3" });
  assert.equal(retainedSearch.length, 1);
  assert.equal(retainedSearch[0].sessionRef, replacementPath);

  const sourceRows = (await readFile(sourcePath, "utf8")).trim().split(/\r?\n/u).map((row) => JSON.parse(row));
  const retainedRows = sourceRows.slice(0, 9).map((row) => ({ ...row, sessionId: replacementId }));
  const wrongBranchRows = [
    ...retainedRows,
    { ...sourceRows[10], sessionId: replacementId },
    { ...sourceRows[11], sessionId: replacementId },
    { ...user("eb64f38a-ed26-48e7-9fa1-7005f708ee35", "42fac0e2-86a2-4073-8dff-4cb71af28aac", "CORRECTED_R4"), sessionId: replacementId },
  ];
  await writeFile(replacementPath, jsonl(...wrongBranchRows));
  assert.equal((await searchSessions({ appHome, home, env: {}, query: "CORRECTED_R4" })).length, 0);
  assert.equal((await previewSession({ provider: "claude", ref: replacementPath, home, appHome, env: {} })).turns.length, 6);

  await writeFile(replacementPath, jsonl(
    ...retainedRows,
    { ...user("eb64f38a-ed26-48e7-9fa1-7005f708ee35", "aae95f9a-942d-4d7d-8555-649e1b443538", "CORRECTED_R4"), sessionId: replacementId },
    { ...assistant("b99e26cb-a880-47ac-94bf-58b59389518f", "eb64f38a-ed26-48e7-9fa1-7005f708ee35", "ASSISTANT_CORRECTED_R4"), sessionId: replacementId },
    { type: "custom-title", sessionId: replacementId, customTitle: "REMOVED_TITLE_SECRET" },
  ));
  const materializedPreview = await previewSession({ provider: "claude", ref: sourcePath, home, appHome, env: {} });
  assert.deepEqual(materializedPreview.turns.slice(-2), [
    { role: "user", text: "CORRECTED_R4" },
    { role: "assistant", text: "ASSISTANT_CORRECTED_R4" },
  ]);
  const correctedSearch = await searchSessions({ appHome, home, env: {}, query: "CORRECTED_R4" });
  assert.equal(correctedSearch.length, 1);
  assert.equal(correctedSearch[0].sessionRef, replacementPath);
  assert.equal(correctedSearch[0].title, null);
  assert.equal((await searchSessions({ appHome, home, env: {}, query: "REMOVED_TITLE_SECRET" })).length, 0);
});

test("repeated pending Claude rewinds retain one blank latest entry before the first user turn", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wb-claude-rewind-empty-home-"));
  const appHome = await mkdtemp(path.join(os.tmpdir(), "wb-claude-rewind-empty-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = path.join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const project = path.join(home, ".claude", "projects", normalizedCwd.replace(/[^A-Za-z0-9]/g, "-"));
  const sourceId = "17171717-1717-4717-8717-171717171717";
  const middleId = "39393939-3939-4939-8939-393939393939";
  const latestId = "49494949-4949-4949-8949-494949494949";
  const sourcePath = path.join(project, `${sourceId}.jsonl`);
  const middlePath = path.join(project, `${middleId}.jsonl`);
  const latestPath = path.join(project, `${latestId}.jsonl`);
  await mkdir(project, { recursive: true });
  await writeFile(sourcePath, jsonl({
    type: "user",
    uuid: "c6892cea-68ca-4208-a660-5c31bfd29cb6",
    parentUuid: null,
    sessionId: sourceId,
    cwd: normalizedCwd,
    isSidechain: false,
    message: { role: "user", content: "ORIGINAL_FIRST_USER" },
  }));

  const beforeTurnId = "c6892cea-68ca-4208-a660-5c31bfd29cb6";
  const aliasesFile = path.join(appHome, "data", "herdr-chat", "rewind-session-aliases.json");
  await mkdir(path.dirname(aliasesFile), { recursive: true });
  await writeFile(aliasesFile, JSON.stringify({
    version: 1,
    aliases: { claude: { [sourcePath]: middlePath, [middlePath]: latestPath } },
    drafts: { claude: { [latestPath]: { text: "DRAFT_SECRET" } } },
    rewindHistory: { claude: {
      [middlePath]: { sourcePath, beforeTurnId, sourceId, replacementId: middleId, pending: true },
      [latestPath]: { sourcePath: middlePath, forkSourcePath: sourcePath, forkSourceId: sourceId, beforeTurnId, sourceId: middleId, replacementId: latestId, pending: true },
    } },
  }));

  const sessions = await listSessions({ cwd, provider: "claude", home, appHome, env: {} });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionRef, latestPath);
  assert.equal(sessions[0].messageCount, 0);
  assert.equal(sessions[0].title, null);
  assert.deepEqual((await previewSession({ provider: "claude", ref: sourcePath, home, appHome, env: {} })).turns, []);
  const indexed = await searchSessions({ appHome, home, env: {}, query: "" });
  assert.equal(indexed.length, 1);
  assert.equal(indexed[0].sessionRef, latestPath);
  assert.equal((await searchSessions({ appHome, home, env: {}, query: "DRAFT_SECRET" })).length, 0);
});
