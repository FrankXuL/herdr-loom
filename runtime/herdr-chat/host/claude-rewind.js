import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { claudeRewindImageContent, materializeRewindImageFiles, rewindImageFilesForContent, usableRewindImage } from "./rewind-images.js";
import {
  CODEX_REWIND_CONTROL_PREFIX,
  CODEX_REWIND_LIST_CONTROL,
  CODEX_REWIND_IMAGE_MARKER,
} from "./codex-rewind.js";

export const CLAUDE_REWIND_LIST_CONTROL = CODEX_REWIND_LIST_CONTROL.replace("codex-rewind", "claude-rewind");
export const CLAUDE_REWIND_CONTROL_PREFIX = CODEX_REWIND_CONTROL_PREFIX.replace("codex-rewind", "claude-rewind");
export const CLAUDE_REWIND_IMAGE_MARKER = CODEX_REWIND_IMAGE_MARKER.replace("codex-rewind", "claude-rewind");

const LIST_WINDOW_MS = 10_000;
const IMAGE_CACHE_DIR = join(tmpdir(), "herdr-chat-rewind-images");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let aliasWriteTail = Promise.resolve();

function busy(adapter, prompt) {
  return Boolean(prompt?.busy || adapter.activeTurn || adapter.turnStarting || adapter.mapper?.running || adapter.mapper?.aborting);
}

function sessionPathNear(sourcePath, id) {
  return join(dirname(sourcePath), `${id}.jsonl`);
}

function sessionIdOf(path) {
  return basename(path).replace(/\.jsonl$/, "");
}

function pointSnapshot(points) {
  return points.map((point) => ({ id: point.id, text: point.text, timestampMs: point.timestampMs ?? null }));
}

function timestampMs(value) {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function userEvents(history) {
  return (Array.isArray(history) ? history : [])
    .filter((event) => event?.type === "user_message" && typeof event.text === "string" && !/^\/compact(?:\s|$)/.test(event.text));
}

async function nativeImageIndex(path) {
  const text = await textAt(path);
  const index = new Map();
  if (typeof text !== "string") return index;
  for (const line of text.split(/\r?\n/u)) {
    if (!line) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record?.type === "user" && typeof record.uuid === "string") index.set(record.uuid, claudeRewindImageContent(record));
  }
  return index;
}

async function nativeImagesAt(path, nativeId) {
  return (await nativeImageIndex(path)).get(nativeId) ?? [];
}

function cleanPointText(text) {
  return String(text ?? "").split(CLAUDE_REWIND_IMAGE_MARKER).join("").trim();
}

function withImageMarkers(points, history) {
  const events = userEvents(history);
  const visiblePoints = points.filter((point) => !/^\/compact(?:\s|$)/.test(String(point?.text ?? "")));
  const mappedEvents = events.length === visiblePoints.length && visiblePoints.every((point, index) =>
    cleanPointText(point?.text) === events[index]?.text);
  let eventIndex = 0;
  return points.map((point) => {
    const text = String(point?.text ?? "");
    const compact = /^\/compact(?:\s|$)/.test(text);
    const event = compact || !mappedEvents ? null : events[eventIndex++];
    const marker = Number(event?.images) > 0 ? `${text ? "\n" : ""}${CLAUDE_REWIND_IMAGE_MARKER}` : "";
    const time = mappedEvents ? timestampMs(event?.ts) : null;
    return { id: point.id, text: `${text}${marker}`, timestampMs: time };
  });
}

function samePoints(left, right) {
  return left.length === right.length && left.every((point, index) =>
    point.id === right[index]?.id && point.text === right[index]?.text && point.timestampMs === right[index]?.timestampMs);
}

function readRecoveryDraft(value, cleanRewindPointText) {
  const cleaned = typeof cleanRewindPointText === "function"
    ? cleanRewindPointText(value, "claude")
    : { text: cleanPointText(value), requiresAttachments: String(value ?? "").includes(CLAUDE_REWIND_IMAGE_MARKER) };
  return { text: cleaned.text, requiresAttachments: cleaned.requiresAttachments, images: [], quotes: [] };
}

