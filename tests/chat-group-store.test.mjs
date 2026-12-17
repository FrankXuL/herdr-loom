import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  GROUP_VERSION,
  GroupStore,
  createGroupSnapshot,
  groupFileName,
  newGroupId,
  newMemberId,
} from "../mods/chat/groups.js";

// A real filesystem where every write is a same-directory temp file renamed into
// place and the expected contents are checked first: exactly the atomic CAS
// primitive the app adapter provides (`writeTextFile(path, text, current)`).
function realIo(dir) {
  const writes = [];
  const readFileUncapped = async (file) => {
    try { return await readFile(file, "utf8"); } catch { return null; }
  };
  return {
    writes,
    readFile: readFileUncapped,
    write: async (file, text, expected = null) => {
      writes.push({ file, expected });
      if ((await readFileUncapped(file)) !== (expected ?? null)) {
        const conflict = new Error("CAS conflict");
        conflict.conflict = true;
        throw conflict;
      }
      await mkdir(dir, { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
  };
}

// Wraps a real io and reports a CAS conflict for the first `times` writes, the
// way a stale snapshot handed to `writeTextFile` would.
function conflictingIo(dir, times) {
  const real = realIo(dir);
  let left = times;
  return {
    ...real,
    write: async (file, text, expected) => {
      if (left > 0) {
        left -= 1;
        const conflict = new Error("CAS conflict");
        conflict.conflict = true;
        throw conflict;
      }
      return real.write(file, text, expected);
    },
  };
}

function tempDir(t, prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

const store = (dir, io = realIo(dir), groupId = newGroupId()) => new GroupStore({ dir, groupId, io });

async function exists(file) {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

test("an empty Group Chat leaves no file and mints group and member ids in the snapshot", async (t) => {
  const dir = await tempDir(t, "herdr-group-empty-");
  const io = realIo(dir);
  const groups = store(dir, io);
  const loaded = await groups.load();

  assert.equal(loaded.version, GROUP_VERSION);
  assert.equal(loaded.id, groups.groupId);
  assert.equal(loaded.cwd, "");
  assert.deepEqual(loaded.members, []);
  assert.deepEqual(loaded.turns, []);
  assert.equal(loaded.title, null);
  assert.equal(loaded.titleLocked, false);
  assert.equal(loaded.nextBodySeq, 1);
  assert.deepEqual(loaded.nextByProvider, {});
  assert.deepEqual(io.writes, [], "loading never writes");

  // Pre-first-message edits (a manual rename) stay in memory.
  await groups.update((draft) => { draft.title = "Design review"; draft.titleLocked = true; });
  await groups.flush();
  assert.deepEqual(io.writes, [], "an empty Group Chat never creates a file");
  assert.equal(await exists(groups.path()), false);

  await groups.close();
  assert.equal(await exists(groups.path()), false, "closing an empty Group Chat leaves no file");

  assert.match(newGroupId(), /^g-[0-9a-f]{8}$/);
  assert.match(newMemberId(), /^s-[0-9a-f]{8}$/);
  assert.equal(groupFileName("g-0123abcd"), "g-0123abcd.json");
});

test("the first sent message lazily creates one atomic snapshot that round-trips", async (t) => {
  const dir = await tempDir(t, "herdr-group-roundtrip-");
  const io = realIo(dir);
  const groups = new GroupStore({ dir, groupId: "g-1a2b3c4d", io, now: () => 1_000 });
  await groups.load();

  const codex = await groups.update((draft, api) => {
    const member = api.addMember({ provider: "codex" });
    const turn = api.addTurn({ memberId: member.id, text: "Summarize the spec", images: [{ name: "chart.png", path: "/tmp/chart.png" }] });
    // The host accepted the send: only now does the prompt enter the shared body.
    api.acceptTurn(turn.id);
    api.acceptTurn(turn.id); // idempotent
  });
  assert.equal(io.writes.length, 1, "the first Member Turn creates the file");
  assert.equal(codex.members.length, 1);
  assert.match(codex.members[0].id, /^s-[0-9a-f]{8}$/);
  assert.equal(codex.members[0].ordinal, 1);
  assert.equal(codex.members[0].label, "codex #1");
  assert.equal(codex.members[0].status, "open");
  assert.equal(codex.members[0].promoted, false);
  assert.equal(codex.members[0].syncedBodySeq, 0);
  assert.equal(codex.members[0].sessionFile, null);
  assert.equal(codex.turns[0].status, "starting");
  assert.equal(codex.turns[0].userBodySeq, 1, "the prompt cursor is allocated on host accept");
  assert.equal(codex.nextBodySeq, 2);
  assert.deepEqual(codex.turns[0].images, [{ name: "chart.png", path: "/tmp/chart.png" }]);

  await groups.update((draft, api) => {
    const turn = draft.turns[0];
    api.settleTurn(turn.id, { status: "completed", result: "Line one\nLine two", model: "gpt-5.1", durationMs: 12_000 });
  });
  await groups.flush();

  const files = await readdir(dir);
  assert.deepEqual(files.filter((name) => name.endsWith(".tmp")), [], "an atomic write leaves no temp file behind");
  assert.deepEqual(files, ["g-1a2b3c4d.json"], "one snapshot per Group Chat");

  const raw = JSON.parse(await readFile(path.join(dir, "g-1a2b3c4d.json"), "utf8"));
  assert.equal(raw.version, GROUP_VERSION);
  assert.equal(raw.id, "g-1a2b3c4d");
  assert.equal(raw.title, null);
  assert.equal(raw.nextBodySeq, 3, "the prompt and the finalized reply each consumed one bodySeq");
  assert.deepEqual(raw.nextByProvider, { codex: 2 });
  assert.equal(raw.members[0].label, "codex #1");
  assert.deepEqual(
    raw.turns.map(({ provider, label, status, result, userBodySeq, replyBodySeq, model, durationMs }) => (
      { provider, label, status, result, userBodySeq, replyBodySeq, model, durationMs })),
    [{ provider: "codex", label: "codex #1", status: "completed", result: "Line one\nLine two", userBodySeq: 1, replyBodySeq: 2, model: "gpt-5.1", durationMs: 12_000 }],
  );

  const reopened = new GroupStore({ dir, groupId: "g-1a2b3c4d", io: realIo(dir) });
  const restored = await reopened.load();
  assert.equal(restored.title, null);
  assert.equal(restored.turns[0].result, "Line one\nLine two");
  assert.equal(restored.turns[0].status, "completed");
  assert.equal(restored.nextBodySeq, 3);
});

test("provider ordinals are monotonic and never reused after a member is closed or promoted", async (t) => {
  const dir = await tempDir(t, "herdr-group-ordinals-");
  const groups = store(dir);
  await groups.load();

  const snapshot = await groups.update((draft, api) => {
    const first = api.addMember({ provider: "codex" });
    const second = api.addMember({ provider: "codex" });
    api.addMember({ provider: "claude" });
    api.addTurn({ memberId: first.id, text: "one" });
    api.updateMember(first.id, { status: "closed" });
    api.updateMember(second.id, { promoted: true });
  });
  await groups.flush();

  assert.deepEqual(snapshot.members.map(({ provider, ordinal, label }) => ({ provider, ordinal, label })), [
    { provider: "codex", ordinal: 1, label: "codex #1" },
    { provider: "codex", ordinal: 2, label: "codex #2" },
    { provider: "claude", ordinal: 1, label: "claude #1" },
  ]);
  assert.deepEqual(snapshot.nextByProvider, { codex: 3, claude: 2 });

  // A restart keeps the counters: `codex #3` is the next codex member even
  // though #1 is closed and #2 was promoted away.
  const reopened = new GroupStore({ dir, groupId: groups.groupId, io: realIo(dir) });
  await reopened.load();
  const after = await reopened.update((draft, api) => {
    const third = api.addMember({ provider: "codex" });
    api.addTurn({ memberId: third.id, text: "two" });
  });
  assert.equal(after.members.at(-1).label, "codex #3");
  assert.deepEqual(after.nextByProvider, { codex: 4, claude: 2 });
  await reopened.close();
});

test("a cold load recovers interrupted turns and backfills only non-steered reply cursors", async (t) => {
  const dir = await tempDir(t, "herdr-group-crash-");
  const groupId = "g-0badf00d";
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, groupFileName(groupId)), JSON.stringify({
    version: GROUP_VERSION,
    id: groupId,
    cwd: "/work/spec-34",
    title: "Review",
    titleLocked: false,
    createdAt: 1,
    updatedAt: 2,
    nextBodySeq: 7,
    // A stale ordinal counter a hand edit (or an older build) could leave behind:
    // `codex #1` already exists, so the next codex member must still be #2.
    nextByProvider: { codex: 1 },
    members: [{ id: "s-aaaaaaaa", provider: "codex", ordinal: 1, label: "codex #1", sessionFile: "/native/codex.jsonl", status: "open", promoted: false, syncedBodySeq: 4, lastActiveAt: 2 }],
    turns: [
      // Accepted, still streaming when the app died: partial text must be dropped.
      { id: "t-00000001", memberId: "s-aaaaaaaa", provider: "codex", label: "codex #1", ts: 10, text: "Summarize", images: [], status: "running", result: "half a senten", error: null, userBodySeq: 5, replyBodySeq: null },
      // Accepted and already finalized: untouched.
      { id: "t-00000002", memberId: "s-aaaaaaaa", provider: "codex", label: "codex #1", ts: 11, text: "Review it", images: [], status: "completed", result: "Done", error: null, userBodySeq: 6, replyBodySeq: 6 },
      // A steered turn settles as stopped and never allocates a reply cursor.
      { id: "t-00000003", memberId: "s-aaaaaaaa", provider: "codex", label: "codex #1", ts: 12, text: "Again", images: [], status: "stopped", result: "partial", error: null, userBodySeq: 7, replyBodySeq: null, steered: true },
    ],
  }));

  const io = realIo(dir);
  const groups = new GroupStore({ dir, groupId, io });
  const restored = await groups.load();

  assert.equal(groups.error(), null);
  assert.equal(groups.writable, true);
  assert.deepEqual(restored.turns.map(({ id, status, result, replyBodySeq }) => ({ id, status, result, replyBodySeq })), [
    { id: "t-00000001", status: "stopped", result: null, replyBodySeq: 8 },
    { id: "t-00000002", status: "completed", result: "Done", replyBodySeq: 6 },
    { id: "t-00000003", status: "stopped", result: "partial", replyBodySeq: null },
  ]);
  assert.equal(restored.nextBodySeq, 9, "the backfilled reply cursor moved the counter");
  assert.deepEqual(restored.nextByProvider, { codex: 2 }, "a stale ordinal counter never reuses codex #1");
  assert.deepEqual(io.writes, [], "recovery is normalized in memory, not written on load");

  // The backfill is deterministic: a second cold load produces the same cursors.
  const again = new GroupStore({ dir, groupId, io: realIo(dir) });
  const twice = await again.load();
  assert.deepEqual(twice.turns.map(({ replyBodySeq }) => replyBodySeq), [8, 6, null]);
  assert.equal(twice.nextBodySeq, 9);
});

test("cold loads read the whole snapshot even when it is larger than 1 MiB", async (t) => {
  const dir = await tempDir(t, "herdr-group-large-");
  const groupId = "g-1a2b3c4d";
  const huge = "x".repeat(1_200_000);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, groupFileName(groupId)), JSON.stringify({
    version: GROUP_VERSION,
    id: groupId,
    cwd: "/work/spec-34",
    title: "Large",
    titleLocked: false,
    createdAt: 1,
    updatedAt: 2,
    nextBodySeq: 2,
    nextByProvider: { claude: 2 },
    members: [{ id: "s-bbbbbbbb", provider: "claude", ordinal: 1, label: "claude #1", sessionFile: null, status: "open", promoted: false, syncedBodySeq: 0, lastActiveAt: 2 }],
    turns: [{ id: "t-00000009", memberId: "s-bbbbbbbb", provider: "claude", label: "claude #1", ts: 10, text: "Dump it", images: [], status: "completed", result: huge, error: null, userBodySeq: 1, replyBodySeq: 1 }],
  }));

  const groups = new GroupStore({ dir, groupId, io: realIo(dir) });
  const restored = await groups.load();
  assert.equal(restored.turns[0].result.length, 1_200_000, "a >1 MiB reply is read verbatim, never truncated");
  assert.equal(restored.turns[0].result, huge);
});

test("a stale CAS target is retried and the snapshot still lands", async (t) => {
  const dir = await tempDir(t, "herdr-group-cas-");
  const io = conflictingIo(dir, 2);
  const groups = new GroupStore({ dir, groupId: "g-ca5ca5e1", io });
  await groups.load();
  await groups.update((draft, api) => {
    const member = api.addMember({ provider: "codex" });
    api.addTurn({ memberId: member.id, text: "Retry me" });
  });
  await groups.flush();

  const files = await readdir(dir);
  assert.deepEqual(files.filter((name) => name.endsWith(".tmp")), []);
  const raw = JSON.parse(await readFile(path.join(dir, files[0]), "utf8"));
  assert.equal(raw.turns.length, 1);
  assert.equal(raw.turns[0].text, "Retry me");
});

test("an unrecoverable CAS conflict keeps the Group Chat usable and leaves the file untouched", async (t) => {
  const dir = await tempDir(t, "herdr-group-cas-giveup-");
  const groupId = "g-deadbeef";
  const original = JSON.stringify({
    version: GROUP_VERSION, id: groupId, cwd: "/w", title: "Kept", titleLocked: false,
    createdAt: 1, updatedAt: 2, nextBodySeq: 2, nextByProvider: { codex: 2 },
    members: [{ id: "s-cccccccc", provider: "codex", ordinal: 1, label: "codex #1", sessionFile: null, status: "open", promoted: false, syncedBodySeq: 0, lastActiveAt: 2 }],
    turns: [{ id: "t-00000001", memberId: "s-cccccccc", provider: "codex", label: "codex #1", ts: 10, text: "First", images: [], status: "completed", result: "ok", error: null, userBodySeq: 1, replyBodySeq: 1 }],
  });
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, groupFileName(groupId)), original);

  const io = conflictingIo(dir, Number.POSITIVE_INFINITY);
  const groups = new GroupStore({ dir, groupId, io });
  await groups.load();
  await groups.update((draft, api) => { api.addTurn({ memberId: "s-cccccccc", text: "Second" }); });
  await groups.flush(); // never throws

  assert.equal(await readFile(path.join(dir, groupFileName(groupId)), "utf8"), original, "a failed write never truncates the snapshot");
});

