import * as fs from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_CACHE_DIRS = 128;
const MANIFEST_NAME = /^wb-file-preview-mermaid-[a-f\d]{16}-\d+-[a-z\d]+\.json$/i;
const runFile = promisify(execFile);

function inside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function color(value, fallback) {
  return /^#[\da-f]{6}$/i.test(String(value ?? "")) ? value : fallback;
}

function colors(value) {
  const source = value && typeof value === "object" ? value : {};
  return {
    bg: color(source.bg, "#ffffff"),
    fg: color(source.fg, "#27272a"),
    line: color(source.line, "#777777"),
    accent: color(source.accent, "#2563eb"),
    muted: color(source.muted, "#666666"),
    surface: color(source.surface, "#f4f4f5"),
    border: color(source.border, "#999999"),
  };
}

function mixHex(first, second, amount) {
  const a = first.slice(1).match(/.{2}/g)?.map((part) => Number.parseInt(part, 16));
  const b = second.slice(1).match(/.{2}/g)?.map((part) => Number.parseInt(part, 16));
  if (!a || !b || a.length !== 3 || b.length !== 3) return first;
  return `#${a.map((channel, index) => Math.round(channel * amount + b[index] * (1 - amount)).toString(16).padStart(2, "0")).join("")}`;
}

function staticColor(name, palette, seriesColors) {
  const colorsByName = {
    bg: palette.bg,
    fg: palette.fg,
    line: palette.line,
    accent: palette.accent,
    muted: palette.muted,
    surface: palette.surface,
    border: palette.border,
    "_text": palette.fg,
    "_text-sec": palette.muted,
    "_text-muted": palette.muted,
    "_text-faint": palette.muted,
    "_line": palette.line,
    "_arrow": palette.accent,
    "_node-fill": palette.surface,
    "_node-stroke": palette.border,
    "_group-fill": palette.bg,
    "_group-hdr": palette.surface,
    "_inner-stroke": palette.border,
    "_key-badge": palette.surface,
  };
  const series = /xychart-(?:color|bar-fill)-(\d+)$/.exec(name);
  if (series && name.startsWith("xychart-color-")) return seriesColors.get(Number(series[1])) ?? palette.accent;
  if (series && name.startsWith("xychart-bar-fill-")) {
    return mixHex(seriesColors.get(Number(series[1])) ?? palette.accent, palette.bg, 0.25);
  }
  return colorsByName[name] ?? palette.fg;
}

