import assert from "node:assert/strict";
import test from "node:test";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const initialKeys = {
  global: { "cmd-i": "user.global.chat", "cmd-e": "user.global.nvim" },
  "layout:other": { "cmd-i": "other.open", "cmd-shift-m": "user.other.mark" },
};

async function json(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

async function replaceOnlyRuntimeFunction(helperPath) {
  const source = await readFile(helperPath, "utf8");
  const start = source.indexOf("def ensure_runtime(");
  const end = source.indexOf("\n\n__all__ =", start);
  assert.ok(start >= 0 && end > start, "quartz_runtime.py must expose ensure_runtime before __all__");

  const fixture = `def ensure_runtime(app_home: Path, selected: set[str] | None = None, repo_root: Path | None = None) -> None:
    chosen = {"chat"} if selected is None else set(selected)
    calls_path = Path(app_home) / ".quartz-runtime-test-calls.json"
    calls = json.loads(calls_path.read_text(encoding="utf-8")) if calls_path.exists() else []
    calls.append(sorted(chosen))
    calls_path.write_text(json.dumps(calls) + chr(10), encoding="utf-8")
    failure = os.environ.get("QUARTZ_TEST_RUNTIME_FAIL")
    if failure and ",".join(sorted(chosen)) == failure:
        raise RuntimeProvisionError("fixture runtime failure")
`;

  await writeFile(helperPath, `${source.slice(0, start)}${fixture}${source.slice(end)}`);
}

async function scratchInstall() {
  const root = await mkdtemp(join(tmpdir(), "quartz-install-"));
  const repo = join(root, "repo");
  const home = join(root, "home");
  const app = join(home, "herdr-app");
  const bin = join(root, "bin");
  const checkLog = join(root, "herdr-app-checks.log");
  const layouts = join(app, "layouts");

  await mkdir(repo, { recursive: true });
  for (const folder of ["mods", "layouts", "themes", "runtime"]) {
    await cp(join(projectRoot, folder), join(repo, folder), { recursive: true });
  }
  await copyFile(join(projectRoot, "keys.json"), join(repo, "keys.json"));
  await mkdir(join(repo, "scripts"), { recursive: true });
  for (const script of ["install-quartz.sh", "assemble-file-preview.mjs", "configure-quartz.py", "quartz_runtime.py"]) {
    await copyFile(join(projectRoot, "scripts", script), join(repo, "scripts", script));
  }
  await replaceOnlyRuntimeFunction(join(repo, "scripts", "quartz_runtime.py"));

  await mkdir(join(app, "mods"), { recursive: true });
  await mkdir(layouts, { recursive: true });
  await mkdir(join(app, "themes"), { recursive: true });
  await writeJson(join(app, "keys-store.json"), initialKeys);
  await writeFile(join(layouts, "external-layout-store.json"), '{"id":"previous-layout"}\n');
  await writeFile(join(layouts, "user-layout.json"), '{"id":"user-layout"}\n');
  await writeJson(join(app, "shared.json"), { layout: "other-layout" });
  await writeJson(join(app, "themes", "other-theme.json"), { name: "User Theme", color: "#abcdef" });
  await symlink("keys-store.json", join(app, "keys.json"));
  await symlink("external-layout-store.json", join(layouts, "other-layout.json"));

  await mkdir(bin, { recursive: true });
  const herdrApp = join(bin, "herdr-app");
  await writeFile(herdrApp, [
    "#!/bin/sh",
    "set -eu",
    'if [ -n "${HERDR_TEST_CHECK_LOG:-}" ]; then printf "%s|%s|%s\\n" "$0" "${1:-}" "${2:-}" >> "$HERDR_TEST_CHECK_LOG"; fi',
    '[ "${1:-}" = "check" ] || exit 64',
    '[ -f "$2/mod.json" ] || exit 65',
    'case "$2" in */wb-file-preview) for file in main.js common.js links.js symbols.js; do [ -f "$2/base/$file" ] || exit 66; done; [ -d "$2/renderer" ] || exit 67 ;; esac',
    'if [ "${HERDR_TEST_REJECT_PREVIEW:-}" = "1" ]; then case "$2" in */wb-file-preview) exit 68 ;; esac; fi',
    "exit 0",
    "",
  ].join("\n"));
  await chmod(herdrApp, 0o755);

  return {
    root,
    repo,
    home,
    app,
    bin,
    checkLog,
    layoutTarget: join(layouts, "external-layout-store.json"),
    keyTarget: join(app, "keys-store.json"),
  };
}

function runInstaller(fixture, args = [], extraEnv = {}) {
  return spawnSync("/bin/sh", [join(fixture.repo, "scripts", "install-quartz.sh"), ...args], {
    cwd: fixture.repo,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      PATH: [fixture.bin, process.env.PATH ?? ""].join(delimiter),
      HOME: fixture.home,
      HERDR_APP_HOME: fixture.app,
      HERDR_TEST_CHECK_LOG: fixture.checkLog,
      QUARTZ_RUNTIME_CACHE: "",
      QUARTZ_RUNTIME_OFFLINE: "1",
      QUARTZ_TEST_RUNTIME_FAIL: "",
      ...extraEnv,
    },
  });
}

