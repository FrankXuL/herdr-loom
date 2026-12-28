import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { assembleFilePreview } from "../scripts/assemble-file-preview.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EDITOR_FILES = ["main.js", "common.js", "links.js", "symbols.js"];

async function fileMap(root, prefix = "") {
  const entries = await readdir(root, { withFileTypes: true });
  const files = new Map();
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      for (const [name, size] of await fileMap(full, relative)) files.set(name, size);
    } else if (entry.isFile()) {
      files.set(relative, (await lstat(full)).size);
    }
  }
  return files;
}

test("assembles wb-file-preview with real editor files and offline renderer assets", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "file-preview-assembly-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const output = path.join(temp, "wb-file-preview");

  assembleFilePreview(ROOT, output);

  for (const name of EDITOR_FILES) {
    const installed = path.join(output, "base", name);
    assert.equal((await lstat(installed)).isFile(), true, `${name} is an ordinary file`);
    assert.equal(
      await readFile(installed, "utf8"),
      await readFile(path.join(ROOT, "mods", "ide-editor", name), "utf8"),
    );
  }
  await assert.rejects(lstat(path.join(output, "base", "mod.json")), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(output, "renderer", "mod.json")), { code: "ENOENT" });

  const sourceRenderer = path.join(ROOT, "runtime", "mermaid");
  const rendererFiles = await fileMap(sourceRenderer);
  assert.ok(rendererFiles.size > 0, "offline renderer source contains files");
  for (const license of [
    "licenses/beautiful-mermaid.LICENSE",
    "licenses/elkjs.LICENSE.md",
    "licenses/entities.LICENSE",
  ]) {
    assert.ok(rendererFiles.has(license), `${license} is part of the packaged renderer`);
  }
  assert.deepEqual(
    await fileMap(path.join(output, "renderer")),
    rendererFiles,
  );
  assert.deepEqual(
    await readFile(path.join(output, "mod.json"), "utf8"),
    await readFile(path.join(ROOT, "mods", "wb-file-preview", "mod.json"), "utf8"),
  );
});

test("refuses repository destinations and existing output paths without overwriting them", async (t) => {
  const insideRepo = path.join(ROOT, "mods", "wb-file-preview", ".assembled-test");
  assert.throws(() => assembleFilePreview(ROOT, insideRepo), /outside the repository/);
  await assert.rejects(lstat(insideRepo), { code: "ENOENT" });

  const temp = await mkdtemp(path.join(os.tmpdir(), "file-preview-assembly-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const output = path.join(temp, "existing");
  await mkdir(output);
  await writeFile(path.join(output, "sentinel"), "keep");
  assert.throws(() => assembleFilePreview(ROOT, output), /already exists/);
  assert.equal(await readFile(path.join(output, "sentinel"), "utf8"), "keep");
});
