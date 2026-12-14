import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { getProvider, providerStatuses, resolveProviderCommand } from "../runtime/providers/registry.mjs";
import { loadProviderFactories } from "../runtime/herdr-chat/host/providers-loader.js";

async function executable(file) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "#!/bin/sh\nexit 0\n");
  await chmod(file, 0o755);
  return file;
}

async function withHome(home, fn) {
  const previousHome = process.env.HOME;
  const previousConfig = process.env.TAKUMI_CONFIG_HOME;
  process.env.HOME = home;
  delete process.env.TAKUMI_CONFIG_HOME;
  try {
    return await fn();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousConfig === undefined) delete process.env.TAKUMI_CONFIG_HOME;
    else process.env.TAKUMI_CONFIG_HOME = previousConfig;
  }
}

function envWith(pathValue, extra = {}) {
  return { PATH: pathValue, ...extra };
}

test("prefers a user-installed MyFlicker 2.x binary over a legacy PATH entry", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "quartz-myflicker-discovery-"));
  const legacyDir = join(home, "legacy-bin");
  const legacy = await executable(join(legacyDir, "myflicker"));
  const installed = await executable(join(home, ".myflicker", "bin", "myflicker"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const provider = getProvider("myflicker", { appHome: join(home, "empty-app") });
  assert.equal(resolveProviderCommand(provider, { env: envWith(legacyDir), home }), installed);
  assert.equal(resolveProviderCommand(provider, { env: envWith(legacyDir), home, cwd: home }), installed);

  await withHome(home, async () => {
    const factories = await loadProviderFactories({ appHome: join(home, "app") });
    assert.equal(factories.myflicker.executable, installed);
  });

  assert.equal(legacy.startsWith(legacyDir), true);
});

test("HERDR_CHAT_MYFLICKER still takes precedence over 2.x auto-discovery", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "quartz-myflicker-env-"));
  const legacyDir = join(home, "legacy-bin");
  await executable(join(legacyDir, "myflicker"));
  await executable(join(home, ".myflicker", "bin", "myflicker"));
  const explicit = await executable(join(home, "custom", "myflicker-custom"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const provider = getProvider("myflicker", { appHome: join(home, "empty-app") });
  const env = envWith(legacyDir, { HERDR_CHAT_MYFLICKER: explicit });
  assert.equal(resolveProviderCommand(provider, { env, home }), explicit);

  await withHome(home, async () => {
    const previous = process.env.HERDR_CHAT_MYFLICKER;
    process.env.HERDR_CHAT_MYFLICKER = explicit;
    try {
      const factories = await loadProviderFactories({ appHome: join(home, "app") });
      assert.equal(factories.myflicker.executable, explicit);
    } finally {
      if (previous === undefined) delete process.env.HERDR_CHAT_MYFLICKER;
      else process.env.HERDR_CHAT_MYFLICKER = previous;
    }
  });
});

test("a user provider-registry command override beats 2.x auto-discovery", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "quartz-myflicker-registry-"));
  const appHome = join(home, "app");
  const legacyDir = join(home, "legacy-bin");
  await executable(join(legacyDir, "myflicker"));
  await executable(join(home, ".myflicker", "bin", "myflicker"));
  const registryCommand = await executable(join(home, "registry", "myflicker-local"));
  const config = join(appHome, "data", "quartz", "providers.json");
  await mkdir(join(appHome, "data", "quartz"), { recursive: true });
  await writeFile(config, JSON.stringify({ providers: [{ id: "myflicker", command: registryCommand }] }));
  t.after(() => rm(home, { recursive: true, force: true }));

  const provider = getProvider("myflicker", { appHome });
  assert.equal(resolveProviderCommand(provider, { env: envWith(legacyDir), home }), registryCommand);

  await withHome(home, async () => {
    const factories = await loadProviderFactories({ appHome });
    assert.equal(factories.myflicker.executable, registryCommand);
    assert.equal(factories.myflicker.command, "myflicker-local");
  });
});

test("falls back to the regular PATH lookup when no 2.x binary is installed", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "quartz-myflicker-fallback-"));
  const legacyDir = join(home, "legacy-bin");
  const legacy = await executable(join(legacyDir, "myflicker"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const provider = getProvider("myflicker", { appHome: join(home, "empty-app") });
  assert.equal(resolveProviderCommand(provider, { env: envWith(legacyDir), home }), legacy);

  await withHome(home, async () => {
    const factories = await loadProviderFactories({ appHome: join(home, "app") });
    assert.equal(factories.myflicker.executable, "myflicker", "without discovery the registry keeps the bare command");
  });
});

test("discovery replaces only a stale install command, never a configured settings command", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "quartz-myflicker-install-"));
  const appHome = join(home, "app");
  const installed = await executable(join(home, ".myflicker", "bin", "myflicker"));
  const installFile = join(appHome, "mods", "chat", "config.json");
  const settingsFile = join(appHome, "data", "herdr-chat", "settings.json");
  await mkdir(join(appHome, "mods", "chat"), { recursive: true });
  await writeFile(installFile, JSON.stringify({ myflicker: "/stale/myflicker" }));
  t.after(() => rm(home, { recursive: true, force: true }));

  await withHome(home, async () => {
    const automatic = await loadProviderFactories({ appHome });
    const replaced = automatic.myflicker.create({ cwd: home, args: [], command: "/stale/myflicker" });
    assert.equal(replaced.opts.command, installed);

    await mkdir(join(appHome, "data", "herdr-chat"), { recursive: true });
    await writeFile(settingsFile, JSON.stringify({ myflicker: { command: "/configured/myflicker" } }));
    const configured = await loadProviderFactories({ appHome });
    const preserved = configured.myflicker.create({ cwd: home, args: [], command: "/configured/myflicker" });
    assert.equal(preserved.opts.command, "/configured/myflicker");
  });
});

test("a1d9647-style command-name install records resolve to the discovered executable", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "quartz-myflicker-named-install-"));
  const appHome = join(home, "app");
  const installed = await executable(join(home, ".myflicker", "bin", "myflicker"));
  const installFile = join(appHome, "mods", "chat", "config.json");
  await mkdir(join(appHome, "mods", "chat"), { recursive: true });
  await writeFile(installFile, JSON.stringify({ myflicker: "myflicker" }));
  t.after(() => rm(home, { recursive: true, force: true }));

  const record = providerStatuses({ appHome: join(home, "empty-app"), env: { PATH: "" }, home }).find((item) => item.id === "myflicker");
  assert.equal(record.command, "myflicker");
  assert.equal(record.resolvedCommand, installed, "the registry record exposes the discovered 2.x path");

  await withHome(home, async () => {
    const factories = await loadProviderFactories({ appHome });
    const adapter = factories.myflicker.create({ cwd: home, args: [], command: "myflicker" });
    assert.equal(adapter.opts.command, installed, "the host resolves the recorded command name at start");

    const stalePathAdapter = factories.myflicker.create({ cwd: home, args: [], command: "/legacy/nvm/bin/myflicker" });
    assert.equal(stalePathAdapter.opts.command, installed, "a stale same-name PATH binary passed by an older client cache upgrades to 2.x");

    const customBinary = factories.myflicker.create({ cwd: home, args: [], command: "/custom/bin/myflicker-alt" });
    assert.equal(customBinary.opts.command, "/custom/bin/myflicker-alt", "an explicit differently named binary is still respected");
  });
});
