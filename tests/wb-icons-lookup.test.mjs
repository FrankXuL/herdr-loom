import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

import { FILE_ICON_BASE, fileIconId, fileIconPath } from "../mods/wb-explorer/file-icons.js";

const ROOT = new URL("../", import.meta.url);
const CONSUMERS = ["wb-explorer", "wb-tabs", "wb-git", "wb-home", "wb-search"];

async function readTable() {
  return JSON.parse(await readFile(new URL("mods/wb-icons/icons.json", ROOT), "utf8"));
}

test("every mod that draws file icons carries the identical lookup module", async () => {
  const source = await readFile(new URL("mods/wb-explorer/file-icons.js", ROOT), "utf8");
  for (const mod of CONSUMERS) {
    assert.equal(await readFile(new URL(`mods/${mod}/file-icons.js`, ROOT), "utf8"), source, `${mod}/file-icons.js drifted`);
  }
});

test("Material Icon Theme rules: path beats name, name beats extension, longest extension wins", async () => {
  const icons = await readTable();
  assert.equal(fileIconId(icons, "src/app.ts"), "typescript");
  assert.equal(fileIconId(icons, "src/app.spec.ts"), "test-ts", "longest extension wins");
  assert.equal(fileIconId(icons, "src/app.tsx"), "react_ts");
  assert.equal(fileIconId(icons, "package.json"), "nodejs", "a file name beats its extension");
  assert.equal(fileIconId(icons, "Dockerfile"), "docker");
  assert.equal(fileIconId(icons, ".gitignore"), "git");
  assert.equal(fileIconId(icons, ".github/FUNDING.yml"), "github-sponsors", "a path rule beats the extension");
  assert.equal(fileIconId(icons, "unknown-file.zzz"), "file", "unknown extensions keep the generic file icon");
});

test("folders use matching names, open variants and light-theme variants", async () => {
  const icons = await readTable();
  assert.equal(fileIconId(icons, "src", { dir: true }), "folder-src");
  assert.equal(fileIconId(icons, "src", { dir: true, open: true }), "folder-src-open");
  assert.equal(fileIconId(icons, "tests", { dir: true, open: true }), "folder-test-open");
  assert.equal(fileIconId(icons, "my-folder", { dir: true }), "folder");
  assert.equal(fileIconId(icons, "vercel.json", { dark: false }), "vercel_light", "light themes use light icon variants");
  assert.equal(fileIconId(icons, "src/app.ts", { dark: false }), "typescript", "a missing light variant falls back to the dark icon");
});

test("every referenced icon path exists in wb-icons and the platform path is exposed", async () => {
  const icons = await readTable();
  const files = new Set(await readdir(new URL("mods/wb-icons/icons", ROOT)));
  for (const [name, id] of Object.entries(icons.fileNames)) assert.ok(files.has(`${id}.svg`), `fileNames ${name} -> ${id}.svg`);
  for (const [ext, id] of Object.entries(icons.fileExtensions)) assert.ok(files.has(`${id}.svg`), `fileExtensions ${ext} -> ${id}.svg`);
  for (const [name] of Object.entries(icons.folderNames)) {
    for (const open of [false, true]) {
      const id = fileIconId(icons, name, { dir: true, open });
      assert.ok(files.has(`${id}.svg`), `folderNames ${name} -> ${id}.svg`);
    }
  }
  assert.equal(fileIconPath(icons, "src/app.ts"), `${FILE_ICON_BASE}/typescript.svg`);
  assert.equal(fileIconPath(null, "src/app.ts"), null, "no table, no icon path");
});
