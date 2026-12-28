import path from "path";
import { div, image } from "gpui-kit";
import { v_flex, TextView } from "gpui-base";
import { appHome, exec, openOverlay, theme, writeTextFile } from "herdr";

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

export function hasMarkdownImages(source) {
  return markdownImageItems(markdownSegments(String(source ?? "")).segments).length > 0;
}

export async function prepareMarkdown(source, key, { resolveImage, projectRoot } = {}) {
  const text = String(source ?? "");
  const cacheKey = String(key ?? "");
  const keyHash = hashText(cacheKey);
  activeCacheByKey.delete(keyHash);
  const parsed = markdownSegments(text);
  const requestedImages = [];
  if (typeof resolveImage === "function") {
    const targets = new Set(markdownImageItems(parsed.segments).map((item) => item.target));
    for (const target of targets) {
      const sourcePath = resolveImage(target);
      if (/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(String(sourcePath ?? ""))) requestedImages.push({ target, source: sourcePath });
    }
  }
  if (!parsed.diagrams.length && !requestedImages.length) {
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
    manifestText = JSON.stringify({ projectRoot: projectRoot ?? null, diagrams: parsed.diagrams, images: requestedImages.map((image, index) => ({ ...image, index })) });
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
    const imageResults = new Map((Array.isArray(response.images) ? response.images : []).map((image) => [Number(image.index), image]));
    const images = requestedImages.flatMap((image, index) => {
      const rendered = imageResults.get(index);
      return rendered?.ok === true && typeof rendered.path === "string"
        ? [{ target: image.target, path: rendered.path, ...(rendered.w > 0 ? { w: rendered.w } : {}), ...(rendered.h > 0 ? { h: rendered.h } : {}) }]
        : [];
    });
    if (!isCurrent(keyHash, state, generation)) return null;
    return { key: cacheKey, source: text, segments: parsed.segments, diagrams, images };
  } catch {
    if (manifestText !== null) {
      try { await writeTextFile(manifest, "", manifestText); } catch {}
    }
    return {
      key: cacheKey,
      source: text,
      segments: parsed.segments,
      diagrams: parsed.diagrams.map((diagram) => ({ index: diagram.index, fence: diagram.fence, ok: false })),
      images: [],
    };
  } finally {
    state.active -= 1;
    if (state.active === 0 && activeByKey.get(keyHash) === state) activeByKey.delete(keyHash);
  }
}

function markdownView(id, text, onLinkClick) {
  const view = TextView.markdown(id, text);
  return typeof onLinkClick === "function" ? view.on_link_click(onLinkClick) : view;
}

function standaloneImage(line) {
  const destination = "(<[^>]+>|[^)\\s]+)(?:\\s+(?:\"[^\"]*\"|'[^']*'|\\([^)]*\\)))?";
  const linked = new RegExp(`^\\s*\\[!\\[([^\\]]*)\\]\\(${destination}\\)\\]\\(${destination}\\)\\s*$`).exec(line);
  if (linked) return { alt: linked[1], target: unwrap(linked[2]), link: unwrap(linked[3]) };
  const plain = new RegExp(`^\\s*!\\[([^\\]]*)\\]\\(${destination}\\)\\s*$`).exec(line);
  return plain ? { alt: plain[1], target: unwrap(plain[2]), link: null } : null;
}

function unwrap(value) {
  return value.startsWith("<") && value.endsWith(">") ? value.slice(1, -1) : value;
}

function markdownImageItems(segments) {
  const images = [];
  for (const segment of segments) {
    if (segment.kind !== "markdown") continue;
    let fence = null;
    const lines = segment.text.split(/\r\n|\n|\r/);
    const references = referenceDefinitions(lines);
    for (const line of lines) {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (marker && marker[0] === fence[0] && marker.length >= fence.length && /^ {0,3}[`~]+\s*$/.test(line)) fence = null;
        continue;
      }
      if (marker) { fence = marker; continue; }
      images.push(...lineImages(line, references));
    }
  }
  return images;
}

function referenceDefinitions(lines) {
  const references = new Map();
  let fence = null;
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && /^ {0,3}[`~]+\s*$/.test(line)) fence = null;
      continue;
    }
    if (marker) { fence = marker; continue; }
    const definition = /^ {0,3}\[([^\]]+)\]:\s*(<[^>]+>|\S+)/.exec(line);
    if (definition) references.set(definition[1].trim().toLowerCase(), unwrap(definition[2]));
  }
  return references;
}

