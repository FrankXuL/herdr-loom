import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { chmod, lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

// NUL keeps Host control messages outside Pi's command and model paths.
export const PI_REWIND_CONTROL_PREFIX = "\u0000herdr-loom:pi-rewind:apply:v1:";
export const PI_REWIND_LIST_CONTROL = "\u0000herdr-loom:pi-rewind:list:v1";
export const PI_REWIND_IMAGE_MARKER = "\u0000herdr-loom:pi-rewind:image:v1";

const LIST_WINDOW_MS = 30_000;
const PI_REWIND_EXTENSION_PATH = fileURLToPath(new URL("./pi-rewind-extension.mjs", import.meta.url));

function activeEntryIds(entries) {
  const byId = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry?.id === "string" && entry.id) byId.set(entry.id, entry);
  }
  const leafId = [...byId.keys()].at(-1);
  if (!leafId) return [];
  const reversed = [];
  const seen = new Set();
  let currentId = leafId;
  while (currentId) {
    if (seen.has(currentId)) throw new Error("Pi session history contains a parent cycle");
    seen.add(currentId);
    const current = byId.get(currentId);
    if (!current) throw new Error("Pi session history has a missing parent entry");
    reversed.push(currentId);
    currentId = typeof current.parentId === "string" && current.parentId ? current.parentId : null;
  }
  return reversed.reverse();
}

function busy(adapter, prompt) {
  return Boolean(prompt?.busy || adapter.host?.running);
}

function requireSessionFile(state) {
  if (typeof state?.sessionFile !== "string" || !state.sessionFile) {
    throw new Error("Pi rewind requires an active native session file");
  }
  return state.sessionFile;
}

async function stateOf(adapter) {
  if (!adapter.proc || typeof adapter.proc.request !== "function") throw new Error("Pi rewind is unavailable on this connection");
  return adapter.proc.request("get_state", {}, 15_000);
}

async function entriesOf(adapter) {
  const result = await adapter.proc.request("get_entries", {}, 15_000);
  if (!Array.isArray(result?.entries)) throw new Error("Pi could not reload its session entries");
  return result.entries;
}

function sameIds(left, right) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function imageContent(entry) {
  const content = entry?.message?.content;
  return Array.isArray(content) ? content.filter((part) => part && typeof part === "object"
    && ["image", "input_image", "image_url"].includes(part.type)) : [];
}

function usableImageData(part) {
  if (typeof part?.data !== "string" || !part.data || part.data.length > 32 * 1024 * 1024
    || !/^[A-Za-z0-9+/]+={0,2}$/u.test(part.data)) return false;
  return ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(part.mimeType);
}

function imageExtension(mimeType) {
  return ({ "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" })[mimeType] ?? null;
}

function sameImageContent(left, right) {
  return left.length === right.length && left.every((part, index) => part.type === right[index]?.type
    && part.mimeType === right[index]?.mimeType && part.data === right[index]?.data);
}

function messageTimestampMs(entry) {
  const timestamp = entry?.message?.timestamp;
  return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null;
}