async function assertInstalled(result, fixture) {
  let checks = "(no native checks recorded)";
  try {
    checks = await readFile(fixture.checkLog, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `installer failed\nstdout: ${result.stdout}\nstderr: ${result.stderr}\nchecks:\n${checks}`);
}

async function previewCheckPaths(fixture) {
  const output = await readFile(fixture.checkLog, "utf8");
  return output.split(/\r?\n/).map((line) => line.split("|").at(-1))
    .filter((candidate) => candidate?.endsWith("/wb-file-preview"));
}

async function assertPreviewCheckTargets(fixture, installRuns) {
  const paths = await previewCheckPaths(fixture);
  const installed = join(fixture.app, "mods", "wb-file-preview");
  assert.equal(paths.length, installRuns * 2, "each install checks the assembled source and installed mod");
  assert.equal(paths.filter((candidate) => candidate === installed).length, installRuns);
  for (const candidate of paths.filter((path) => path !== installed)) {
    assert.match(candidate, /herdr-loom-file-preview\.[^/]+\/wb-file-preview$/);
  }
}

async function assertConfigLinks(fixture) {
  assert.equal((await lstat(join(fixture.app, "keys.json"))).isSymbolicLink(), true);
  assert.equal(await readlink(join(fixture.app, "keys.json")), "keys-store.json");
  assert.equal((await lstat(join(fixture.app, "layouts", "other-layout.json"))).isSymbolicLink(), true);
  assert.equal(await readlink(join(fixture.app, "layouts", "other-layout.json")), "external-layout-store.json");
  assert.equal((await lstat(join(fixture.app, "layouts", "herdr-loom.json"))).isSymbolicLink(), false);
}

async function assertInstalledState(
  fixture,
  loomOverrides = {},
  externalLayout = { id: "previous-layout" },
) {
  const [layout, otherLayout, userLayout, shared, keys, baseKeys] = await Promise.all([
    json(join(fixture.app, "layouts", "herdr-loom.json")),
    json(join(fixture.app, "layouts", "other-layout.json")),
    json(join(fixture.app, "layouts", "user-layout.json")),
    json(join(fixture.app, "shared.json")),
    json(join(fixture.app, "keys.json")),
    json(join(fixture.repo, "keys.json")),
  ]);

  assert.deepEqual(otherLayout, externalLayout);
  assert.deepEqual(layout.theme, {
    light: "herdr-vscode-light-modern",
    dark: "herdr-vscode-dark-modern",
  });
  assert.deepEqual(userLayout, { id: "user-layout" });
  assert.deepEqual(shared, { layout: "other-layout" });
  assert.equal(await exists(join(fixture.app, "quartz-integrations.json")), false);
  const sessions = findNode(layout, "sessions");
  assert.ok(sessions, "the sessions block remains installed");
  assert.equal(sessions.content?.props?.quartzChat, true);
  assert.equal(findNode(findNode(layout, "sidebar"), "view-history")?.content?.mod, "wb-history");
  assert.equal(layout.terminal_menu, "chat-menu");
  const floating = layout.floating ?? [];
  assert.equal(floating.some((entry) => entry.id === "new-chat-commands"), true);
  assert.equal(floating.some((entry) => entry.id === "wb-session-restore"
    && entry.content?.mod === "wb-session-restore"
    && entry.content?.props?.role === "commands"
    && entry.edge === "bottom"
    && entry.align === "center"), true);
  assert.equal(floating.some((entry) => entry.id === "herdr-nvim-sync"), false);

  const expectedLoom = { ...baseKeys["layout:herdr-loom"], ...loomOverrides };
  assert.deepEqual(keys["layout:herdr-loom"], expectedLoom);
  assert.deepEqual(keys.global, initialKeys.global);
  assert.deepEqual(keys["layout:other"], initialKeys["layout:other"]);
  assert.deepEqual(keys["mod:wb-file-preview"], {
    "cmd-f": "wb-tabs.find_in_file",
    "cmd-s": "wb-tabs.save_file",
  });
  assert.deepEqual(Object.keys(keys).sort(), ["global", "layout:herdr-loom", "layout:other", "mod:chat", "mod:ide-editor", "mod:new-chat", "mod:wb-file-preview"]);
  assert.deepEqual(await json(join(fixture.app, "themes", "other-theme.json")), {
    name: "User Theme",
    color: "#abcdef",
  });
  await assertConfigLinks(fixture);
}

async function runtimeCalls(fixture) {
  try {
    return await json(join(fixture.app, ".quartz-runtime-test-calls.json"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function fileMap(root, prefix = "") {
  const entries = await readdir(root, { withFileTypes: true });
  const files = new Map();
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      for (const [name, size] of await fileMap(full, relative)) files.set(name, size);
    } else if (entry.isFile()) {
      files.set(relative, (await lstat(full)).size);
    }
  }
  return files;
}

async function dispose(fixture) {
  await rm(fixture.root, { recursive: true, force: true });
}

test("a fresh install enables built-in Chat, places usage-meter bottom-left, and is idempotent", async () => {
  const fixture = await scratchInstall();
  try {
    await assertInstalled(runInstaller(fixture), fixture);
    await assertInstalledState(fixture);
    for (const name of ["herdr-vscode-light-modern.json", "herdr-vscode-dark-modern.json"]) {
      assert.deepEqual(
        await json(join(fixture.app, "themes", name)),
        await json(join(fixture.repo, "themes", name)),
        `${name} is installed from the pinned Herdr VS Code theme files`,
      );
    }
    assert.deepEqual((await readdir(join(fixture.app, "themes"))).sort(), [
      "gruvbox-light-medium.json",
      "gruvbox-light-soft.json",
      "gruvbox-light.json",
      "gruvbox-medium.json",
      "gruvbox-soft.json",
      "gruvbox.json",
      "herdr-catppuccin-latte.json",
      "herdr-catppuccin.json",
      "herdr-vscode-dark-modern.json",
      "herdr-vscode-light-modern.json",
      "other-theme.json",
    ]);
    for (const name of ["main.js", "common.js", "links.js", "symbols.js"]) {
      assert.equal(
        await readFile(join(fixture.app, "mods", "wb-file-preview", "base", name), "utf8"),
        await readFile(join(fixture.repo, "mods", "ide-editor", name), "utf8"),
      );
    }
    assert.deepEqual(
      await fileMap(join(fixture.app, "mods", "wb-file-preview", "renderer")),
      await fileMap(join(fixture.repo, "runtime", "mermaid")),
    );
    await assertPreviewCheckTargets(fixture, 1);
    for (const mod of ["wb-history", "wb-session-restore", "wb-home", "wb-tab-menu", "wb-file-preview"]) {
      assert.deepEqual(
        await json(join(fixture.app, "mods", mod, "mod.json")),
        await json(join(fixture.repo, "mods", mod, "mod.json")),
        `${mod} is installed as a Quartz-owned mod`,
      );
    }
    const toolsSource = await readFile(join(fixture.app, "mods", "wb-tools", "main.js"), "utf8");
    assert.match(toolsSource, /child: "view-history", label: "历史"/);
    assert.match(toolsSource, /c === "history"\) showTool\("view-history"\)/);
    assert.deepEqual(
      await json(join(fixture.app, "mods", "usage-meter", "mod.json")),
      await json(join(fixture.repo, "mods", "usage-meter", "mod.json")),
    );
    const layout = await json(join(fixture.app, "layouts", "herdr-loom.json"));
    assert.equal(findNode(layout, "context"), null);
    assert.deepEqual(findNode(findNode(layout, "projects"), "usage")?.content, {
      mod: "usage-meter",
      props: { block: "usage", placement: "sidebar-bottom" },
    });
    await assertInstalled(runInstaller(fixture), fixture);
    await assertInstalledState(fixture);
    await assertPreviewCheckTargets(fixture, 2);
    assert.deepEqual(await runtimeCalls(fixture), [["chat"], ["chat"]]);
  } finally {
    await dispose(fixture);
  }
});

test("an upgrade preserves custom Modern themes, adds missing Modern themes, and leaves other themes alone", async () => {
  const fixture = await scratchInstall();
  try {
    const darkModern = '{"background":"#123456","user":"kept"}\n';
    await writeFile(join(fixture.app, "themes", "herdr-vscode-dark-modern.json"), darkModern);

    await assertInstalled(runInstaller(fixture), fixture);
    await assertInstalledState(fixture);
    assert.equal(await readFile(join(fixture.app, "themes", "herdr-vscode-dark-modern.json"), "utf8"), darkModern);
    assert.deepEqual(
      await json(join(fixture.app, "themes", "herdr-vscode-light-modern.json")),
      await json(join(fixture.repo, "themes", "herdr-vscode-light-modern.json")),
    );
  } finally {
    await dispose(fixture);
  }
});

test("a failed assembled preview precheck leaves app install inputs untouched", async () => {
  const fixture = await scratchInstall();
  try {
    const originalKeys = await readFile(join(fixture.app, "keys.json"), "utf8");
    const originalLayout = await readFile(join(fixture.app, "layouts", "other-layout.json"), "utf8");
    const result = runInstaller(fixture, [], { HERDR_TEST_REJECT_PREVIEW: "1" });
    assert.notEqual(result.status, 0, "the native precheck rejected the assembled preview");
    assert.equal(await readFile(join(fixture.app, "keys.json"), "utf8"), originalKeys);
    assert.equal(await readFile(join(fixture.app, "layouts", "other-layout.json"), "utf8"), originalLayout);
    assert.equal(await exists(join(fixture.app, "layouts", "herdr-loom.json")), false);
    assert.equal(await exists(join(fixture.app, "mods", "wb-file-preview")), false);
    const paths = await previewCheckPaths(fixture);
    assert.equal(paths.length, 1, "only the assembled source precheck ran");
    assert.notEqual(paths[0], join(fixture.app, "mods", "wb-file-preview"));
  } finally {
    await dispose(fixture);
  }
});

test("an assembly failure exits before replacing app files", async () => {
  const fixture = await scratchInstall();
  try {
    const originalKeys = await readFile(join(fixture.app, "keys.json"), "utf8");
    const originalLayout = await readFile(join(fixture.app, "layouts", "other-layout.json"), "utf8");
    await unlink(join(fixture.repo, "mods", "ide-editor", "main.js"));
    const result = runInstaller(fixture);
    assert.notEqual(result.status, 0, "assembly rejects a missing editor dependency");
    assert.equal(await readFile(join(fixture.app, "keys.json"), "utf8"), originalKeys);
    assert.equal(await readFile(join(fixture.app, "layouts", "other-layout.json"), "utf8"), originalLayout);
    assert.equal(await exists(join(fixture.app, "layouts", "herdr-loom.json")), false);
    assert.equal(await exists(join(fixture.app, "mods", "wb-file-preview")), false);
    assert.equal(await exists(fixture.checkLog), false, "native checks do not run after assembly fails");
  } finally {
    await dispose(fixture);
  }
});

test("reinstall refreshes Herdr Loom-owned usage-meter while preserving shared ide-* and local herdr-nvim mods", async () => {
  const fixture = await scratchInstall();
  try {
    const existingShared = join(fixture.app, "mods", "ide-editor");
    await mkdir(existingShared, { recursive: true });
    await writeFile(join(existingShared, "mod.json"), '{"title":"local editor copy"}\n');
    await writeFile(join(existingShared, "local-config.json"), '{"keep":true}\n');

    const localNvim = join(fixture.app, "mods", "herdr-nvim");
    await mkdir(localNvim, { recursive: true });
    await writeFile(join(localNvim, "mod.json"), '{"title":"user local herdr-nvim"}\n');

    const existingUsage = join(fixture.app, "mods", "usage-meter");
    await mkdir(existingUsage, { recursive: true });
    await writeFile(join(existingUsage, "mod.json"), '{"title":"stale usage copy"}\n');

    await assertInstalled(runInstaller(fixture), fixture);
    assert.equal(await readFile(join(existingShared, "mod.json"), "utf8"), '{"title":"local editor copy"}\n');
    assert.equal(await readFile(join(existingShared, "local-config.json"), "utf8"), '{"keep":true}\n');
    assert.equal(
      await readFile(join(fixture.app, "mods", "wb-file-preview", "base", "main.js"), "utf8"),
      await readFile(join(fixture.repo, "mods", "ide-editor", "main.js"), "utf8"),
      "file preview uses the repository editor source without replacing the local ide-editor mod",
    );
    assert.equal(await readFile(join(localNvim, "mod.json"), "utf8"), '{"title":"user local herdr-nvim"}\n');
    assert.deepEqual(
      await json(join(existingUsage, "mod.json")),
      await json(join(fixture.repo, "mods", "usage-meter", "mod.json")),
    );
  } finally {
    await dispose(fixture);
  }
});

test("installer output uses the Herdr Loom layout name and switch command", async () => {
  const fixture = await scratchInstall();
  try {
    const result = runInstaller(fixture);
    await assertInstalled(result, fixture);
    assert.match(result.stdout, /layouts\/herdr-loom\.json, layout:herdr-loom keys/);
    assert.match(result.stdout, /herdr-app do layout\.switch '\{"name":"herdr-loom"\}'/);
  } finally {
    await dispose(fixture);
  }
});

test("obsolete --integrations flags and unexpected arguments exit 2 with updated usage", async () => {
  const fixture = await scratchInstall();
  try {
    for (const args of [
      ["--integrations", "none"],
      ["--integrations", "chat"],
      ["--integrations", "nvim"],
      ["--integrations", "both"],
      ["--unknown"],
    ]) {
      const result = runInstaller(fixture, args);
      assert.equal(result.status, 2, `expected exit 2 for ${args.join(" ")}, got ${result.status}`);
      assert.match(result.stderr, /^usage: .*install-quartz\.sh\s*$/m);
      assert.doesNotMatch(result.stderr, /--integrations/);
    }
    assert.deepEqual(await runtimeCalls(fixture), []);
  } finally {
    await dispose(fixture);
  }
});

test("reinstalling over a local Nvim setup preserves other layout state and Herdr Loom shortcuts", async () => {
  const fixture = await scratchInstall();
  try {
    const localNvim = join(fixture.app, "mods", "herdr-nvim");
    await mkdir(localNvim, { recursive: true });
    await writeFile(join(localNvim, "mod.json"), '{"title":"user local herdr-nvim"}\n');

    await writeJson(join(fixture.app, "quartz-integrations.json"), { integrations: ["nvim"] });
    const externalLayout = {
      id: "external",
      floating: [{ id: "herdr-nvim-sync", content: { mod: "herdr-nvim", props: { role: "sync" } } }],
    };
    await writeJson(fixture.layoutTarget, externalLayout);
    await writeJson(fixture.keyTarget, {
      ...initialKeys,
      "layout:herdr-loom": {
        "cmd-shift-m": "user.loom.mark",
        "cmd-e": "mod.open:herdr-nvim",
        "cmd-o": "herdr-nvim.pick",
      },
    });

    await assertInstalled(runInstaller(fixture), fixture);
    await assertInstalledState(fixture, {
      "cmd-shift-m": "user.loom.mark",
      "cmd-e": "mod.open:herdr-nvim",
      "cmd-o": "herdr-nvim.pick",
    }, externalLayout);
    assert.equal(await readFile(join(localNvim, "mod.json"), "utf8"), '{"title":"user local herdr-nvim"}\n');

    await writeJson(join(fixture.app, "quartz-integrations.json"), { integrations: ["nvim"] });
    await writeJson(fixture.keyTarget, {
      ...initialKeys,
      "layout:herdr-loom": {
        "cmd-shift-m": "user.loom.mark",
        "cmd-e": "user.custom.editor",
        "cmd-o": "herdr-nvim.pick",
      },
    });
    await assertInstalled(runInstaller(fixture), fixture);
    await assertInstalledState(fixture, {
      "cmd-shift-m": "user.loom.mark",
      "cmd-e": "user.custom.editor",
      "cmd-o": "herdr-nvim.pick",
    }, externalLayout);
    assert.equal(await readFile(join(localNvim, "mod.json"), "utf8"), '{"title":"user local herdr-nvim"}\n');
  } finally {
    await dispose(fixture);
  }
});

test("a runtime failure does not replace the last successful layout or keys", async () => {
  const fixture = await scratchInstall();
  try {
    await assertInstalled(runInstaller(fixture), fixture);
    await assertInstalledState(fixture);
    const [beforeLayout, beforeKeys] = await Promise.all([
      json(join(fixture.app, "layouts", "herdr-loom.json")),
      json(join(fixture.app, "keys.json")),
    ]);

    const failed = runInstaller(fixture, [], {
      QUARTZ_TEST_RUNTIME_FAIL: "chat",
    });
    assert.notEqual(failed.status, 0, "the fixture should fail the runtime update");
    assert.match(failed.stderr, /fixture runtime failure/);
    assert.deepEqual(await json(join(fixture.app, "layouts", "herdr-loom.json")), beforeLayout);
    assert.deepEqual(await json(join(fixture.app, "keys.json")), beforeKeys);
    assert.equal((await readdir(fixture.app)).some((name) => name.startsWith(".quartz-install.")), false);
  } finally {
    await dispose(fixture);
  }
});
