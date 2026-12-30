// Shared Material Icon Theme lookup for Herdr Loom's file surfaces.
// The icon table and SVGs live in mods/wb-icons; every mod that draws file icons
// carries an identical copy of this file (tests/wb-icons-lookup.test.mjs checks them).
export const FILE_ICON_BASE = "mods/wb-icons/icons";
export const FILE_ICON_TABLE = "mods/wb-icons/icons.json";

const bare = (name) => name.replace(/^__(.+)__$/, "$1").replace(/^[._-]/, "");
const opened = (id) => (id.endsWith("_light") ? `${id.slice(0, -6)}-open_light` : `${id}-open`);
const lookup = (icons, table, key, dark) => (dark ? undefined : icons.light?.[table]?.[key]) ?? icons[table]?.[key];

// Material Icon Theme's rules, as VS Code applies them: names match case-insensitively; a
// path rule (".github/workflows") beats a name, a name beats an extension, and the longest
// extension wins ("spec.ts" over "ts"). Light themes check the theme's light table first.
export function fileIconId(icons, path, { dir = false, open = false, dark = true } = {}) {
  if (!icons || typeof icons !== "object" || typeof path !== "string") return null;
  const parts = path.toLowerCase().split("/").filter(Boolean);
  const name = parts[parts.length - 1] ?? "";
  const table = dir ? "folderNames" : "fileNames";
  const find = (key) => lookup(icons, table, key, dark) ?? (dir ? lookup(icons, table, bare(key), dark) : undefined);
  let id;
  for (let i = 0; !id && i < parts.length - 1; i += 1) id = find(parts.slice(i).join("/"));
  if (dir) {
    id ??= find(name) ?? icons.folder;
    return open ? opened(id) : id;
  }
  id ??= lookup(icons, table, name, dark);
  for (let dot = name.indexOf("."); !id && dot !== -1; dot = name.indexOf(".", dot + 1)) {
    id = lookup(icons, "fileExtensions", name.slice(dot + 1), dark);
  }
  return id ?? icons.file ?? null;
}

export function fileIconPath(icons, path, options = {}) {
  const id = fileIconId(icons, path, options);
  return id ? `${FILE_ICON_BASE}/${id}.svg` : null;
}

export async function loadFileIcons(readTextFile, appHome) {
  try {
    const root = String(appHome() ?? "").replace(/\/+$/, "");
    const text = await readTextFile(`${root}/${FILE_ICON_TABLE}`);
    if (!text) return null;
    const table = JSON.parse(text);
    return table && typeof table === "object" && table.fileNames ? table : null;
  } catch {
    return null;
  }
}
