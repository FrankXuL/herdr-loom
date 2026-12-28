export const HOME_MODS = ["wb-home", "ide-home"];
export const CLOSE_REQUEST = "wb.close.request";

const FILETABS = "ide.filetabs";
const DIRTY = "ide.dirty";
const CLOSING_TTL_MS = 2000;
const REVERT_TIMEOUT_MS = 1500;
const SAVE_TIMEOUT_MS = 8000;

/** Return whether `pane` hosts a workbench Welcome/Home mod. */
export function isHomePane(pane) {
  return Boolean(pane && HOME_MODS.includes(pane.mod));
}

/** Return whether every pane in `tabId` hosts a Welcome/Home mod. */
export function isHomeTab(tabId, allPanes = []) {
  const mine = (allPanes ?? []).filter((p) => p?.tab === tabId);
  return mine.length > 0 && mine.every(isHomePane);
}

/**
 * Create a safe-close and Home-retirement controller for `wb-tabs`.
 * Replaces a Space's last tab with `wb-home` before closing it so closing the
 * last tab/pane never destroys the project Space.
 */
export function createCloseController({
  spaces,
  panes,
  focused = () => null,
  shared,
  setShared,
  run,
  doIt,
  openOverlay,
  editorCommand,
  notify,
  now = () => Date.now(),
}) {
  const inFlightSpaces = new Set();
  const closingTabIds = new Map();
  const pendingDirtyCloses = new Map();
  let batchDirtyActiveUid = null;
  let batchDirtyQueue = [];
  let lastRequestAt = null;

  const tabSpaceMap = (allSpaces) => {
    const map = new Map();
    for (const sp of allSpaces) {
      for (const t of sp.tabs ?? []) map.set(t.id, sp.id);
    }
    return map;
  };

  const isClosing = (tabId, currentNow = now()) => {
    const expiresAt = closingTabIds.get(tabId);
    if (expiresAt === undefined) return false;
    if (expiresAt <= currentNow) {
      closingTabIds.delete(tabId);
      return false;
    }
    return true;
  };

  const findDirtyFile = (tabId) => {
    const reg = shared(FILETABS) ?? {};
    const dirty = shared(DIRTY) ?? {};
    for (const [uid, entry] of Object.entries(reg)) {
      if (entry?.tab === tabId && dirty[uid]) return { uid, entry };
    }
    return null;
  };

  const openDirtyDialog = ({ uid, tabId, spaceId, entry, paneId = null }) => {
    const name = (entry?.path ?? "").split("/").pop() || "untitled";
    openOverlay({
      mod: "wb-tab-menu",
      kind: "dialog",
      width: 400,
      props: {
        mode: "close",
        uid,
        tab: tabId,
        ...(paneId ? { pane: paneId } : {}),
        space: spaceId,
        name,
      },
    });
  };

  async function replaceTabsWithHome(space, tabIds) {
    inFlightSpaces.add(space.id);
    try {
      const made = await doIt("tab.new", {
        name: "Welcome",
        space: space.id,
        mod: "wb-home",
        props: { space: space.id },
      });
      if (!made?.tab || typeof made.tab !== "string") {
        throw new Error("tab.new did not return a tab id");
      }
      const expiresAt = now() + CLOSING_TTL_MS;
      for (const id of tabIds) closingTabIds.set(id, expiresAt);
      for (const id of tabIds) run("tab.close", { id, confirmed: true });
      return { ok: true, homeTabId: made.tab };
    } catch (error) {
      notify?.({
        title: "Could not open Welcome page",
        body: String(error?.message ?? error),
        level: "error",
      });
      return { ok: false, error };
    } finally {
      inFlightSpaces.delete(space.id);
    }
  }

  async function closeTab(tabId, { skipDirtyCheck = false } = {}) {
    const allSpaces = spaces() ?? [];
    const allPanes = panes() ?? [];
    const space = allSpaces.find((s) => s.tabs?.some((t) => t.id === tabId));
    if (!space) return { action: "noop", reason: "missing" };
    if (isHomeTab(tabId, allPanes)) return { action: "noop", reason: "home" };
    if (inFlightSpaces.has(space.id)) return { action: "noop", reason: "busy" };

    if (!skipDirtyCheck) {
      const dirty = findDirtyFile(tabId);
      if (dirty) {
        openDirtyDialog({ uid: dirty.uid, tabId, spaceId: space.id, entry: dirty.entry });
        return { action: "prompt-dirty", uid: dirty.uid, tabId };
      }
    }

    const currentNow = now();
    const remaining = (space.tabs ?? []).filter((t) => t.id !== tabId && !isClosing(t.id, currentNow));
    if (remaining.length > 0) {
      closingTabIds.set(tabId, currentNow + CLOSING_TTL_MS);
      run("tab.close", { id: tabId, confirmed: true });
      return { action: "closed", tabId, keptProject: false };
    }

    const replaced = await replaceTabsWithHome(space, [tabId]);
    if (!replaced.ok) return { action: "error", tabId, error: replaced.error };
    return { action: "replaced-with-home", tabId, homeTabId: replaced.homeTabId, spaceId: space.id };
  }

  async function closeActiveTab() {
    const space = (spaces() ?? []).find((s) => s.active);
    const tab = space?.tabs?.find((t) => t.active);
    if (!tab) return { action: "noop", reason: "missing" };
    return closeTab(tab.id);
  }

  function resolvePane(paneId, allPanes) {
    if (paneId) return allPanes.find((p) => p.pane === paneId) ?? null;
    const focusedId = focused?.()?.pane;
    if (focusedId) {
      const focusedPane = allPanes.find((p) => p.pane === focusedId);
      if (focusedPane) return focusedPane;
    }
    const activeSpace = (spaces() ?? []).find((s) => s.active);
    const activeTab = activeSpace?.tabs?.find((t) => t.active);
    if (!activeTab) return null;
    const tabPanes = allPanes.filter((p) => p.tab === activeTab.id);
    return tabPanes.find((p) => p.focused) ?? (tabPanes.length === 1 ? tabPanes[0] : null);
  }

  async function closePane(paneId = null, { skipDirtyCheck = false } = {}) {
    const allPanes = panes() ?? [];
    const pane = resolvePane(paneId, allPanes);
    if (!pane) return { action: "noop", reason: "missing" };
    if (isHomePane(pane)) return { action: "noop", reason: "home" };

    const tabPanes = allPanes.filter((p) => p.tab === pane.tab);
    if (tabPanes.length <= 1) return closeTab(pane.tab, { skipDirtyCheck });

    if (!skipDirtyCheck && ["ide-editor", "wb-file-preview"].includes(pane.mod)) {
      const dirty = findDirtyFile(pane.tab);
      if (dirty) {
        const space = (spaces() ?? []).find((s) => s.tabs?.some((t) => t.id === pane.tab));
        openDirtyDialog({
          uid: dirty.uid,
          tabId: pane.tab,
          paneId: pane.pane,
          spaceId: space?.id ?? null,
          entry: dirty.entry,
        });
        return { action: "prompt-dirty", uid: dirty.uid, tabId: pane.tab, pane: pane.pane };
      }
    }

    run("pane.close", { pane: pane.pane });
    return { action: "closed-pane", pane: pane.pane };
  }

  async function closeTabs(tabIds = [], spaceId = null) {
    const allSpaces = spaces() ?? [];
    const allPanes = panes() ?? [];
    const space = spaceId ? allSpaces.find((s) => s.id === spaceId) : allSpaces.find((s) => s.active);
    if (!space) return { action: "noop", reason: "missing" };
    if (inFlightSpaces.has(space.id)) return { action: "noop", reason: "busy" };

    const spaceTabIds = new Set((space.tabs ?? []).map((t) => t.id));
    const uniqueTargets = [...new Set(tabIds)].filter((id) => spaceTabIds.has(id) && !isHomeTab(id, allPanes));
    if (!uniqueTargets.length) return { action: "noop", reason: "empty" };

    const clean = [];
    const dirty = [];
    for (const tabId of uniqueTargets) {
      const dirtyFile = findDirtyFile(tabId);
      if (dirtyFile) dirty.push({ tabId, ...dirtyFile });
      else clean.push(tabId);
    }

    if (clean.length > 0) {
      const cleanSet = new Set(clean);
      const currentNow = now();
      const closesAll = (space.tabs ?? []).every((t) => cleanSet.has(t.id) || isClosing(t.id, currentNow));
      if (closesAll) {
        const replaced = await replaceTabsWithHome(space, clean);
        if (!replaced.ok) return { action: "error", spaceId: space.id, error: replaced.error };
      } else {
        const expiresAt = currentNow + CLOSING_TTL_MS;
        for (const id of clean) closingTabIds.set(id, expiresAt);
        for (const id of clean) run("tab.close", { id, confirmed: true });
      }
    }

    if (dirty.length > 0) {
      const [first, ...rest] = dirty;
      batchDirtyActiveUid = first.uid;
      batchDirtyQueue = rest.map((item) => ({ ...item, spaceId: space.id }));
      run("tab.select", { id: first.tabId });
      openDirtyDialog({ uid: first.uid, tabId: first.tabId, spaceId: space.id, entry: first.entry });
      return { action: "partial-prompt-dirty", closed: clean, promptDirty: first.tabId };
    }

    batchDirtyActiveUid = null;
    batchDirtyQueue = [];
    return { action: "closed-tabs", closed: clean };
  }

  function queueDirtyClose({ uid, tab, pane = null, space, mode }) {
    if (!uid || !tab) return;
    editorCommand(mode === "save" ? "save" : "revert", uid);
    pendingDirtyCloses.set(uid, { uid, tab, pane, space, mode, startedAt: now() });
  }

  function retireHomes() {
    const currentNow = now();
    const allSpaces = spaces() ?? [];
    const existingTabIds = new Set(allSpaces.flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
    for (const [id, expiresAt] of closingTabIds.entries()) {
      if (expiresAt <= currentNow || !existingTabIds.has(id)) closingTabIds.delete(id);
    }

    const allPanes = panes() ?? [];
    for (const space of allSpaces) {
      if (inFlightSpaces.has(space.id)) continue;
      const homeTabs = [];
      let hasActiveNonHome = false;
      for (const tab of space.tabs ?? []) {
        if (isHomeTab(tab.id, allPanes)) homeTabs.push(tab);
        else if (!closingTabIds.has(tab.id)) hasActiveNonHome = true;
      }
      if (!homeTabs.length) continue;
      const toClose = hasActiveNonHome ? homeTabs : homeTabs.slice(1);
      for (const tab of toClose) run("tab.close", { id: tab.id, confirmed: true });
    }
  }

  async function tick() {
    const ops = [];
    const req = shared(CLOSE_REQUEST);
    if (req && req.at && req.at !== lastRequestAt) {
      lastRequestAt = req.at;
      setShared?.(CLOSE_REQUEST, null);
      if (req.kind === "tab") ops.push(req.tab ? closeTab(req.tab) : closeActiveTab());
      else if (req.kind === "pane") ops.push(closePane(req.pane ?? null));
      else if (req.kind === "tabs") ops.push(closeTabs(req.tabs ?? [], req.space ?? null));
      else if (req.kind === "dirty-confirm") queueDirtyClose(req);
    }

    let advanceBatch = false;
    if (pendingDirtyCloses.size > 0) {
      const tabToSpace = tabSpaceMap(spaces() ?? []);
      const dirtyMap = shared(DIRTY) ?? {};
      const currentNow = now();
      for (const [uid, item] of [...pendingDirtyCloses.entries()]) {
        const owningSpaceId = tabToSpace.get(item.tab);
        if (!owningSpaceId) {
          pendingDirtyCloses.delete(uid);
          if (uid === batchDirtyActiveUid) {
            batchDirtyActiveUid = null;
            batchDirtyQueue = [];
          }
          continue;
        }
        if (!dirtyMap[uid]) {
          if (inFlightSpaces.has(owningSpaceId)) continue;
          pendingDirtyCloses.delete(uid);
          if (uid === batchDirtyActiveUid) advanceBatch = true;
          ops.push(item.pane
            ? closePane(item.pane, { skipDirtyCheck: true })
            : closeTab(item.tab, { skipDirtyCheck: true }));
          continue;
        }
        const limit = item.mode === "revert" ? REVERT_TIMEOUT_MS : SAVE_TIMEOUT_MS;
        if (currentNow - item.startedAt > limit) {
          pendingDirtyCloses.delete(uid);
          if (uid === batchDirtyActiveUid) {
            batchDirtyActiveUid = null;
            batchDirtyQueue = [];
          }
        }
      }
    }

    if (ops.length > 0) await Promise.all(ops);

    if (advanceBatch) {
      const tabToSpace = tabSpaceMap(spaces() ?? []);
      const dirtyMap = shared(DIRTY) ?? {};
      let prompted = false;
      while (batchDirtyQueue.length > 0) {
        const next = batchDirtyQueue.shift();
        const spaceId = tabToSpace.get(next.tabId);
        if (!spaceId || !dirtyMap[next.uid]) continue;
        batchDirtyActiveUid = next.uid;
        run("tab.select", { id: next.tabId });
        openDirtyDialog({ uid: next.uid, tabId: next.tabId, spaceId, entry: next.entry });
        prompted = true;
        break;
      }
      if (!prompted) batchDirtyActiveUid = null;
    }

    retireHomes();
  }

  return {
    closeTab,
    closeActiveTab,
    closePane,
    closeTabs,
    queueDirtyClose,
    retireHomes,
    tick,
  };
}
