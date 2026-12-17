const trimTrailingSlashes = (value) => {
  const text = String(value ?? "").replace(/\/+$/, "");
  return text || (String(value ?? "").startsWith("/") ? "/" : "");
};

const baseName = (value) => {
  const clean = trimTrailingSlashes(value);
  if (!clean || clean === "/") return clean;
  return clean.split("/").filter(Boolean).pop() || clean;
};

const collapseHome = (path, homeDir) => {
  if (!path) return "";
  const home = trimTrailingSlashes(homeDir);
  if (!home) return path;
  if (path === home) return "~";
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
};

const parentDir = (pathText) => {
  const clean = String(pathText ?? "").replace(/\/+$/, "");
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
};

/**
 * Build the view model for the Welcome placeholder page of a project Space.
 */
export function resolveWelcomeModel({
  space = null,
  roots = {},
  scmMap = {},
  recentMap = {},
  homeDir = "",
} = {}) {
  const spaceId = space?.id ?? null;
  const root = spaceId ? roots?.[spaceId] ?? null : null;
  const rawPath = root?.path || space?.folder || "";
  const projectPath = trimTrailingSlashes(rawPath);
  const projectName = (projectPath && projectPath !== "/" ? baseName(projectPath) : "") || space?.name || "Project";
  const displayPath = collapseHome(projectPath, homeDir);
  const machine = root?.on ?? space?.machine ?? null;
  const scm = spaceId ? scmMap?.[spaceId] ?? null : null;
  const branch = scm?.branch ?? space?.branch ?? null;
  const ahead = scm?.ahead ?? 0;
  const behind = scm?.behind ?? 0;

  const terminalArgs = spaceId
    ? (projectPath && !machine ? { space: spaceId, folder: projectPath } : { space: spaceId })
    : {};

  const actions = [
    {
      id: "new-chat",
      label: "New Chat",
      shortcut: "⌘I",
      command: "mod.open",
      args: { name: "new-chat" },
      icon: "mods/ide-explorer/icons/sparkle.svg",
    },
    {
      id: "new-terminal",
      label: "New Terminal",
      shortcut: "⌘T",
      command: "tab.new",
      args: terminalArgs,
      icon: "mods/workspace-chrome/terminal.svg",
    },
    {
      id: "find-file",
      label: "Find File",
      shortcut: "⌘P",
      command: "wb-titlebar.search-files",
      args: {},
      icon: "mods/ide-explorer/icons/open-file.svg",
    },
    {
      id: "search",
      label: "Search",
      shortcut: "⌘⇧F",
      command: "wb-titlebar.search-content",
      args: {},
      icon: "mods/workspace-chrome/search.svg",
    },
    {
      id: "history",
      label: "History",
      shortcut: "⌘⇧H",
      command: "wb-tools.history",
      args: {},
      icon: "mods/ide-explorer/icons/history.svg",
    },
  ];

  const seen = new Set();
  const recentFiles = [];
  const rawRecent = spaceId && Array.isArray(recentMap?.[spaceId]) ? recentMap[spaceId] : [];
  for (const entry of rawRecent) {
    if (!entry?.path) continue;
    const key = `${entry.on ?? ""}::${entry.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rel = entry.rel ?? null;
    const shown = rel ?? collapseHome(entry.path, homeDir);
    recentFiles.push({
      path: entry.path,
      on: entry.on ?? null,
      rel,
      name: baseName(entry.path),
      dir: parentDir(shown),
    });
    if (recentFiles.length >= 5) break;
  }

  return {
    spaceId,
    projectName,
    projectPath,
    displayPath,
    machine,
    branch,
    ahead,
    behind,
    actions,
    recentFiles,
  };
}
