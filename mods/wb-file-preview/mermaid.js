import path from "path";
import { div, image } from "gpui-kit";
import { v_flex, TextView } from "gpui-base";
import { appHome, exec, theme, writeTextFile } from "herdr";

const RENDERER_TIMEOUT = 30_000;
const ACTIVE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const activeByKey = new Map();
const activeCacheByKey = new Map();

function lineText(line) {
  return line.replace(/(?:\r\n|\n|\r)$/, "");
}

function linesOf(text) {
  const lines = [];
  let start = 0;
  for (let at = 0; at < text.length; at += 1) {
    if (text[at] !== "\n" && text[at] !== "\r") continue;
    if (text[at] === "\r" && text[at + 1] === "\n") at += 1;
    lines.push(text.slice(start, at + 1));
    start = at + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function fenceStart(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lineText(line));
  if (!match || (match[1][0] === "`" && match[2].includes("`"))) return null;
  return { marker: match[1], info: match[2].trim() };
}

function isFenceEnd(line, marker) {
  const match = /^ {0,3}([`~]+)[ \t]*$/.exec(lineText(line));
  return Boolean(match && match[1][0] === marker[0] && match[1].length >= marker.length);
}

function markdownSegments(text) {
  const lines = linesOf(text);
  const segments = [];
  const diagrams = [];
  let markdown = "";

  for (let at = 0; at < lines.length; at += 1) {
    const start = fenceStart(lines[at]);
    if (!start) {
      markdown += lines[at];
      continue;
    }
    let end = at + 1;
    while (end < lines.length && !isFenceEnd(lines[end], start.marker)) end += 1;
    if (end === lines.length) {
      markdown += lines.slice(at).join("");
      break;
    }

    const block = lines.slice(at, end + 1);
    const fence = block.join("");
    const language = start.info.split(/[ \t]+/, 1)[0].toLowerCase();
    if (language !== "mermaid") {
      markdown += fence;
      at = end;
      continue;
    }

    if (markdown) segments.push({ kind: "markdown", text: markdown });
    markdown = "";
    const index = diagrams.length;
    diagrams.push({
      index,
      fence,
      source: block.slice(1, -1).map(lineText).join("\n"),
    });
    segments.push({ kind: "diagram", index });
    at = end;
  }
  if (markdown) segments.push({ kind: "markdown", text: markdown });
  return { segments, diagrams };
}

function hashText(text) {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ (code + at), 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

function mixHex(first, second, amount) {
  const a = first.slice(1).match(/.{2}/g)?.map((part) => Number.parseInt(part, 16));
  const b = second.slice(1).match(/.{2}/g)?.map((part) => Number.parseInt(part, 16));
  if (!a || !b || a.length !== 3 || b.length !== 3) return first;
  return `#${a.map((channel, index) => Math.round(channel * amount + b[index] * (1 - amount)).toString(16).padStart(2, "0")).join("")}`;
}

function opaqueColor(value, fallback, background) {
  const input = String(value ?? "");
  if (/^#[\da-f]{6}$/i.test(input)) return input;
  const alpha = /^#([\da-f]{6})([\da-f]{2})$/i.exec(input);
  if (alpha) return mixHex(`#${alpha[1]}`, background, Number.parseInt(alpha[2], 16) / 255);
  return fallback;
}

function paletteFor(t) {
  const background = opaqueColor(t?.background, "#ffffff", "#ffffff");
  const foreground = opaqueColor(t?.foreground, "#27272a", background);
  return {
    bg: background,
    fg: foreground,
    line: mixHex(foreground, background, 0.6),
    accent: opaqueColor(t?.accent, "#2563eb", background),
    muted: opaqueColor(t?.muted, "#666666", background),
    surface: opaqueColor(t?.raised, "#f4f4f5", background),
    border: opaqueColor(t?.border, "#999999", background),
  };
}

function beginPreparation(keyHash) {
  let state = activeByKey.get(keyHash);
  if (!state) {
    state = { generation: 0, active: 0, cacheDir: null };
    activeByKey.set(keyHash, state);
  }
  state.generation += 1;
  state.active += 1;
  return { state, generation: state.generation };
}

function isCurrent(keyHash, state, generation) {
  return activeByKey.get(keyHash) === state && state.generation === generation;
}

function activeCacheNames(now = Date.now()) {
  const names = new Set();
  for (const [keyHash, active] of activeCacheByKey) {
    if (now - active.lastSeen > ACTIVE_CACHE_TTL_MS) activeCacheByKey.delete(keyHash);
    else names.add(active.name);
  }
  return [...names];
}

export async function prepareMarkdown(source, key) {
  const text = String(source ?? "");
  const cacheKey = String(key ?? "");
  const keyHash = hashText(cacheKey);
  activeCacheByKey.delete(keyHash);
  const parsed = markdownSegments(text);
  if (!parsed.diagrams.length) {
    const { state } = beginPreparation(keyHash);
    try {
      return null;
    } finally {
      state.active -= 1;
      if (state.active === 0 && activeByKey.get(keyHash) === state) activeByKey.delete(keyHash);
    }
  }

  const root = path.resolve(String(appHome()));
  const palette = paletteFor(theme());
  const sourceHash = hashText(`${text}\0${JSON.stringify(palette)}`);
  const cacheParent = path.join(root, "data", "wb-file-preview", "mermaid");
  const cacheDir = path.join(cacheParent, sourceHash);
  const cacheRelative = `data/wb-file-preview/mermaid/${sourceHash}`;
  const { state, generation } = beginPreparation(keyHash);
  const renderer = path.join(root, "mods", "wb-file-preview", "renderer", "render.mjs");
  const manifest = path.join(root, "data", `wb-file-preview-mermaid-${keyHash}-${generation}-${Math.random().toString(36).slice(2)}.json`);
  let manifestText = null;

  try {
    manifestText = JSON.stringify({ diagrams: parsed.diagrams });
    await writeTextFile(manifest, manifestText, null);
    const result = await exec("node", [renderer, root, manifest, cacheDir, JSON.stringify(palette), JSON.stringify(activeCacheNames())], { on: null, timeout: RENDERER_TIMEOUT });
    if (result?.code !== 0) throw new Error("Mermaid renderer exited unsuccessfully");
    const response = JSON.parse(String(result.stdout ?? ""));
    if (!Array.isArray(response?.diagrams)) throw new Error("Mermaid renderer returned an invalid result");
    const results = new Map(response.diagrams.map((diagram) => [Number(diagram.index), diagram]));
    const diagrams = parsed.diagrams.map((diagram) => {
      const rendered = results.get(diagram.index);
      const expected = `diagram-${diagram.index}.svg`;
      const ok = rendered?.ok === true && rendered.file === expected;
      return {
        index: diagram.index,
        fence: diagram.fence,
        ok,
        ...(ok ? { path: `${cacheRelative}/${expected}` } : {}),
      };
    });
    if (!isCurrent(keyHash, state, generation)) return null;
    return { key: cacheKey, source: text, segments: parsed.segments, diagrams };
  } catch {
    if (manifestText !== null) {
      try { await writeTextFile(manifest, "", manifestText); } catch {}
    }
    return null;
  } finally {
    state.active -= 1;
    if (state.active === 0 && activeByKey.get(keyHash) === state) activeByKey.delete(keyHash);
  }
}

function markdownView(id, text, onLinkClick) {
  const view = TextView.markdown(id, text);
  return typeof onLinkClick === "function" ? view.on_link_click(onLinkClick) : view;
}

export function markdownBody({ id, text, onLinkClick, prepared } = {}) {
  const source = String(text ?? "");
  if (!prepared || prepared.source !== source || !Array.isArray(prepared.segments)) {
    return markdownView(id, source, onLinkClick);
  }

  const diagrams = new Map(prepared.diagrams.map((diagram) => [diagram.index, diagram]));
  const firstRendered = prepared.diagrams.find((diagram) => diagram.ok && diagram.path);
  const cacheMatch = firstRendered && /^data\/wb-file-preview\/mermaid\/([a-f\d]{16})\/diagram-\d+\.svg$/i.exec(firstRendered.path);
  if (cacheMatch && prepared.key != null) {
    activeCacheByKey.set(hashText(String(prepared.key)), { name: cacheMatch[1], lastSeen: Date.now() });
  }
  const children = [];
  for (const [index, segment] of prepared.segments.entries()) {
    if (segment.kind === "markdown") {
      if (segment.text) children.push(markdownView(`${id}-markdown-${index}`, segment.text, onLinkClick));
      continue;
    }
    const diagram = diagrams.get(segment.index);
    if (diagram?.ok && diagram.path) {
      children.push(div().id(`${id}-mermaid-${segment.index}`).w_full().flex().justify_center()
        .child(image(diagram.path).max_w(1100).max_h(720)));
    } else {
      children.push(markdownView(`${id}-mermaid-source-${segment.index}`, diagram?.fence ?? "", onLinkClick));
    }
  }
  return v_flex().id(id).w_full().gap(10).children(children);
}
