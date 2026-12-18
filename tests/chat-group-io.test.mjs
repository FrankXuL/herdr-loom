import assert from "node:assert/strict";
import test from "node:test";

import { createGroupIo } from "../mods/chat/group-io.js";

function fakeDisk(files) {
  return {
    async readFile(path) {
      if (!files.has(path)) { const error = new Error("ENOENT"); error.code = "ENOENT"; throw error; }
      return files.get(path);
    },
    async mkdir() {},
    async access(path) {
      if (!files.has(path)) { const error = new Error("ENOENT"); error.code = "ENOENT"; throw error; }
    },
  };
}

// The app's atomic primitive: only writes when the current contents are `current`.
function casWrite(files, report) {
  return async (path, text, current) => {
    report.push({ path, current });
    if ((files.get(path) ?? null) !== (current ?? null)) {
      const error = new Error("changed on disk");
      error.conflict = true;
      throw error;
    }
    files.set(path, text);
  };
}

test("group io reads a snapshot above 1 MiB uncapped", async () => {
  const files = new Map();
  const io = createGroupIo({ fs: fakeDisk(files), writeTextFile: casWrite(files, []) });
  const big = "x".repeat(1_200_000);

  await io.write("/state/groups/g-1.json", big, null);
  assert.equal(await io.readFile("/state/groups/g-1.json"), big, "fs.readFile has no 1 MiB cap");
});

test("group io turns a stale compare-and-swap into a retryable conflict", async () => {
  const files = new Map([["/state/groups/g-1.json", "old"]]);
  const report = [];
  const io = createGroupIo({ fs: fakeDisk(files), writeTextFile: casWrite(files, report) });

  await io.write("/state/groups/g-1.json", "new", "old");
  assert.equal(files.get("/state/groups/g-1.json"), "new");

  await assert.rejects(io.write("/state/groups/g-1.json", "newer", "stale"), (error) => error.conflict === true);
  assert.equal(files.get("/state/groups/g-1.json"), "new", "a stale writer never overwrites");
});

test("group io treats creating an existing snapshot as a conflict", async () => {
  const files = new Map([["/state/groups/g-1.json", "already here"]]);
  const io = createGroupIo({ fs: fakeDisk(files), writeTextFile: casWrite(files, []) });

  await assert.rejects(io.write("/state/groups/g-1.json", "new", null), (error) => error.conflict === true);
  assert.equal(files.get("/state/groups/g-1.json"), "already here");
});