async function textAt(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function writeWithCompareAndSwap(path, text, expected) {
  const previous = aliasWriteTail;
  let release;
  aliasWriteTail = new Promise((resolve) => { release = resolve; });
  await previous;
  let temporary = null;
  try {
    if (await textAt(path) !== expected) throw Object.assign(new Error("rewind alias changed during write"), { conflict: true });
    await mkdir(dirname(path), { recursive: true });
    temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
    if (await textAt(path) !== expected) throw Object.assign(new Error("rewind alias changed during write"), { conflict: true });
    await rename(temporary, path);
    temporary = null;
  } finally {
    if (temporary) await unlink(temporary).catch(() => {});
    release();
  }
}

export function enhanceClaudeRewindAdapter(adapter, {
  createRef = () => randomUUID(),
  stateFile,
  rewindModuleUrl,
} = {}) {
  if (!adapter || typeof adapter.prompt !== "function" || typeof adapter.forkPoints !== "function"
    || typeof adapter.fork !== "function" || typeof adapter.restart !== "function"
    || typeof adapter.switchSession !== "function" || typeof adapter.history !== "function"
    || typeof adapter.start !== "function" || typeof adapter.emit !== "function"
    || typeof stateFile !== "string" || !stateFile || typeof rewindModuleUrl !== "string" || !rewindModuleUrl) return adapter;
  if (adapter.herdrClaudeRewind) return adapter;

  const originalPrompt = adapter.prompt.bind(adapter);
  const originalForkPoints = adapter.forkPoints.bind(adapter);
  const originalFork = adapter.fork.bind(adapter);
  const originalRestart = adapter.restart.bind(adapter);
  const originalSwitchSession = adapter.switchSession.bind(adapter);
  const originalStart = adapter.start.bind(adapter);
  const originalHistory = adapter.history.bind(adapter);
  const originalEmit = adapter.emit.bind(adapter);
  const selected = new Map();
  let listingUntil = 0;
  let rewindOperation = null;
  let rewindPathAlias = null;
  let plannedFork = null;
  let rollbackPath = null;
  let holdSessionEvents = false;
  let heldSessionEvents = [];
  let rewindModulePromise = null;

  async function moduleApi() {
    rewindModulePromise ??= import(rewindModuleUrl);
    return rewindModulePromise;
  }

  async function aliasStore() {
    const { RewindSessionAliases } = await moduleApi();
    const store = new RewindSessionAliases({
      path: stateFile,
      io: { readFile: textAt, write: writeWithCompareAndSwap },
    });
    await store.load();
    return store;
  }

  function publishSession(path) {
    const match = heldSessionEvents.filter((event) => event.file === path).at(-1);
    heldSessionEvents = [];
    holdSessionEvents = false;
    if (match) originalEmit(match);
  }

  adapter.emit = function emitWithRewindGate(event) {
    if (holdSessionEvents && event?.type === "session") {
      heldSessionEvents.push(event);
      return;
    }
    return originalEmit(event);
  };
  adapter.capabilities = { ...(adapter.capabilities ?? {}), claudeRewind: true };

  async function effectivePointList() {
    const visiblePath = adapter.file;
    const visibleId = adapter.sessionId;
    if (typeof visiblePath !== "string" || !visiblePath || typeof visibleId !== "string" || !visibleId) {
      return { visiblePath, visibleId, forkSourcePath: visiblePath, forkSourceId: visibleId, points: [] };
    }
    const pending = adapter.forked?.file === visiblePath && !existsSync(visiblePath) ? adapter.forked : null;
    const forkSourcePath = pending?.fromFile ?? visiblePath;
    const forkSourceId = pending?.from ?? visibleId;
    const beforeFile = adapter.file;
    const beforeId = adapter.sessionId;
    let points;
    try {
      if (pending) {
        adapter.file = forkSourcePath;
        adapter.sessionId = forkSourceId;
      }
      points = await originalForkPoints();
    } finally {
      adapter.file = beforeFile;
      adapter.sessionId = beforeId;
    }
    if (adapter.file !== visiblePath || adapter.sessionId !== visibleId) throw new Error("The Claude session changed while loading rewind points");
    if (pending) {
      const cut = typeof pending.beforeTurnId === "string" ? points.findIndex((point) => point.id === pending.beforeTurnId) : -1;
      if (cut < 0) throw new Error("The pending Claude rewind cutpoint is no longer in its source session");
      points = points.slice(0, cut);
    }
    const history = await originalHistory();
    return {
      visiblePath,
      visibleId,
      forkSourcePath,
      forkSourceId,
      points: withImageMarkers(points, history),
    };
  }

  async function verifyPendingHistory(recovery) {
    const sourcePath = recovery.forkSourcePath ?? recovery.sourcePath;
    const sourceId = recovery.forkSourceId ?? recovery.sourceId;
    if (typeof sourcePath !== "string" || !sourcePath || !existsSync(sourcePath)) throw new Error("The source Claude session for this rewind is unavailable");
    const beforeFile = adapter.file;
    const beforeId = adapter.sessionId;
    let points;
    try {
      adapter.file = sourcePath;
      adapter.sessionId = sourceId;
      points = await originalForkPoints();
    } finally {
      adapter.file = beforeFile;
      adapter.sessionId = beforeId;
    }
    const cut = points.findIndex((point) => point.id === recovery.beforeTurnId);
    if (cut < 0) throw new Error("The saved Claude rewind cutpoint is no longer in its source session");
    const expected = points.slice(0, cut).map((point) => cleanPointText(point.text));
    const actual = userEvents(await originalHistory()).map((event) => event.text);
    if (actual.length !== expected.length || actual.some((text, index) => text !== expected[index])) {
      throw new Error("Claude did not restore the saved retained history");
    }
    if (recovery.beforeAssistantId) {
      if (adapter.forked?.fromFile !== sourcePath || adapter.forked?.at !== recovery.beforeAssistantId) {
        throw new Error("Claude did not restore the saved native fork checkpoint");
      }
    } else if (actual.length) throw new Error("Claude did not restore the saved empty history");
  }

  async function verifyMaterializedReplacement(recovery) {
    const sourcePath = recovery.forkSourcePath ?? recovery.sourcePath;
    const sourceId = recovery.forkSourceId ?? recovery.sourceId;
    if (typeof sourcePath !== "string" || !sourcePath || !existsSync(sourcePath)) throw new Error("The source Claude session for this rewind is unavailable");
    const beforeFile = adapter.file;
    const beforeId = adapter.sessionId;
    let sourcePoints;
    try {
      adapter.file = sourcePath;
      adapter.sessionId = sourceId;
      sourcePoints = await originalForkPoints();
    } finally {
      adapter.file = beforeFile;
      adapter.sessionId = beforeId;
    }
    const cut = sourcePoints.findIndex((point) => point.id === recovery.beforeTurnId);
    if (cut < 0) throw new Error("The saved Claude rewind cutpoint is no longer in its source session");
    const prefix = sourcePoints.slice(0, cut);
    const actual = await originalForkPoints();
    const prefixMatches = prefix.every((point, index) => actual[index]?.id === point.id && actual[index]?.text === point.text);
    const removedTurnSurvived = sourcePoints.slice(cut).some((point) => actual.some((current) => current.id === point.id));
    if (!prefixMatches || actual.length <= prefix.length || removedTurnSurvived) {
      throw new Error("The materialized Claude replacement does not match its saved rewind boundary");
    }
  }

  adapter.start = async function startWithClaudeRewindRecovery(session, host) {
    // A failed alias write must still let the active rewind roll back to its
    // original session, even when the state file itself is unreadable.
    if (rollbackPath && session === rollbackPath) return originalStart(session, host);
    const store = await aliasStore();
    const recovery = store.recovery("claude", session);
    if (!recovery || recovery.replacementPath !== session || recovery.replacementId !== sessionIdOf(session)) {
      return originalStart(session, host);
    }
    holdSessionEvents = true;
    heldSessionEvents = [];
    try {
      let result;
      if (existsSync(session)) {
        adapter.forked = null;
        result = await originalStart(session, host);
        await verifyMaterializedReplacement(recovery);
        await store.link("claude", recovery.sourcePath, session, { ...recovery, pending: false });
      } else {
        const forkSourcePath = recovery.forkSourcePath ?? recovery.sourcePath;
        const forkSourceId = recovery.forkSourceId ?? recovery.sourceId;
        adapter.forked = recovery.beforeAssistantId ? {
          from: forkSourceId,
          fromFile: forkSourcePath,
          at: recovery.beforeAssistantId,
          file: session,
          beforeTurnId: recovery.beforeTurnId,
        } : null;
        result = await originalStart(session, host);
        await verifyPendingHistory(recovery);
      }
      publishSession(session);
      return result;
    } catch (error) {
      heldSessionEvents = [];
      holdSessionEvents = false;
      throw error;
    }
  };

  adapter.restart = function restartWithPlannedClaudeFork(session) {
    if (!plannedFork) return originalRestart(session);
    const { sourcePath, replacementId, targetTurnId } = plannedFork;
    plannedFork = null;
    const path = sessionPathNear(typeof session === "string" && session ? session : sourcePath, replacementId);
    if (adapter.forked && typeof session === "string" && adapter.forked.file === session) {
      adapter.forked.file = path;
      adapter.forked.beforeTurnId = targetTurnId;
    }
    return originalRestart(path);
  };

  adapter.forkPoints = async function forkPointsWithClaudeRewindSelection() {
    if (listingUntil < Date.now()) {
      listingUntil = 0;
      selected.clear();
      return originalForkPoints();
    }
    listingUntil = 0;
    const current = await effectivePointList();
    if (!current.visiblePath || !current.visibleId) return [];
    const snapshot = pointSnapshot(current.points);
    selected.clear();
    const imageIndex = current.points.some((point) => String(point.text ?? "").includes(CLAUDE_REWIND_IMAGE_MARKER))
      ? await nativeImageIndex(current.forkSourcePath) : new Map();
    const listed = [];
    for (const point of current.points) {
      const ref = createRef();
      if (typeof ref !== "string" || !UUID.test(ref) || selected.has(ref)) {
        throw new Error("Claude rewind could not create a unique replacement session ID");
      }
      const allImages = imageIndex.get(point.id) ?? [];
      const images = allImages.filter(usableRewindImage);
      const imageFiles = rewindImageFilesForContent(images, IMAGE_CACHE_DIR);
      const timestampedRef = Number.isSafeInteger(point.timestampMs) ? `${ref}:${point.timestampMs}` : ref;
      const requiresAttachments = String(point.text ?? "").includes(CLAUDE_REWIND_IMAGE_MARKER) || allImages.length > 0;
      const imageCount = Math.max(allImages.length, requiresAttachments ? 1 : 0);
      const imageRef = imageCount ? `#${imageCount}:${encodeURIComponent(JSON.stringify(imageFiles.map((file) => file.path)))}` : "";
      const id = `${timestampedRef}~${encodeURIComponent(point.id)}${imageRef}`;
      selected.set(id, { ...current, ref, nativeId: point.id, text: point.text, timestampMs: point.timestampMs ?? null, snapshot, nativeImages: allImages, images, imageFiles, imageCount });
      const cleanText = cleanPointText(point.text);
      listed.push({ id, text: `${cleanText}${requiresAttachments ? `${cleanText ? "\n" : ""}${CLAUDE_REWIND_IMAGE_MARKER}` : ""}` });
    }
    return listed;
  };

  adapter.fork = function forkWithClaudeRewindPoint(point) {
    const selection = selected.get(point);
    if (!selection) return originalFork(point);
    selected.delete(point);
    if (adapter.sessionId !== selection.visibleId || adapter.file !== selection.visiblePath) {
      return Promise.reject(new Error("That Claude fork point belongs to a session that is no longer open"));
    }
    return originalFork(selection.nativeId);
  };

  async function applyRewind(ref) {
    const selection = selected.get(ref);
    selected.delete(ref);
    if (!selection) throw new Error("This Claude rewind selection is invalid or expired; load the list again");
    if (busy(adapter)) throw new Error("Wait until Claude Code is done before rewinding");
    if (adapter.sessionId !== selection.visibleId || adapter.file !== selection.visiblePath) {
      throw new Error("The Claude session changed; load the rewind list again");
    }
    const current = await effectivePointList();
    if (adapter.sessionId !== selection.visibleId || adapter.file !== selection.visiblePath
      || !samePoints(pointSnapshot(current.points), selection.snapshot)) {
      throw new Error("The Claude history changed; load the rewind list again");
    }
    const targetIndex = current.points.findIndex((point) => point.id === selection.nativeId);
    if (targetIndex < 0) throw new Error("The selected Claude message is no longer in this session");
    if (selection.imageCount) {
      const latestImages = await nativeImagesAt(selection.forkSourcePath, selection.nativeId);
      if (JSON.stringify(latestImages) !== JSON.stringify(selection.nativeImages)) {
        throw new Error("The selected Claude attachments changed; load the rewind list again");
      }
    }
    const replacementPath = sessionPathNear(selection.forkSourcePath, selection.ref);
    const previousFork = adapter.forked;
    holdSessionEvents = true;
    heldSessionEvents = [];
    if (adapter.file !== selection.forkSourcePath) {
      adapter.file = selection.forkSourcePath;
      adapter.sessionId = selection.forkSourceId;
    }
    plannedFork = { sourcePath: selection.forkSourcePath, replacementId: selection.ref, targetTurnId: selection.nativeId };
    try {
      await originalFork(selection.nativeId);
      if (adapter.file !== replacementPath || adapter.sessionId !== selection.ref) {
        throw new Error("Claude created an unexpected replacement session");
      }
      const beforeAssistantId = typeof adapter.forked?.at === "string" && adapter.forked.at ? adapter.forked.at : null;
      if (targetIndex === 0 && beforeAssistantId !== null || targetIndex > 0 && !beforeAssistantId) {
        throw new Error("Claude did not select the expected native assistant checkpoint");
      }
      if (adapter.forked) adapter.forked.beforeTurnId = selection.nativeId;
      const expectedTexts = current.points.slice(0, targetIndex).map((point) => cleanPointText(point.text));
      const actualTexts = userEvents(await originalHistory()).map((event) => event.text);
      if (actualTexts.length !== expectedTexts.length || actualTexts.some((text, index) => text !== expectedTexts[index])) {
        throw new Error("Claude returned an unexpected retained history");
      }
      const api = await moduleApi();
      const metadata = {
        sourceId: selection.visibleId,
        beforeTurnId: selection.nativeId,
        beforeAssistantId,
        replacementId: selection.ref,
        pending: true,
        forkSourcePath: selection.forkSourcePath,
        forkSourceId: selection.forkSourceId,
        draft: readRecoveryDraft(selection.text, api.cleanRewindPointText),
      };
      const store = await aliasStore();
      await store.link("claude", selection.visiblePath, replacementPath, metadata);
      await materializeRewindImageFiles(selection.images, selection.imageFiles, { imageCacheDir: IMAGE_CACHE_DIR });
      rewindPathAlias = { from: selection.visiblePath, to: replacementPath, replacementId: selection.ref };
      publishSession(replacementPath);
      return { disposition: "handled" };
    } catch (error) {
      plannedFork = null;
      const changed = adapter.file !== selection.visiblePath || adapter.sessionId !== selection.visibleId;
      adapter.forked = previousFork;
      if (changed) {
        try {
          rollbackPath = selection.visiblePath;
          try { await originalSwitchSession(selection.visiblePath); }
          finally { rollbackPath = null; }
        } catch (restoreError) {
          heldSessionEvents = [];
          holdSessionEvents = false;
          throw new Error(`${error instanceof Error ? error.message : String(error)}; could not restore the original Claude session: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
        }
      }
      publishSession(selection.visiblePath);
      throw error;
    }
  }

  adapter.prompt = async function promptWithClaudeRewindControl(prompt) {
    const text = typeof prompt?.text === "string" ? prompt.text : "";
    const isControl = text === CLAUDE_REWIND_LIST_CONTROL || text.startsWith(CLAUDE_REWIND_CONTROL_PREFIX)
      || text.startsWith("\u0000herdr-loom:claude-rewind:");
    if (!isControl) return originalPrompt(prompt);
    if (prompt.images?.length) throw new Error("Claude rewind control messages cannot include attachments");
    if (busy(adapter, prompt)) throw new Error("Wait until Claude Code is done before rewinding");
    if (text === CLAUDE_REWIND_LIST_CONTROL) {
      listingUntil = Date.now() + LIST_WINDOW_MS;
      selected.clear();
      return { disposition: "handled" };
    }
    if (!text.startsWith(CLAUDE_REWIND_CONTROL_PREFIX)) throw new Error("Invalid Claude rewind control message");
    const operation = applyRewind(text.slice(CLAUDE_REWIND_CONTROL_PREFIX.length));
    rewindOperation = operation;
    try {
      return await operation;
    } finally {
      if (rewindOperation === operation) rewindOperation = null;
    }
  };

  adapter.switchSession = async function switchSessionAfterClaudeRewind(path) {
    if (rewindOperation) await rewindOperation.catch(() => {});
    const alias = rewindPathAlias;
    let target = alias && path === alias.from && adapter.sessionId === alias.replacementId ? alias.to : path;
    if (target === path && typeof path === "string" && path) {
      const store = await aliasStore();
      target = store.resolve("claude", path);
    }
    const result = await originalSwitchSession(target);
    if (alias && (path === alias.from || path === alias.to)) rewindPathAlias = null;
    return result;
  };
  adapter.herdrClaudeRewind = true;
  return adapter;
}