function lineImages(line, references) {
  const standalone = standaloneImage(line);
  if (standalone) return [standalone];
  if (line.includes("`")) return [];
  const images = [];
  const destination = "(<[^>]+>|[^)\\s]+)(?:\\s+(?:\"[^\"]*\"|'[^']*'|\\([^)]*\\)))?";
  const direct = new RegExp(`\\[!\\[([^\\]]*)\\]\\(${destination}\\)\\]\\(${destination}\\)|!\\[([^\\]]*)\\]\\(${destination}\\)`, "g");
  for (const match of line.matchAll(direct)) {
    const start = match.index ?? 0;
    let backslashes = 0;
    for (let at = start - 1; at >= 0 && line[at] === "\\"; at -= 1) backslashes += 1;
    if (backslashes % 2) continue;
    images.push(match[1] !== undefined
      ? { alt: match[1], target: unwrap(match[2]), link: unwrap(match[3]) }
      : { alt: match[4], target: unwrap(match[5]), link: null });
  }
  const reference = /!\[([^\]]*)\](?:\[([^\]]*)\])?(?!\(|\[)/g;
  for (const match of line.matchAll(reference)) {
    const start = match.index ?? 0;
    let backslashes = 0;
    for (let at = start - 1; at >= 0 && line[at] === "\\"; at -= 1) backslashes += 1;
    if (backslashes % 2) continue;
    const label = (match[2] || match[1]).trim().toLowerCase();
    const target = references.get(label);
    if (target) images.push({ alt: match[1], target, link: null });
  }
  return images;
}

function markdownWithImages({ id, text, onLinkClick, preparedImages }) {
  const imagePaths = new Map((preparedImages ?? []).map((item) => [item.target, item]));
  const references = referenceDefinitions(String(text ?? "").split(/\r\n|\n|\r/));
  if (!imagePaths.size) return markdownView(id, text, onLinkClick);
  const children = [];
  let pending = "", fence = null, index = 0;
  const flush = () => {
    if (pending) children.push(markdownView(`${id}-markdown-${index++}`, pending, onLinkClick));
    pending = "";
  };
  for (const line of String(text ?? "").match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) ?? []) {
    if (!line) continue;
    const content = line.replace(/(?:\r\n|\n|\r)$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(content)?.[1];
    if (fence) {
      pending += line;
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && /^ {0,3}[`~]+\s*$/.test(content)) fence = null;
      continue;
    }
    if (marker) { fence = marker; pending += line; continue; }
    const parsed = standaloneImage(content);
    const prepared = parsed ? imagePaths.get(parsed.target) : null;
    if (!parsed || !prepared) {
      pending += line;
      const inline = lineImages(content, references).filter((item) => imagePaths.has(item.target));
      if (inline.length) {
        flush();
        children.push(imageActions(`${id}-inline-${index++}`, inline, imagePaths));
      }
      continue;
    }
    const path = prepared.path;
    flush();
    const open = (cx) => {
      cx?.stop_propagation?.();
      openOverlay({ mod: "chat", kind: "dialog", width: 0.85, height: 0.85, props: { viewer: { path, w: prepared.w ?? null, h: prepared.h ?? null } } });
    };
    const preview = div().id(`markdown-image-${id}-${index}`).flex().items_start().gap(6)
      .child(div().id(`markdown-image-target-${id}-${index}`).cursor_pointer().tooltip(parsed.alt || path)
        .on_click((_e, cx) => parsed.link ? onLinkClick?.(parsed.link, cx) : open(cx))
        .child(image(path).max_w(1100).max_h(720)))
      .child(div().id(`image-enlarge-${id}-${index}`).h(24).min_w(24).px(6).flex().items_center().justify_center().rounded(5).cursor_pointer()
        .text_size(13).tooltip("Enlarge image").on_click((_e, cx) => open(cx)).child("⤢"));
    children.push(preview);
    index += 1;
  }
  flush();
  return children.length === 1 ? children[0] : v_flex().id(id).w_full().gap(8).children(children);
}

function imageActions(id, items, imagePaths) {
  return div().id(id).flex().gap(6).children(items.map((item, index) => {
    const prepared = imagePaths.get(item.target);
    const open = (cx) => {
      cx?.stop_propagation?.();
      openOverlay({ mod: "chat", kind: "dialog", width: 0.85, height: 0.85, props: { viewer: { path: prepared.path, w: prepared.w ?? null, h: prepared.h ?? null } } });
    };
    return div().id(`image-enlarge-${id}-${index}`).h(24).min_w(24).px(6).flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_size(12).tooltip(`Enlarge ${item.alt || "image"}`).on_click((_e, cx) => open(cx)).child(`Enlarge ${item.alt || "image"}`);
  }));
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
      if (segment.text) children.push(markdownWithImages({ id: `${id}-markdown-${index}`, text: segment.text, onLinkClick, preparedImages: prepared.images }));
      continue;
    }
    const diagram = diagrams.get(segment.index);
    if (diagram?.ok && diagram.path) {
      const open = (cx) => {
        cx?.stop_propagation?.();
        openOverlay({ mod: "chat", kind: "dialog", width: 0.85, height: 0.85, props: { viewer: { path: diagram.path } } });
      };
      children.push(div().id(`${id}-mermaid-${segment.index}`).w_full().flex().justify_center().relative().cursor_pointer()
        .tooltip("Enlarge diagram").on_click((_e, cx) => open(cx))
        .child(image(diagram.path).max_w(1100).max_h(720))
        .child(div().id(`mermaid-enlarge-${id}-${segment.index}`).absolute().top(6).right(6).h(24).min_w(24).px(6).flex().items_center().justify_center().rounded(5)
          .bg("#00000066").text_color("#ffffff").text_size(13).tooltip("Enlarge diagram").on_click((_e, cx) => open(cx)).child("⤢")));
    } else {
      children.push(markdownView(`${id}-mermaid-source-${segment.index}`, diagram?.fence ?? "", onLinkClick));
    }
  }
  return v_flex().id(id).w_full().gap(10).children(children);
}