/** Add Pi's persistent active-path rewind without changing the bundled Host. */
export function enhancePiRewindAdapter(adapter, {
  createRef = () => randomUUID().replaceAll("-", ""),
  imageCacheDir = join(tmpdir(), "herdr-chat-pi-rewind-images"),
  temporaryImageTtlMs = 120_000,
} = {}) {
  if (!adapter || typeof adapter.prompt !== "function" || typeof adapter.forkPoints !== "function"
    || typeof adapter.fork !== "function" || !adapter.opts || typeof adapter.opts !== "object") return adapter;
  if (adapter.herdrPiRewind) return adapter;

  const args = Array.isArray(adapter.opts.args) ? adapter.opts.args : [];
  const extensionIsLoaded = args.some((arg, index) => arg === "--extension" && args[index + 1] === PI_REWIND_EXTENSION_PATH);
  adapter.opts = {
    ...adapter.opts,
    args: extensionIsLoaded ? [...args] : [...args, "--extension", PI_REWIND_EXTENSION_PATH],
  };

  const originalPrompt = adapter.prompt.bind(adapter);
  const originalForkPoints = adapter.forkPoints.bind(adapter);
  const originalFork = adapter.fork.bind(adapter);
  const originalSwitchSession = typeof adapter.switchSession === "function" ? adapter.switchSession.bind(adapter) : null;
  let selected = new Map();
  let listingUntil = 0;
  let rewindOperation = null;
  let needsReload = false;
  let verifiedPath = null;
  let extensionCommand = null;

  const capabilities = { ...(adapter.capabilities ?? {}) };
  delete capabilities.piRewind;
  adapter.capabilities = capabilities;

  const originalStart = typeof adapter.start === "function" ? adapter.start.bind(adapter) : null;
  if (originalStart) {
    adapter.start = async function startWithPiRewindExtension(...args) {
      const result = await originalStart(...args);
      extensionCommand = null;
      try {
        const response = await adapter.proc.request("get_commands", {}, 15_000);
        const commands = Array.isArray(response?.commands) ? response.commands : [];
        extensionCommand = commands.map((command) => String(command?.name ?? "").replace(/^\//u, ""))
          .find((name) => /^herdr-pi-rewind-[a-f\d]{32}$/iu.test(name)) ?? null;
      } catch {
        extensionCommand = null;
      }
      const next = { ...(adapter.capabilities ?? {}) };
      if (extensionCommand) next.piRewind = true;
      else delete next.piRewind;
      adapter.capabilities = next;
      adapter.emit?.({ type: "capabilities", capabilities: { piRewind: Boolean(extensionCommand) } });
      return result;
    };
  }

  const originalCommands = typeof adapter.commands === "function" ? adapter.commands.bind(adapter) : null;
  if (originalCommands) {
    adapter.commands = async function commandsWithoutPiRewindInternalControl() {
      const commands = await originalCommands();
      return commands.filter((command) => !/^\/?herdr-pi-rewind-[a-f\d]{32}$/iu.test(String(command?.name ?? "")));
    };
  }

  adapter.forkPoints = async function forkPointsWithRewindSelection() {
    if (listingUntil < Date.now()) {
      listingUntil = 0;
      selected = new Map();
      return originalForkPoints();
    }
    listingUntil = 0;
    const beforeState = await stateOf(adapter);
    const sessionFile = requireSessionFile(beforeState);
    const entries = await entriesOf(adapter);
    const snapshotIds = activeEntryIds(entries);
    const nativePoints = await originalForkPoints();
    const afterState = await stateOf(adapter);
    const currentEntries = await entriesOf(adapter);
    const currentIds = activeEntryIds(currentEntries);
    if (requireSessionFile(afterState) !== sessionFile || !sameIds(currentIds, snapshotIds)) {
      throw new Error("The Pi history changed while loading rewind points");
    }
    const active = new Set(snapshotIds);
    const entryById = new Map(entries.filter((entry) => typeof entry?.id === "string" && entry.id).map((entry) => [entry.id, entry]));
    selected = new Map();
    const points = [];
    for (const point of nativePoints) {
      if (typeof point?.id !== "string" || !point.id || !active.has(point.id)) continue;
      const entry = entryById.get(point.id);
      if (entry?.type !== "message" || entry.message?.role !== "user") continue;
      const ref = createRef();
      if (typeof ref !== "string" || !ref || ref.includes("~") || /\s/u.test(ref)
        || [...selected.values()].some((item) => item.ref === ref)) {
        throw new Error("Pi rewind could not create a unique selection reference");
      }
      const timestampMs = messageTimestampMs(entry);
      const images = imageContent(entry);
      const imageFiles = images.flatMap((part) => {
        const extension = imageExtension(part.mimeType);
        return usableImageData(part) && extension
          ? [{ path: resolve(imageCacheDir, `${randomUUID().replaceAll("-", "")}${extension}`) }]
          : [];
      });
      const imageRef = images.length
        ? `#${images.length}:${encodeURIComponent(JSON.stringify(imageFiles.map((file) => file.path)))}`
        : "";
      const id = `${ref}${timestampMs === null ? "" : `:${timestampMs}`}~${encodeURIComponent(point.id).replaceAll("~", "%7E")}${imageRef}`;
      selected.set(id, { ref, sessionFile, entryId: point.id, snapshotIds, images, imageFiles });
      const text = String(point.text ?? "");
      points.push({ id, text: `${text}${images.length ? PI_REWIND_IMAGE_MARKER : ""}` });
    }
    return points;
  };

  adapter.fork = function forkWithOpaqueRewindPoint(point) {
    const selection = selected.get(point);
    if (!selection) return originalFork(point);
    selected.delete(point);
    return (async () => {
      const state = await stateOf(adapter);
      if (requireSessionFile(state) !== selection.sessionFile) throw new Error("That Pi fork point belongs to a session that is no longer open");
      const entries = await entriesOf(adapter);
      if (!sameIds(activeEntryIds(entries), selection.snapshotIds)) throw new Error("The Pi history changed; load the fork list again");
      return originalFork(selection.entryId);
    })();
  };

  async function rewind(reference) {
    const selection = selected.get(reference);
    selected = new Map(); // A retry after a lost reply cannot navigate twice or reuse another point from this list.
    if (!selection) throw new Error("This Pi rewind selection is invalid or expired; load the list again");
    if (busy(adapter)) throw new Error("Wait until Pi is done before rewinding");
    const beforeState = await stateOf(adapter);
    if (requireSessionFile(beforeState) !== selection.sessionFile) {
      throw new Error("The Pi session changed; load the rewind list again");
    }
    const beforeEntries = await entriesOf(adapter);
    const beforeIds = activeEntryIds(beforeEntries);
    if (!sameIds(beforeIds, selection.snapshotIds)) throw new Error("The Pi history changed; load the rewind list again");
    const targetIndex = beforeIds.indexOf(selection.entryId);
    const target = beforeEntries.find((entry) => entry?.id === selection.entryId);
    if (targetIndex < 0 || target?.type !== "message" || target.message?.role !== "user") {
      throw new Error("The Pi rewind point is no longer an active user message");
    }
    if (!sameImageContent(imageContent(target), selection.images)) {
      throw new Error("The Pi history changed; load the rewind list again");
    }

    if (!extensionCommand || adapter.capabilities?.piRewind !== true) {
      throw new Error("Pi rewind is unavailable because its native extension is not loaded");
    }
    const operationId = selection.ref;
    const operation = (async () => {
      try {
        await adapter.proc.request("prompt", {
          message: `/${extensionCommand} ${encodeURIComponent(operationId)} ${encodeURIComponent(selection.entryId)}`,
        }, 60_000);
        const afterState = await stateOf(adapter);
        if (requireSessionFile(afterState) !== selection.sessionFile) {
          throw new Error("The Pi session changed while rewinding");
        }
        const afterEntries = await entriesOf(adapter);
        const marker = afterEntries.find((entry) => entry?.type === "custom" && entry.customType === "herdr-pi-rewind"
          && entry.data?.operationId === operationId && entry.data?.targetId === selection.entryId);
        if (!marker || typeof marker.id !== "string" || !marker.id) {
          throw new Error("Pi did not persist the rewind position; the current history must be reloaded before sending");
        }
        const actualIds = activeEntryIds(afterEntries);
        const expectedIds = [...selection.snapshotIds.slice(0, targetIndex), marker.id];
        if (!sameIds(actualIds, expectedIds)) {
          throw new Error("Pi rewind returned an unexpected active path; the current history must be reloaded before sending");
        }
        verifiedPath = { sessionFile: selection.sessionFile, ids: actualIds };
        needsReload = false;
        if (selection.imageFiles.length) {
          let cacheReady = false;
          try {
            try { await mkdir(imageCacheDir, { mode: 0o700 }); }
            catch (error) { if (error?.code !== "EEXIST") throw error; }
            const directory = await lstat(imageCacheDir);
            if (!directory.isDirectory() || directory.isSymbolicLink()
              || (typeof process.getuid === "function" && directory.uid !== process.getuid())) throw new Error("Pi rewind image cache is not private");
            await chmod(imageCacheDir, 0o700);
            cacheReady = true;
          } catch {}
          if (cacheReady) for (let index = 0; index < selection.imageFiles.length; index++) {
            const file = selection.imageFiles[index];
            const image = selection.images.filter(usableImageData)[index];
            try {
              await writeFile(file.path, Buffer.from(image.data, "base64"), { flag: "wx", mode: 0o600 });
              const timer = setTimeout(() => {
                unlink(file.path).catch(() => {});
              }, temporaryImageTtlMs);
              timer.unref?.();
            } catch (error) {
              if (error?.code !== "EEXIST") await unlink(file.path).catch(() => {});
            }
          }
        }
        return { disposition: "handled" };
      } catch (error) {
        needsReload = true;
        throw error;
      }
    })();
    rewindOperation = operation;
    try {
      return await operation;
    } finally {
      if (rewindOperation === operation) rewindOperation = null;
    }
  }

  adapter.prompt = async function promptWithPiRewindControl(prompt) {
    const text = typeof prompt?.text === "string" ? prompt.text : "";
    if (/^\/?herdr-pi-rewind(?:-|(?:\s|$))/iu.test(text)) {
      throw new Error("Pi rewind extension commands are internal to Loom");
    }
    const isControl = text === PI_REWIND_LIST_CONTROL || text.startsWith(PI_REWIND_CONTROL_PREFIX)
      || text.startsWith("\u0000herdr-loom:pi-rewind:");
    if (!isControl) {
      if (needsReload) throw new Error("Pi's rewound history must be reloaded before sending");
      return originalPrompt(prompt);
    }
    if (prompt.images?.length) throw new Error("Pi rewind control messages cannot include attachments");
    if (busy(adapter, prompt)) throw new Error("Wait until Pi is done before rewinding");
    if (!extensionCommand || adapter.capabilities?.piRewind !== true) {
      throw new Error("Pi rewind is unavailable because its native extension is not loaded");
    }
    if (text === PI_REWIND_LIST_CONTROL) {
      listingUntil = Date.now() + LIST_WINDOW_MS;
      selected = new Map();
      return { disposition: "handled" };
    }
    if (!text.startsWith(PI_REWIND_CONTROL_PREFIX)) throw new Error("Invalid Pi rewind control message");
    return rewind(text.slice(PI_REWIND_CONTROL_PREFIX.length));
  };

  if (originalSwitchSession) {
    adapter.switchSession = async function switchSessionAfterRewind(path) {
      if (rewindOperation) await rewindOperation.catch(() => {});
      listingUntil = 0;
      selected = new Map();
      const beforeState = await stateOf(adapter);
      const beforeFile = typeof beforeState?.sessionFile === "string" ? beforeState.sessionFile : null;
      const result = await originalSwitchSession(path);
      const state = await stateOf(adapter);
      const activeFile = requireSessionFile(state);
      if (activeFile !== path) throw new Error("Pi could not verify the switched native session");
      const ids = activeEntryIds(await entriesOf(adapter));
      if (verifiedPath?.sessionFile === path && !sameIds(ids, verifiedPath.ids)) {
        needsReload = true;
        throw new Error("Pi reopened an unexpected active path; reload the current history before sending");
      }
      if (beforeFile !== path) verifiedPath = null;
      needsReload = false;
      return result;
    };
  }

  adapter.herdrPiRewind = true;
  return adapter;
}
