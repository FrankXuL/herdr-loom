import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const extensionSource = new URL("../runtime/herdr-chat/host/myflicker-acp.js", import.meta.url);
const rewindImagesSource = new URL("../runtime/herdr-chat/host/rewind-images.js", import.meta.url);
const historyPathsSource = new URL("../runtime/providers/history-paths.mjs", import.meta.url);

async function installedExtension(root, appHome) {
  const hostDir = join(root, "elsewhere", "host");
  await mkdir(hostDir, { recursive: true });
  await mkdir(join(appHome, "data", "quartz", "providers"), { recursive: true });
  await copyFile(extensionSource, join(hostDir, "myflicker-acp.js"));
  await copyFile(rewindImagesSource, join(hostDir, "rewind-images.js"));
  await copyFile(historyPathsSource, join(appHome, "data", "quartz", "providers", "history-paths.mjs"));
  return import(pathToFileURL(join(hostDir, "myflicker-acp.js")).href);
}

test("an installed extension resolves data/quartz/providers/history-paths.mjs under a separate appHome", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "herdr-myflicker-extension-"));
  const appHome = join(root, "app-home");
  t.after(() => rm(root, { recursive: true, force: true }));
  const extension = await installedExtension(root, appHome);
  const expected = pathToFileURL(join(appHome, "data", "quartz", "providers", "history-paths.mjs")).href;

  assert.equal(extension.resolveHistoryPathsModuleUrl({ appHome }).href, expected);
  const paths = await extension.historyPathsModule({ appHome });
  assert.equal(paths.myflickerProjectSlug("/Users/example/project"), "users-example-project");

  const previous = process.env.HERDR_APP_HOME;
  process.env.HERDR_APP_HOME = appHome;
  try {
    assert.equal(extension.resolveHistoryPathsModuleUrl().href, expected, "HERDR_APP_HOME is honored without an explicit appHome");
  } finally {
    if (previous === undefined) delete process.env.HERDR_APP_HOME;
    else process.env.HERDR_APP_HOME = previous;
  }
});

test("the installed extension does not cache a failed or cross-appHome history-paths lookup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "herdr-myflicker-extension-cache-"));
  const firstHome = join(root, "first-app");
  const secondHome = join(root, "second-app");
  t.after(() => rm(root, { recursive: true, force: true }));
  const extension = await installedExtension(root, firstHome);

  const missing = join(root, "missing-app");
  await assert.rejects(extension.historyPathsModule({ appHome: missing }), /history-paths/);
  await mkdir(join(missing, "data", "quartz", "providers"), { recursive: true });
  await copyFile(historyPathsSource, join(missing, "data", "quartz", "providers", "history-paths.mjs"));
  assert.ok(await extension.historyPathsModule({ appHome: missing }), "a failed import is not cached forever");

  await mkdir(join(secondHome, "data", "quartz", "providers"), { recursive: true });
  await copyFile(historyPathsSource, join(secondHome, "data", "quartz", "providers", "history-paths.mjs"));
  const first = await extension.historyPathsModule({ appHome: firstHome });
  const second = await extension.historyPathsModule({ appHome: secondHome });
  assert.notEqual(first, second, "different appHome roots resolve different modules");
  assert.equal(await extension.historyPathsModule({ appHome: firstHome }), first, "successful imports stay cached per appHome");
});
