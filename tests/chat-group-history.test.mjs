import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GroupStore, newGroupId } from "../mods/chat/groups.js";
import { listSessions } from "../mods/wb-history/history-cli.mjs";

// A real, atomic compare-and-swap filesystem, the app adapter's primitive.
function realIo(dir) {
  const readFileUncapped = async (file) => {
    try { return await readFile(file, "utf8"); } catch { return null; }
  };
  return {
    readFile: readFileUncapped,
    write: async (file, text, expected = null) => {
      if ((await readFileUncapped(file)) !== (expected ?? null)) {
        const conflict = new Error("CAS conflict");
        conflict.conflict = true;
        throw conflict;
      }
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
  };
}

test("a newly written Group Chat persists its folder so wb-history lists it there", async () => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-group-history-"));
  const cwd = await mkdtemp(path.join(os.tmpdir(), "herdr-group-cwd-"));
  const dir = `${appHome}/data/herdr-chat/groups`;
  const io = realIo(appHome);
  const groupId = newGroupId();
  const groups = new GroupStore({ dir, groupId, cwd, io, now: () => 5000 });
  await groups.load();

  await groups.update((draft, api) => {
    const member = api.addMember({ provider: "codex" });
    const turn = api.addTurn({ memberId: member.id, text: "outline the store" });
    api.acceptTurn(turn.id);
    api.settleTurn(turn.id, { status: "completed", result: "It holds." });
  });
  await groups.flush();

  const raw = JSON.parse(await readFile(`${dir}/${groupId}.json`, "utf8"));
  assert.equal(raw.cwd, cwd, "the snapshot carries the tab's folder, not an empty string");

  const listed = await listSessions({ cwd, provider: "groups", appHome, home: appHome, env: {} });
  const row = listed.find((session) => session.id === groupId);
  assert.ok(row, "wb-history lists a Group Chat created just now in this folder");
  assert.equal(row.cwd, cwd);
  assert.equal(row.firstMessage, "outline the store");
});

test("a cold load keeps a saved folder and adopts one when the older snapshot left it empty", async () => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-group-history-"));
  const cwd = await mkdtemp(path.join(os.tmpdir(), "herdr-group-cwd-"));
  const dir = `${appHome}/data/herdr-chat/groups`;
  const io = realIo(appHome);
  const groupId = newGroupId();
  const first = new GroupStore({ dir, groupId, cwd, io, now: () => 6000 });
  await first.load();
  await first.update((draft, api) => {
    const member = api.addMember({ provider: "codex" });
    const turn = api.addTurn({ memberId: member.id, text: "keep this" });
    api.acceptTurn(turn.id);
    api.settleTurn(turn.id, { status: "completed", result: "kept" });
  });
  await first.flush();

  const kept = new GroupStore({ dir, groupId, cwd: "/somewhere/else", io, now: () => 7000 });
  await kept.load();
  assert.equal(kept.state().cwd, cwd, "the saved folder wins over a different pane folder");

  // An older snapshot with no folder adopts the tab's folder on the next load.
  const legacy = new GroupStore({ dir, groupId, cwd, io, now: () => 8000 });
  await legacy.load();
  const raw = JSON.parse(await readFile(`${dir}/${groupId}.json`, "utf8"));
  raw.cwd = "";
  await writeFile(`${dir}/${groupId}.json`, JSON.stringify(raw));
  await legacy.load();
  assert.equal(legacy.state().cwd, cwd, "a missing folder is adopted, not kept empty");
});
