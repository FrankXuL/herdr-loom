import assert from "node:assert/strict";
import test from "node:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const configure = join(projectRoot, "scripts", "configure-quartz.py");

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function scratchConfig(initialKeys) {
  const root = await mkdtemp(join(tmpdir(), "quartz-key-config-"));
  const repo = join(root, "repo");
  const app = join(root, "app");
  const stage = join(root, "stage");
  await mkdir(join(repo, "scripts"), { recursive: true });
  await mkdir(join(repo, "layouts"), { recursive: true });
  await mkdir(join(app, "layouts"), { recursive: true });
  await copyFile(join(projectRoot, "keys.json"), join(repo, "keys.json"));
  await copyFile(join(projectRoot, "layouts", "herdr-loom.json"), join(repo, "layouts", "herdr-loom.json"));
  await copyFile(configure, join(repo, "scripts", "configure-quartz.py"));
  await writeFile(join(repo, "scripts", "quartz_runtime.py"), [
    "def ensure_runtime(app_home, selected, repo_root=None):",
    "    return None",
    "",
  ].join("\n"));
  await writeJson(join(app, "keys.json"), initialKeys);
  return { root, repo, app, stage };
}

function runConfigure(command, args) {
  const result = spawnSync("python3", [configure, command, ...args], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `configure failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

async function installKeys(fixture) {
  runConfigure("prepare", [fixture.repo, fixture.app, fixture.stage]);
  runConfigure("commit", [fixture.app, fixture.stage]);
  return readJson(join(fixture.app, "keys.json"));
}

async function dispose(fixture) {
  await rm(fixture.root, { recursive: true, force: true });
}

test("a fresh install adds Herdr Loom find routes and leaves terminal and global bindings intact", async () => {
  const initialKeys = {
    global: { "cmd-f": "app.palette", "cmd-q": "app.quit" },
    terminal: { "cmd-f": "terminal.search", "cmd-c": "terminal.copy" },
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const first = await installKeys(fixture);
    assert.equal(first["layout:herdr-loom"]["cmd-f"], "wb-titlebar.noop");
    assert.equal(first["layout:herdr-loom"]["cmd-w"], "wb-tabs.close_tab");
    assert.equal(first["layout:herdr-loom"]["cmd-shift-w"], "wb-tabs.close_pane");
    assert.equal(first["layout:herdr-loom"]["ctrl-shift-f"], "wb-titlebar.search-live");
    assert.deepEqual(first["mod:ide-editor"], { "cmd-f": "ide-editor.find" });
    assert.deepEqual(first["mod:wb-file-preview"], {
      "cmd-f": "wb-tabs.find_in_file",
      "cmd-s": "wb-tabs.save_file",
    });
    assert.deepEqual(first["mod:chat"], { "cmd-f": "chat.find" });
    assert.deepEqual(first["mod:new-chat"], {
      "cmd-enter": "new-chat.split-right",
      "cmd-shift-enter": "new-chat.split-down",
    });
    assert.deepEqual(first.global, initialKeys.global);
    assert.deepEqual(first.terminal, initialKeys.terminal);

    const second = await installKeys(fixture);
    assert.deepEqual(second, first, "reinstalling leaves the merged key configuration unchanged");
  } finally {
    await dispose(fixture);
  }
});

test("a fresh install uses the Herdr Loom layout key scope", async () => {
  const fixture = await scratchConfig({
    global: { "cmd-q": "app.quit" },
    terminal: { "cmd-f": "terminal.search" },
  });
  try {
    const keys = await installKeys(fixture);
    assert.equal(keys["layout:herdr-loom"]["cmd-f"], "wb-titlebar.noop");
    assert.equal(keys["layout:herdr-loom"]["cmd-i"], "mod.open:new-chat");
  } finally {
    await dispose(fixture);
  }
});

test("Loom shortcuts and other user key scopes remain intact while mod defaults are filled", async () => {
  const otherLayout = { "cmd-i": "other.open", "cmd-shift-m": "user.other.mark" };
  const loomBindings = {
    "cmd-p": "user.loom.search",
    "cmd-i": "mod.open:new-chat",
    "cmd-g": "user.loom.git",
  };
  const initialKeys = {
    global: { "cmd-q": "app.quit" },
    terminal: { "cmd-f": "terminal.search", "cmd-c": "terminal.copy" },
    "layout:other": otherLayout,
    "layout:herdr-loom": loomBindings,
    "mod:ide-editor": {
      "cmd-f": "terminal.search",
      "cmd-shift-g": "user.editor.outline",
      "cmd-s": "user.editor.save",
    },
    "mod:wb-file-preview": { "cmd-f": "user.preview.find", "cmd-s": "user.preview.save" },
    "mod:chat": { "cmd-f": "terminal.search", "cmd-k": "user.chat.action" },
    "mod:new-chat": { "cmd-enter": "user.custom.right" },
    "mod:other": { "cmd-f": "user.mod.find" },
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const fixtureBaseline = await readJson(join(fixture.repo, "keys.json"));
    fixtureBaseline["mod:ide-editor"]["cmd-shift-g"] = "ide-editor.outline";
    await writeJson(join(fixture.repo, "keys.json"), fixtureBaseline);

    const first = await installKeys(fixture);
    const baseLoom = fixtureBaseline["layout:herdr-loom"];
    assert.deepEqual(first["layout:herdr-loom"], { ...baseLoom, ...loomBindings });
    assert.deepEqual(first["layout:other"], otherLayout);
    assert.deepEqual(first["mod:ide-editor"], {
      "cmd-f": "terminal.search",
      "cmd-shift-g": "user.editor.outline",
      "cmd-s": "user.editor.save",
    });
    assert.deepEqual(first["mod:wb-file-preview"], {
      "cmd-f": "user.preview.find",
      "cmd-s": "user.preview.save",
    });
    assert.deepEqual(first["mod:chat"], {
      "cmd-f": "terminal.search",
      "cmd-k": "user.chat.action",
    });
    assert.deepEqual(first["mod:new-chat"], {
      "cmd-enter": "user.custom.right",
      "cmd-shift-enter": "new-chat.split-down",
    });
    assert.deepEqual(first["mod:other"], { "cmd-f": "user.mod.find" });
    assert.deepEqual(first.global, initialKeys.global);
    assert.deepEqual(first.terminal, initialKeys.terminal);

    const second = await installKeys(fixture);
    assert.deepEqual(second, first, "reinstalling preserves user scopes and remains idempotent");
  } finally {
    await dispose(fixture);
  }
});

test("installing updates Herdr Loom search defaults and keeps a user override", async () => {
  const loomBindings = {
    "ctrl-shift-f": "user.search.command",
    "cmd-shift-f": "user.search.content",
    "cmd-p": "user.files.search",
  };
  const fixture = await scratchConfig({ "layout:herdr-loom": loomBindings });
  try {
    const keys = await installKeys(fixture);
    assert.equal(keys["layout:herdr-loom"]["ctrl-shift-f"], "user.search.command");
    assert.equal(keys["layout:herdr-loom"]["cmd-shift-f"], "user.search.content");
    assert.equal(keys["layout:herdr-loom"]["cmd-p"], "user.files.search");
    assert.equal(keys["layout:herdr-loom"]["cmd-i"], "mod.open:new-chat");
  } finally {
    await dispose(fixture);
  }
});

test("the repository baseline owns mod editor bindings and all of its mod chords are synchronized", async () => {
  const baseline = await readJson(join(projectRoot, "keys.json"));
  assert.deepEqual(baseline["mod:ide-editor"], { "cmd-f": "ide-editor.find" });
  assert.deepEqual(baseline["mod:wb-file-preview"], {
    "cmd-f": "wb-tabs.find_in_file",
    "cmd-s": "wb-tabs.save_file",
  });
  assert.deepEqual(baseline["mod:chat"], { "cmd-f": "chat.find" });
  assert.deepEqual(baseline["mod:new-chat"], {
    "cmd-enter": "new-chat.split-right",
    "cmd-shift-enter": "new-chat.split-down",
  });

  const initialKeys = {
    global: { "cmd-q": "app.quit" },
    terminal: { "cmd-f": "terminal.search", "cmd-c": "terminal.copy" },
    "mod:ide-editor": {
      "cmd-f": "terminal.search",
      "cmd-shift-g": "user.editor.outline",
      "cmd-s": "user.editor.save",
    },
    "mod:chat": { "cmd-f": "terminal.search", "cmd-k": "user.chat.action" },
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const fixtureBaseline = await readJson(join(fixture.repo, "keys.json"));
    fixtureBaseline["mod:ide-editor"]["cmd-shift-g"] = "ide-editor.outline";
    await writeJson(join(fixture.repo, "keys.json"), fixtureBaseline);

    const keys = await installKeys(fixture);
    assert.deepEqual(keys["mod:ide-editor"], {
      "cmd-f": "terminal.search",
      "cmd-shift-g": "user.editor.outline",
      "cmd-s": "user.editor.save",
    });
    assert.deepEqual(keys["mod:chat"], {
      "cmd-f": "terminal.search",
      "cmd-k": "user.chat.action",
    });
    assert.deepEqual(keys.global, initialKeys.global);
    assert.deepEqual(keys.terminal, initialKeys.terminal);
  } finally {
    await dispose(fixture);
  }
});

test("non-object user mod scopes stay intact while Herdr Loom defaults are installed", async () => {
  const initialKeys = {
    global: { "cmd-q": "app.quit" },
    "mod:ide-editor": "user controls this scope",
    "mod:chat": ["user-controlled"],
  };
  const fixture = await scratchConfig(initialKeys);
  try {
    const keys = await installKeys(fixture);
    assert.equal(keys["mod:ide-editor"], "user controls this scope");
    assert.deepEqual(keys["mod:chat"], ["user-controlled"]);
    assert.deepEqual(keys.global, initialKeys.global);
    assert.equal(keys["layout:herdr-loom"]["cmd-f"], "wb-titlebar.noop");
  } finally {
    await dispose(fixture);
  }
});

test("stale integration state is cleared without changing user layout bindings", async () => {
  const otherBindings = { "cmd-f": "user.other.find" };
  const loomBindings = { "cmd-e": "user.loom.editor" };
  const fixture = await scratchConfig({
    "layout:other": otherBindings,
    "layout:herdr-loom": loomBindings,
  });
  try {
    await writeJson(join(fixture.app, "quartz-integrations.json"), { integrations: ["nvim"] });

    const keys = await installKeys(fixture);
    assert.deepEqual(keys["layout:other"], otherBindings);
    assert.equal(keys["layout:herdr-loom"]["cmd-e"], "user.loom.editor");
    assert.equal(keys["layout:herdr-loom"]["cmd-f"], "wb-titlebar.noop");
    await assert.rejects(readFile(join(fixture.app, "quartz-integrations.json"), "utf8"), { code: "ENOENT" });
  } finally {
    await dispose(fixture);
  }
});

test("configure-quartz merges MyFlicker into programs.json while preserving user entries, symlinks, and upgrades legacy SVG", async () => {
  const fixture = await scratchConfig({ global: {} });
  try {
    await writeJson(join(fixture.app, "programs-store.json"), {
      shells: ["xonsh"],
      programs: {
        "herdr-web-browser": { name: "Browser", icon: "mods/herdr-web-browser/icon.svg" },
      },
    });
    const { symlink } = await import("node:fs/promises");
    await symlink("programs-store.json", join(fixture.app, "programs.json"));

    runConfigure("prepare", [fixture.repo, fixture.app, fixture.stage]);
    runConfigure("commit", [fixture.app, fixture.stage]);

    const first = await readJson(join(fixture.app, "programs.json"));
    assert.deepEqual(first.shells, ["xonsh"]);
    assert.deepEqual(first.programs["herdr-web-browser"], {
      name: "Browser",
      icon: "mods/herdr-web-browser/icon.svg",
    });
    assert.equal(first.programs.myflicker.name, "MyFlicker");
    assert.equal(first.programs.myflicker.icon, "mods/chat/icons/providers/myflicker.png");
    assert.equal(first.programs.myflicker.tint, false);
    assert.deepEqual(first.programs.myflicker.match, ["myflicker2", "mf", "agentmux"]);
    assert.ok(Array.isArray(first.programs.myflicker.run) && first.programs.myflicker.run.length === 1);

    // Upgrade legacy SVG icon while preserving custom user fields and custom match aliases.
    await writeJson(join(fixture.app, "programs-store.json"), {
      shells: ["xonsh"],
      programs: {
        myflicker: {
          name: "My Custom MyFlicker",
          icon: "mods/chat/icons/providers/myflicker.svg",
          tint: true,
          match: ["custom-mf"],
          run: ["/custom/mf"],
        },
      },
    });
    runConfigure("prepare", [fixture.repo, fixture.app, fixture.stage]);
    runConfigure("commit", [fixture.app, fixture.stage]);
    const upgraded = await readJson(join(fixture.app, "programs.json"));
    assert.equal(upgraded.programs.myflicker.name, "My Custom MyFlicker");
    assert.equal(upgraded.programs.myflicker.icon, "mods/chat/icons/providers/myflicker.png");
    assert.equal(upgraded.programs.myflicker.tint, false);
    assert.deepEqual(upgraded.programs.myflicker.match, ["custom-mf", "myflicker2", "mf", "agentmux"]);
    assert.deepEqual(upgraded.programs.myflicker.run, ["/custom/mf"]);

    // Second run is idempotent.
    runConfigure("prepare", [fixture.repo, fixture.app, fixture.stage]);
    runConfigure("commit", [fixture.app, fixture.stage]);
    assert.deepEqual(await readJson(join(fixture.app, "programs.json")), upgraded);
  } finally {
    await dispose(fixture);
  }
});