test("corrupt and future-version snapshots load read-only with the path and reason", async (t) => {
  const dir = await tempDir(t, "herdr-group-corrupt-");

  for (const [groupId, body, reason] of [
    ["g-0000c0de", "{ not json", "corrupt"],
    ["g-0000beef", JSON.stringify({ version: 2, id: "g-0000beef", turns: [] }), "version"],
    ["g-0000d1ce", JSON.stringify({ version: 1, id: "g-otherid", turns: [] }), "id"],
  ]) {
    const io = realIo(dir);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, groupFileName(groupId)), body);
    const groups = new GroupStore({ dir, groupId, io });
    const snapshot = await groups.load();

    assert.deepEqual(groups.error(), { path: groups.path(), reason }, `${reason}: the banner names the file and the reason`);
    assert.equal(groups.writable, false, `${reason}: writes are disabled for this instance`);
    assert.deepEqual(snapshot.turns, [], `${reason}: nothing is invented`);
    assert.deepEqual(io.writes, [], `${reason}: the file is never rewritten`);

    await groups.update((draft, api) => { api.addMember({ provider: "codex" }); });
    await groups.flush();
    assert.equal(await readFile(path.join(dir, groupFileName(groupId)), "utf8"), body, `${reason}: non-destructive`);
    assert.deepEqual(io.writes, [], `${reason}: a read-only instance never writes`);
  }
});

test("createGroupSnapshot is the empty v1 shape", () => {
  assert.deepEqual(createGroupSnapshot({ id: "g-11112222", cwd: "/w", now: 5 }), {
    version: 1,
    id: "g-11112222",
    cwd: "/w",
    title: null,
    titleLocked: false,
    createdAt: 5,
    updatedAt: 5,
    nextBodySeq: 1,
    nextByProvider: {},
    members: [],
    turns: [],
  });
});
