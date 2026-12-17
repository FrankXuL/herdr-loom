import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { workspaceFiles } from "../mods/chat/group-controller.js";

const realIo = {
  readdir: async (dir) => {
    try {
      return (await fs.readdir(dir, { withFileTypes: true })).map((entry) => ({ name: entry.name, dir: entry.isDirectory() }));
    } catch {
      return [];
    }
  },
};

async function workspace(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), "group-files-"));
  for (const file of files) {
    const full = path.join(root, file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, "x");
  }
  return root;
}

test("a Group Chat's @file list works from the first message, before any member is warm", async () => {
  const cwd = await workspace(["src/app.ts", "src/lib/deep/util.ts", "README.md", "node_modules/pkg/index.ts", ".git/config"]);
  try {
    const all = await workspaceFiles({ cwd, io: realIo });
    assert.deepEqual(all, ["README.md", "src/app.ts", "src/lib/deep/util.ts"]);
    assert.deepEqual(await workspaceFiles({ cwd, query: "util", io: realIo }), ["src/lib/deep/util.ts"]);
    assert.deepEqual(await workspaceFiles({ cwd, query: "APP", io: realIo }), ["src/app.ts"], "the query is case-insensitive");
    assert.deepEqual(await workspaceFiles({ cwd, limit: 1, io: realIo }), ["README.md"], "never more than the limit");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an unreadable or missing folder is an empty list, never an error in the composer", async () => {
  assert.deepEqual(await workspaceFiles({ cwd: "/definitely/not/here", io: realIo }), []);
  assert.deepEqual(await workspaceFiles({ cwd: "", io: realIo }), []);
  assert.deepEqual(await workspaceFiles({ cwd: "/tmp", io: { readdir: async () => { throw new Error("denied"); } } }), []);
});

test("the walk is bounded: a deep tree cannot stall the @ menu", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "group-deep-"));
  try {
    await mkdir(path.join(cwd, "a/b/c/d/e/f"), { recursive: true });
    await writeFile(path.join(cwd, "a/b/c/d/e/f/too-deep.ts"), "x");
    await writeFile(path.join(cwd, "a/kept.ts"), "x");
    assert.deepEqual(await workspaceFiles({ cwd, io: realIo }), ["a/kept.ts"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
