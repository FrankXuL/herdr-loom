import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const readText = (rel) => readFile(new URL(rel, root), "utf8");
const readJson = async (rel) => JSON.parse(await readText(rel));

async function exists(rel) {
  try {
    await access(new URL(rel, root));
    return true;
  } catch {
    return false;
  }
}

test("root RECIPE.md and preview screenshot satisfy the herdr.dev/layouts contract", async () => {
  for (const rel of ["RECIPE.md", "README.md", "README.zh-CN.md", "preview.png", "layouts/herdr-loom.json", "keys.json"]) {
    assert.equal(await exists(rel), true, `${rel} must exist`);
  }

  const recipe = await readText("RECIPE.md");
  assert.match(recipe, /^# Herdr Loom\b/);
  assert.match(recipe, /!\[[^\]]*\]\(preview\.png\)/);
  for (const heading of ["## What you see", "## How it behaves", "## Built from", "## Watch out", "## Done when"]) {
    assert.equal(recipe.includes(heading), true, `RECIPE.md must contain "${heading}"`);
  }
  assert.match(recipe, /scripts\/install-quartz\.sh/);
});

test("public READMEs and RECIPE.md document installer, gallery prompt, and omit internal/removed tools", async () => {
  const [en, zh, recipe] = await Promise.all([
    readText("README.md"),
    readText("README.zh-CN.md"),
    readText("RECIPE.md"),
  ]);

  for (const [name, content] of [["README.md", en], ["README.zh-CN.md", zh]]) {
    assert.match(content, /RECIPE\.md/, `${name} must link RECIPE.md`);
    assert.match(content, /scripts\/install-quartz\.sh/, `${name} must show the installer script`);
    assert.match(content, /herdr\.dev\/layouts\/FrankXuL\/herdr-loom/, `${name} must show the gallery install prompt`);
  }

  for (const [name, content] of [["README.md", en], ["README.zh-CN.md", zh], ["RECIPE.md", recipe]]) {
    assert.doesNotMatch(content, /herdr-nvim|--integrations|myflicker|agentmux/i, `${name} must not leak removed or internal-only tooling`);
  }
});

test("README scene screenshots exist under docs/images/", async () => {
  const [en, zh] = await Promise.all([
    readText("README.md"),
    readText("README.zh-CN.md"),
  ]);
  const files = (await readdir(new URL("docs/images/", root))).filter((name) => name.endsWith(".png"));
  assert.ok(files.length >= 2, `expected at least 2 scene screenshots under docs/images/, found ${files.length}`);
  for (const [name, content] of [["README.md", en], ["README.zh-CN.md", zh]]) {
    const refs = [...content.matchAll(/!\[[^\]]*\]\((docs\/images\/[^)]+\.png)\)/g)].map((match) => match[1]);
    assert.ok(refs.length >= 2, `${name} must embed at least 2 docs/images/*.png screenshots`);
    for (const rel of refs) {
      assert.equal(await exists(rel), true, `${name} references missing image ${rel}`);
    }
  }
});

test("base Herdr Loom layout, keymap, and repo tree contain no herdr-nvim overlay or slot", async () => {
  const [layout, baseKeys] = await Promise.all([
    readJson("layouts/herdr-loom.json"),
    readJson("keys.json"),
  ]);
  const hasNvimSlot = (node) => node?.content?.mod === "herdr-nvim"
    || (node?.children ?? []).some(hasNvimSlot)
    || (node?.floating ?? []).some(hasNvimSlot);

  assert.deepEqual(layout.link_handlers, ["wb-links"]);
  assert.equal(hasNvimSlot(layout), false);
  assert.equal(baseKeys["layout:herdr-loom"]["cmd-shift-e"], "wb-tools.files");
  assert.equal(baseKeys["layout:herdr-loom"]["cmd-e"], undefined);
  assert.equal(baseKeys["layout:herdr-loom"]["cmd-o"], undefined);
  assert.equal(await exists("integrations/nvim/keys.json"), false);
});