function staticizeStyle(value, palette, seriesColors) {
  return value
    .replace(/^[ \t]*@import url\('https:\/\/fonts\.googleapis\.com\/css2\?family=[^']+'\);[ \t]*$/gm, "")
    .replace(/--[A-Za-z0-9_-]+\s*:\s*[^;{}]+;/g, "")
    .replace(/color-mix\(in srgb,\s*var\(--fg\)\s*20%,\s*transparent\)/g, mixHex(palette.fg, palette.bg, 0.2))
    .replace(/var\(--([A-Za-z0-9_-]+)\)/g, (_match, name) => staticColor(name, palette, seriesColors))
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

function staticizeSvg(svg, palette) {
  const seriesColors = new Map();
  const seriesPattern = /--xychart-color-(\d+)\s*:\s*(?:var\(--accent,\s*(#[\da-f]{6})\)|#[\da-f]{6})\s*;/gi;
  for (const match of svg.matchAll(seriesPattern)) {
    const direct = /:\s*(#[\da-f]{6})\s*;$/i.exec(match[0])?.[1];
    seriesColors.set(Number(match[1]), direct ?? palette.accent);
  }
  return svg
    .replace(/<style>([\s\S]*?)<\/style>/gi, (_match, style) => `<style>${staticizeStyle(style, palette, seriesColors)}</style>`)
    .replace(/<[^>]*>/g, (tag) => tag.replace(/\b(style|fill|stroke)="([^"]*)"/g,
      (_match, property, value) => `${property}="${staticizeStyle(value, palette, seriesColors)}"`));
}

async function writeSvg(directory, index, svg) {
  const name = `diagram-${index}.svg`;
  const target = path.join(directory, name);
  const temporary = path.join(directory, `.diagram-${index}-${process.pid}-${Date.now()}.tmp`);
  try {
    await fs.writeFile(temporary, svg, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, target);
    return name;
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function pruneCache(outputDir, activeNames) {
  const cacheRoot = path.dirname(outputDir);
  const keepDir = path.resolve(outputDir);
  let entries;
  try {
    entries = await fs.readdir(cacheRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  const directories = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f\d]{16}$/i.test(entry.name)) continue;
    const directory = path.join(cacheRoot, entry.name);
    try {
      const stat = await fs.stat(directory);
      directories.push({ path: directory, modified: stat.mtimeMs });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const now = Date.now();
  for (const entry of directories) {
    const name = path.basename(entry.path);
    if (entry.path !== keepDir && !activeNames.has(name) && now - entry.modified > CACHE_TTL_MS) {
      await fs.rm(entry.path, { recursive: true, force: true });
    }
  }
  const recent = directories
    .filter((entry) => entry.path === keepDir || activeNames.has(path.basename(entry.path)) || now - entry.modified <= CACHE_TTL_MS)
    .sort((a, b) => b.modified - a.modified);
  const keep = new Set(recent.slice(0, MAX_CACHE_DIRS).map((entry) => entry.path));
  keep.add(keepDir);
  for (const name of activeNames) keep.add(path.join(cacheRoot, name));
  for (const entry of recent) {
    if (!keep.has(entry.path)) await fs.rm(entry.path, { recursive: true, force: true });
  }
}

async function pruneStaleManifests(root, currentManifest) {
  const dataDir = path.join(root, "data");
  let entries;
  try {
    entries = await fs.readdir(dataDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isFile() || !MANIFEST_NAME.test(entry.name)) continue;
    const file = path.join(dataDir, entry.name);
    if (path.resolve(file) === path.resolve(currentManifest)) continue;
    try {
      const stat = await fs.stat(file);
      if (stat.size === 0 || now - stat.mtimeMs > 24 * 60 * 60 * 1_000) await fs.unlink(file);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

function imageHash(value) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  const text = String(value ?? "");
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ (code + at), 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

async function imageSize(file, extension) {
  if (extension === ".svg") {
    const source = await fs.readFile(file, "utf8");
    const viewBox = /viewBox=["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(source);
    const w = Number(/\swidth=["']([\d.]+)/i.exec(source)?.[1] ?? viewBox?.[1]);
    const h = Number(/\sheight=["']([\d.]+)/i.exec(source)?.[1] ?? viewBox?.[2]);
    return w > 0 && h > 0 ? { w, h } : {};
  }
  const { stdout } = await runFile("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file], { windowsHide: true });
  const w = Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1] ?? 0);
  const h = Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1] ?? 0);
  return w > 0 && h > 0 ? { w, h } : {};
}

async function renderImage(image, projectRoot, appHome) {
  const result = { index: Number(image?.index), ok: false };
  if (!Number.isSafeInteger(result.index) || result.index < 0 || typeof image?.source !== "string" || !path.isAbsolute(image.source)) return result;
  if (typeof image.target !== "string" || !projectRoot) return result;
  let rootReal, sourceReal;
  try {
    rootReal = await fs.realpath(projectRoot);
    sourceReal = await fs.realpath(image.source);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "EACCES") return result;
    throw error;
  }
  if (!inside(rootReal, sourceReal)) return result;
  const sourceStat = await fs.stat(sourceReal);
  if (!sourceStat.isFile()) return result;
  const sourceExtension = path.extname(sourceReal).toLowerCase();
  if (!/\.(?:png|jpe?g|gif|webp|bmp|svg|avif|tiff?|heic|heif|ico|icns)$/.test(sourceExtension)) return result;
  const direct = /\.(?:png|jpe?g|gif|webp|svg)$/.test(sourceExtension);
  const extension = direct ? sourceExtension : ".png";
  const name = `${imageHash(sourceReal)}-${imageHash(`${sourceStat.mtimeMs}\0${sourceStat.ctimeMs}\0${sourceStat.size}`)}${extension}`;
  const relative = `data/wb-file-preview/images/${name}`;
  const target = path.join(appHome, relative);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  if (direct) await fs.copyFile(sourceReal, target);
  else await runFile("sips", ["-s", "format", "png", sourceReal, "--out", target], { windowsHide: true });
  return { index: result.index, ok: true, path: relative, ...(await imageSize(target, extension)) };
}

async function pruneImages(appHome) {
  const directory = path.join(appHome, "data", "wb-file-preview", "images");
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error?.code === "ENOENT") return; throw error; }
  const cutoff = Date.now() - CACHE_TTL_MS;
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f\d]{16}-[a-f\d]{16}\.(?:png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    const stat = await fs.stat(file);
    if (stat.mtimeMs < cutoff) {
      try { await fs.unlink(file); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    }
  }
}

async function main(argv) {
  const [rootValue, manifestValue, outputValue, paletteValue, activeValue] = argv;
  if (!rootValue || !manifestValue || !outputValue) {
    process.stderr.write("usage: render.mjs <app-home> <manifest> <output-dir> [palette-json]\n");
    process.exitCode = 2;
    return;
  }

  const root = path.resolve(rootValue);
  const manifestPath = path.resolve(manifestValue);
  const outputDir = path.resolve(outputValue);
  if (!inside(root, manifestPath) || !inside(root, outputDir)) {
    process.stderr.write("input and output must stay under app home\n");
    process.exitCode = 2;
    return;
  }

  await pruneStaleManifests(root, manifestPath);
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch {
    process.stderr.write("could not read Mermaid render manifest\n");
    process.exitCode = 2;
    return;
  } finally {
    try { await fs.unlink(manifestPath); } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  if (!manifest || !Array.isArray(manifest.diagrams) || (manifest.images !== undefined && !Array.isArray(manifest.images))) {
    process.stderr.write("invalid Mermaid render manifest\n");
    process.exitCode = 2;
    return;
  }

  const theme = colors(paletteValue ? JSON.parse(paletteValue) : {});
  let activeNames = [];
  try {
    const parsed = activeValue ? JSON.parse(activeValue) : [];
    if (Array.isArray(parsed)) activeNames = parsed.filter((name) => typeof name === "string" && /^[a-f\d]{16}$/i.test(name));
  } catch {
    activeNames = [];
  }
  const images = [];
  for (const image of manifest.images ?? []) {
    try {
      images.push(await renderImage(image, manifest.projectRoot, root));
    } catch { images.push({ index: Number(image?.index), ok: false }); }
  }
  await pruneImages(root);
  let results = [];
  if (manifest.diagrams.length) {
    try {
      const { renderMermaidSVG } = await import("./beautiful-mermaid.mjs");
      await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
      await pruneCache(outputDir, new Set(activeNames));
      for (const diagram of manifest.diagrams) {
        const index = Number(diagram?.index);
        if (!Number.isSafeInteger(index) || index < 0 || typeof diagram.source !== "string") {
          results.push({ index, ok: false });
          continue;
        }
        try {
          const svg = staticizeSvg(renderMermaidSVG(diagram.source, { ...theme, font: "system-ui" }), theme);
          if (typeof svg !== "string" || !/^\s*<svg\b/i.test(svg)) throw new Error("renderer returned no SVG");
          const file = await writeSvg(outputDir, index, svg);
          results.push({ index, ok: true, file });
        } catch {
          results.push({ index, ok: false });
        }
      }
      if (!results.some((entry) => entry.ok)) await fs.rm(outputDir, { recursive: true, force: true });
    } catch {
      results = manifest.diagrams.map((diagram) => ({ index: Number(diagram?.index), ok: false }));
    }
  }
  process.stdout.write(JSON.stringify({ diagrams: results, images }));
}

await main(process.argv.slice(2));
