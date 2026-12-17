/**
 * Build context-menu items for Quartz tab strip entries (`home`, `tab`, `file`).
 */
export function buildTabMenuItems(p = {}, { fileTabs = [], projectPath = null } = {}) {
  const mode = p.mode ?? "tab";
  if (mode === "home") {
    return [
      {
        id: "new-tab",
        label: "New tab",
        shortcut: "",
        action: { type: "run", command: "tab.new", args: { space: p.space } },
      },
    ];
  }

  if (mode === "tab") {
    return [
      {
        id: "rename",
        label: "Rename",
        shortcut: "",
        action: { type: "run", command: "tab.rename", args: { id: p.tab } },
      },
      {
        id: "new-tab",
        label: "New tab",
        shortcut: "",
        action: { type: "run", command: "tab.new", args: { space: p.space } },
      },
      {
        id: "close",
        label: "Close",
        shortcut: "⌘W",
        action: { type: "close-request", payload: { kind: "tab", tab: p.tab } },
      },
    ];
  }

  const local = !p.on;
  const page = p.kind === "changes";
  const allFileTabs = [...new Set((fileTabs ?? []).map((e) => e?.tab).filter(Boolean))];
  const otherFileTabs = allFileTabs.filter((id) => id !== p.tab);
  const name = (p.path ?? "").split("/").pop() || "untitled";
  const rootPath = p.root ?? projectPath ?? null;

  const raw = [
    {
      id: "close",
      label: "Close",
      shortcut: "⌘W",
      action: p.dirty
        ? {
            type: "open-dirty-close",
            props: { mode: "close", uid: p.uid, tab: p.tab, space: p.space, name },
          }
        : { type: "close-request", payload: { kind: "tab", tab: p.tab } },
    },
    {
      id: "close-other-files",
      label: "Close other files",
      shortcut: "",
      action: { type: "close-request", payload: { kind: "tabs", space: p.space, tabs: otherFileTabs } },
    },
    {
      id: "close-all-files",
      label: "Close all files",
      shortcut: "",
      action: { type: "close-request", payload: { kind: "tabs", space: p.space, tabs: allFileTabs } },
    },
    "-",
    !page && {
      id: "file-history",
      label: "File history",
      shortcut: "",
      action: {
        type: "open-in-editor",
        args: { kind: "changes", path: rootPath ?? p.path, on: p.on ?? null, ref: `log:${p.path}` },
      },
    },
    page
      ? null
      : p.kind === "diff"
        ? {
            id: "open-file",
            label: "Open file",
            shortcut: "",
            action: { type: "open-in-editor", args: { path: p.path, on: p.on ?? null, rel: p.rel ?? null } },
          }
        : {
            id: "open-changes",
            label: "Open changes",
            shortcut: "",
            action: {
              type: "open-in-editor",
              args: { kind: "diff", path: p.path, on: p.on ?? null, root: rootPath, rel: p.rel ?? null },
            },
          },
    {
      id: "split-terminal-below",
      label: "Split terminal below",
      shortcut: "",
      action: { type: "split-terminal", tab: p.tab },
    },
    p.dirty && {
      id: "save",
      label: "Save",
      shortcut: "⌘S",
      action: { type: "editor-command", command: "save", uid: p.uid },
    },
    p.dirty && {
      id: "revert",
      label: "Revert",
      shortcut: "",
      action: { type: "editor-command", command: "revert", uid: p.uid },
    },
    "-",
    !page && {
      id: "copy-path",
      label: "Copy path",
      shortcut: "",
      action: { type: "copy", text: p.path },
    },
    !page && {
      id: "copy-relative-path",
      label: "Copy relative path",
      shortcut: "",
      action: { type: "copy", text: p.rel ?? p.path },
    },
    !page && {
      id: "reveal-explorer",
      label: "Reveal in Explorer",
      shortcut: "",
      action: { type: "reveal-explorer", path: p.path },
    },
    local && !page && {
      id: "reveal-finder",
      label: "Reveal in Finder",
      shortcut: "",
      action: { type: "reveal-finder", path: p.path },
    },
  ];

  return raw.filter(Boolean).filter((item, i, all) => (
    item !== "-" || (i > 0 && all[i - 1] !== "-" && i < all.length - 1)
  ));
}

/**
 * Build the `wb.close.request` payload when the user confirms Save or Don't save
 * in the unsaved-changes close prompt.
 */
export function buildDirtyConfirmPayload(p = {}, mode) {
  return {
    kind: "dirty-confirm",
    uid: p.uid,
    tab: p.tab,
    pane: p.pane ?? null,
    space: p.space,
    mode,
  };
}
