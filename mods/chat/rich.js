// Rich content (visual-v2.md §3): an assistant message's blocks (markdown,
// highlighted code cards, mermaid diagrams), diffs with a line-number
// gutter, highlighted file excerpts and ANSI-colored command output.
// The host splits and highlights (protocol.md v2 `Block`, `syn:` spans);
// without blocks a message is one markdown block, as in v1.

import { div, image } from "gpui-kit";
import { appHome } from "herdr";
import { v_flex, h_flex, TextView } from "gpui-base";
import { alpha, codeLine, homeRel, icon, plural, spinner } from "./util.js";
import { SPACE } from "./space.js";

export const CODE_CAP = 30; // lines shown before "Show all N lines"
const RENDER_MAX = 600; // lines ever built for one block (the rest: copy it)
export const LINE_H = 19;
const RICH_LANGS = new Set(["md", "markdown", "html", "htm"]);
const IMAGE_LANGS = new Set(["image", "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"]);

export const prose = (id, text, openLink) => {
  const view = TextView.markdown(id, text).selectable(true);
  return openLink ? view.on_link_click((url, cx) => openLink(url, cx)) : view;
};

// Markdown → the chunks drawn one TextView each, so the space between
// paragraphs, lists, tables and headings is ours (space.js), not the
// renderer's: a heading line alone; else split at blank lines, outside code
// fences, and not inside a list (a loose list stays one chunk, its item
// spacing the renderer's). Reference-style link definitions need the whole
// text: then one chunk.
const FENCE = /^\s*(`{3,}|~{3,})/;
const HEADING = /^ {0,3}#{1,6}(\s|$)/;
const LIST = /^ {0,3}([-*+]|\d{1,9}[.)])(\s|$)/;
const REFDEF = /^ {0,3}\[[^\]]+\]:\s/m;

// Feed bare web addresses to TextView as CommonMark autolinks. Keep Markdown
// syntax that already owns its URL, plus code, out of the linkifier.
const URL_AT = /^https?:\/\/[^\s<>"'`，。！？；：、…]+/i;
const URL_END = new Set(".,!?;:，。！？；：、…*\"'”’»");
const CLOSE_PAIRS = { ")": "(", "]": "[", "}": "{", "）": "（", "】": "【", "〕": "〔", "〉": "〈", "》": "《", "」": "「", "』": "『" };
const REFERENCE = /^ {0,3}\[([^\]]+)\]:/;

function codeSpanEnd(text, start) {
  let run = 1;
  while (text[start + run] === "`") run++;
  for (let i = start + run; i < text.length;) {
    if (text[i] !== "`") { i++; continue; }
    let close = 1;
    while (text[i + close] === "`") close++;
    if (close === run) return i + close;
    i += close;
  }
  return -1;
}

function balancedEnd(text, start, open, close) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text[i] === "`") {
      const end = codeSpanEnd(text, i);
      if (end > i) { i = end - 1; continue; }
    }
    if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0) return i;
  }
  return -1;
}

function parenthesisEnd(text, start) {
  const end = balancedEnd(text, start, "(", ")");
  return end < 0 ? -1 : end + 1;
}

function markdownLinkEnd(text, start, references) {
  const labelEnd = balancedEnd(text, start, "[", "]");
  if (labelEnd < 0) return -1;
  const next = text[labelEnd + 1];
  if (next === "(") return parenthesisEnd(text, labelEnd + 1);
  if (next === "[") {
    const refEnd = balancedEnd(text, labelEnd + 1, "[", "]");
    if (refEnd >= 0) return refEnd + 1;
  }
  const label = text.slice(start + 1, labelEnd).trim().replace(/\s+/g, " ").toLowerCase();
  return references.has(label) ? labelEnd + 1 : -1;
}

function trimUrl(value) {
  let url = value;
  while (url && URL_END.has(url.at(-1))) url = url.slice(0, -1);
  while (url) {
    const close = url.at(-1);
    const open = CLOSE_PAIRS[close];
    if (!open) break;
    const opens = [...url].filter((char) => char === open).length;
    const closes = [...url].filter((char) => char === close).length;
    if (closes <= opens) break;
    url = url.slice(0, -1);
  }
  return url;
}

function linkifyLine(line, references) {
  if (!/https?:\/\//i.test(line)) return line;
  let out = "";
  for (let i = 0; i < line.length;) {
    if (line[i] === "\\") {
      const end = Math.min(line.length, i + 2);
      out += line.slice(i, end);
      i = end;
      continue;
    }
    if (line[i] === "`") {
      const end = codeSpanEnd(line, i);
      if (end > i) {
        out += line.slice(i, end);
        i = end;
        continue;
      }
    }
    if (line[i] === "<") {
      const end = line.indexOf(">", i + 1);
      if (end >= 0 && /^<https?:\/\//i.test(line.slice(i, end + 1))) {
        out += line.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    const linkStart = line[i] === "!" && line[i + 1] === "[" ? i + 1 : line[i] === "[" ? i : -1;
    if (linkStart >= 0) {
      const end = markdownLinkEnd(line, linkStart, references);
      if (end > linkStart) {
        out += line.slice(i, end);
        i = end;
        continue;
      }
    }
    const candidate = (line[i] === "h" || line[i] === "H") ? URL_AT.exec(line.slice(i))?.[0] : null;
    const before = line[i - 1] ?? "";
    if (candidate && !/[A-Za-z0-9_]/.test(before)) {
      const url = trimUrl(candidate);
      if (url.length >= "http://x".length) {
        out += `<${url}>`;
        i += url.length;
        continue;
      }
    }
    out += line[i++];
  }
  return out;
}

function linkifyMarkdown(text) {
  const source = String(text ?? "");
  if (!/https?:\/\//i.test(source)) return source;
  const lines = source.split("\n");
  const references = new Set(lines.map((line) => REFERENCE.exec(line)?.[1]?.trim().replace(/\s+/g, " ").toLowerCase()).filter(Boolean));
  let fence = null;
  return lines.map((line) => {
    if (fence) {
      const escaped = fence.marker[0] === "`" ? "`" : "~";
      const close = new RegExp(`^ {0,3}${escaped}{${fence.marker.length},}[ \\t]*\\r?$`).test(line);
      if (close) fence = null;
      return line;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (opening) {
      fence = { marker: opening[1] };
      return line;
    }
    if (/^(?: {4}|\t)/.test(line) || REFERENCE.test(line)) return line;
    return linkifyLine(line, references);
  }).join("\n");
}
export function mdChunks(text) {
  if (REFDEF.test(text)) return [{ text, heading: false }];
  const out = [];
  let cur = [], fence = null, blank = false;
  const push = () => { if (cur.length) out.push({ text: cur.join("\n"), heading: false }); cur = []; };
  for (const line of text.split("\n")) {
    if (fence) {
      cur.push(line);
      const f = FENCE.exec(line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length).trim()) fence = null;
      continue;
    }
    if (!line.trim()) { blank = cur.length > 0; continue; }
    if (HEADING.test(line)) { push(); out.push({ text: line, heading: true }); blank = false; continue; }
    if (blank) {
      if (LIST.test(cur[0]) && (LIST.test(line) || /^\s/.test(line))) cur.push("");
      else push();
      blank = false;
    }
    const f = FENCE.exec(line);
    if (f) fence = f[1];
    cur.push(line);
  }
  push();
  return out.length ? out : [{ text: " ", heading: false }];
}

// The space above a piece of an answer, after `prev` (null: the first).
const above = (heading, prev) => (prev == null ? 0 : heading ? SPACE.headingAbove : prev.heading ? SPACE.headingBelow : SPACE.block);

// Markdown as its chunks, spaced (one TextView when it's one chunk).
export function markdown(id, text, c) {
  const parts = mdChunks(text || " ");
  if (parts.length === 1) return prose(id, linkifyMarkdown(parts[0].text), c?.openLink);
  return v_flex().min_w(0).children(parts.map((p, j) => div().pt(above(p.heading, parts[j - 1])).child(prose(`${id}-${j}`, linkifyMarkdown(p.text), c?.openLink))));
}

// Whether a block starts or ends with a heading (for the space around it).
function edges(b) {
  if (b.type !== "markdown") return { first: false, last: false };
  const lines = (b.text ?? "").split("\n").filter((l) => l.trim());
  return { first: HEADING.test(lines[0] ?? ""), last: HEADING.test(lines[lines.length - 1] ?? "") };
}

// An assistant message's body.
export function blocks(it, c) {
  const list = it.blocks?.length ? it.blocks : [{ type: "markdown", text: it.text ?? "" }];
  let prev = null;
  return v_flex().min_w(0).children(list.map((b, i) => {
    const key = `${it.id}:${i}`;
    const e = edges(b);
    const gap = above(e.first, prev && { heading: prev.last });
    prev = e;
    let el;
    if (b.type === "code") el = (!b.open && c.codeView?.(key)) || codeCard(key, b.lang, b.code ?? "", b.lines, b.open, c);
    else if (b.type === "mermaid") el = mermaid(key, b, c);
    else el = c.codeView?.(key) || markdown(`md-${it.id}-${i}`, b.text, c);
    return div().pt(gap).child(el);
  }));
}

function plainLines(code) {
  return code.replace(/\n$/, "").split("\n").map((l) => [{ text: l }]);
}

// A copy button that shows ✓ for 1.5 s after copying.
export function copyButton(id, text, c, { size = 12, label = null } = {}) {
  const t = c.t;
  const done = c.copied(id);
  return h_flex().id(`copy-${id}`).h(22).px(6).gap(5).items_center().rounded(6).cursor_pointer()
    .text_size(11.5).text_color(done ? t.ansi2 : t.dim).hover((s) => s.bg(t.hover).text_color(done ? t.ansi2 : t.foreground))
    .tooltip(done ? "Copied" : "Copy").on_click((_e, cx) => c.copy(id, text, cx))
    .child(icon(done ? "check" : "copy", size)).when(Boolean(label), (e) => e.child(done ? "Copied" : label));
}

function previewKind(lang, open, code) {
  if (open) return null; // Keep an unfinished fence as source while it streams.
  const value = String(lang ?? "").trim().toLowerCase();
  if (RICH_LANGS.has(value)) return { kind: value === "md" ? "markdown" : value === "htm" ? "html" : value };
  if (!IMAGE_LANGS.has(value)) return null;
  const lines = String(code ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 1 || !/\.(?:png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(lines[0])) return null;
  const root = appHome();
  const rel = appImageRel(lines[0], root);
  if (!rel) return null;
  const base = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
  return { kind: "image", imageRel: rel, imagePath: /^[A-Za-z]:\/|^\//.test(lines[0].replace(/\\/g, "/")) ? lines[0] : `${base}/${rel}` };
}

// `image()` accepts paths relative to appHome. Absolute paths are accepted
// only when they are already inside appHome; URLs and parent traversal stay
// as source text and never cause a fetch or an out-of-scope file load.
export function appImageRel(source, root = appHome()) {
  let path = String(source ?? "").trim();
  if (!path || /^(?:https?:|data:|javascript:|blob:|\/\/)/i.test(path) || /[<>"']/.test(path)) return null;
  path = path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (/^(?:[A-Za-z]:\/|\/)/.test(path)) {
    const rel = homeRel(path, root);
    return rel && !rel.split("/").some((part) => part === ".." || part === "") ? rel : null;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) return null;
  const parts = path.split("/");
  if (parts.some((part) => part === ".." || part === "")) return null;
  return path;
}

function imagePreview(key, preview, c) {
  const { imagePath, imageRel } = preview;
  const size = /\.svg$/i.test(imagePath) ? c.svgSize?.(imagePath) ?? null : null;
  const colW = c.colW > 0 ? c.colW : 640;
  const maxWidth = Math.max(80, Math.min(colW - 24, 640));
  const fitted = size?.w > 0 && size?.h > 0
    ? Math.min(1, maxWidth / size.w, 480 / size.h)
    : null;
  const width = fitted == null ? null : Math.max(1, Math.round(size.w * fitted));
  const height = fitted == null ? null : Math.max(1, Math.round(size.h * fitted));
  const el = fitted == null ? image(imageRel).max_w(maxWidth).max_h(480) : image(imageRel).w(width).h(height);
  return div().id(`image-preview-${key}`).px(12).py(10).max_w(maxWidth + 24).max_h(500).overflow_hidden()
    .cursor_pointer().tooltip(imagePath).on_click((_e, cx) => c.enlarge?.(imagePath, size, cx)).child(el);
}

function richPreview(key, kind, code, c) {
  if (kind === "html") {
    const view = TextView.html(`html-${key.replace(/[^\w-]/g, "-")}`, code || " ").selectable(true);
    return c.openLink ? view.on_link_click((url, cx) => c.openLink(url, cx)) : view;
  }
  return prose(`preview-${key.replace(/[^\w-]/g, "-")}`, code || " ", c.openLink);
}

function sourceToggle(key, c, source) {
  const label = source ? "Show preview" : "Show source";
  return h_flex().id(`source-${key}`).h(22).px(6).gap(5).items_center().rounded(6).cursor_pointer().text_size(11.5).text_color(c.t.dim)
    .hover((s) => s.bg(c.t.hover).text_color(c.t.foreground)).on_click((_e, cx) => c.toggle(`src:${key}`, cx))
    .child(icon(source ? "eye" : "code", 12)).child(label);
}

function previewLength(code) {
  const text = String(code ?? "");
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
  return { lines, long: lines > CODE_CAP || text.length > 12_000 };
}

// A code card: language and copy on top, highlighted monospace lines below,
// capped at CODE_CAP lines until "Show all N lines".
export function codeCard(key, lang, code, lines, open, c) {
  const t = c.t;
  const previewInfo = previewKind(lang, open, code);
  const kind = previewInfo?.kind;
  const source = Boolean(kind && c.expanded.has(`src:${key}`));
  const preview = Boolean(kind && !source);
  const head = h_flex().h(30).pl(12).pr(6).gap(8).items_center().border_b_1().border_color(c.line)
    .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(lang || "text"))
    .when(Boolean(open), (e) => e.child(spinner(11, t.dim)))
    .when(Boolean(kind), (e) => e.child(sourceToggle(key, c, source)))
    .child(copyButton(`code:${key}`, code, c, { label: kind ? "Copy source" : null }));
  if (preview && kind === "image") {
    return v_flex().w_full().rounded(10).overflow_hidden().border_1().border_color(t.border).bg(c.codeBg)
      .child(head).child(imagePreview(key, previewInfo, c));
  }
  if (preview) {
    const expandedPreview = c.expanded.has(`code:${key}`);
    const length = previewLength(code);
    const foot = length.long
      ? h_flex().id(`code-more-${key}`).h(28).px(12).items_center().gap(6).border_t_1().border_color(c.line).cursor_pointer()
        .text_size(11.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => c.toggle(`code:${key}`, cx))
        .child(icon(expandedPreview ? "chevron-up" : "chevron-down", 12))
        .child(expandedPreview ? "Show less" : (length.lines > CODE_CAP ? `Show all ${length.lines} lines` : "Show full preview"))
      : null;
    const body = div().id(`preview-body-${key}`).w_full().overflow_hidden()
      .when(length.long && !expandedPreview, (e) => e.max_h(560))
      .child(richPreview(key, kind, code ?? " ", c));
    return v_flex().w_full().rounded(10).overflow_hidden().border_1().border_color(t.border).bg(c.codeBg)
      .child(head).child(body)
      .children(foot ? [foot] : []);
  }
  // Streaming (open fence): plain lines, one text run each, far cheaper to
  // rebuild every flush; highlighting arrives when the fence closes.
  const all = lines?.length && !open ? lines : plainLines(code);
  const n = all.length;
  const full = c.expanded.has(`code:${key}`);
  const shown = full ? all.slice(0, RENDER_MAX) : all.slice(0, CODE_CAP);
  const more = n - shown.length;
  const rendered = shown.map((l) => codeLine(l, t, t.foreground));
  // A finished block (codeview.js) scrolls sideways and selects; a streaming one is clipped.
  const body = (c.codeBody ? c.codeBody(rendered, code.replace(/\n$/, "").split("\n").slice(0, shown.length))
    : v_flex().px(12).py(8).overflow_hidden().children(rendered))
    .font_family(c.mono).text_size(12.5).line_height(`${LINE_H}px`).text_color(t.foreground);
  const foot = more > 0 || (full && n > CODE_CAP)
    ? h_flex().id(`code-more-${key}`).h(28).px(12).items_center().gap(6).border_t_1().border_color(c.line).cursor_pointer()
      .text_size(11.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => c.toggle(`code:${key}`, cx))
      .child(icon(full ? "chevron-up" : "chevron-down", 12))
      .child(full ? (more > 0 ? `Showing ${shown.length} of ${n} lines · copy for the rest` : "Show less") : `Show all ${n} lines`)
    : null;
  return v_flex().w_full().rounded(10).overflow_hidden().border_1().border_color(t.border).bg(c.codeBg)
    .child(head).child(body).children(foot ? [foot] : []);
}

// A mermaid block: the host's SVG (click to enlarge, "Show source"), its
// ASCII fallback, or the source while the fence streams.
function mermaid(key, b, c) {
  const t = c.t;
  if (b.open || (!b.svg && !b.ascii?.length)) return codeCard(key, "mermaid", b.source ?? "", null, b.open, c);
  const src = c.expanded.has(`src:${key}`);
  const rel = b.svg ? homeRel(b.svg, appHome()) : null;
  const size = rel ? c.svgSize(b.svg) : null;
  const head = h_flex().h(30).pl(12).pr(6).gap(4).items_center().border_b_1().border_color(c.line)
    .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(b.error && !rel ? "mermaid · shown as text" : "mermaid"))
    .child(h_flex().id(`src-${key}`).h(22).px(6).gap(5).items_center().rounded(6).cursor_pointer().text_size(11.5).text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => c.toggle(`src:${key}`, cx))
      .child(icon("code", 12)).child(src ? "Hide source" : "Show source"))
    .when(Boolean(rel), (e) => e.child(h_flex().id(`zoom-${key}`).h(22).px(6).items_center().rounded(6).cursor_pointer().text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Enlarge").on_click((_e, cx) => c.enlarge(b.svg, size, cx))
      .child(icon("maximize", 12))))
    .child(copyButton(`code:${key}`, b.source ?? "", c));
  let body;
  if (rel) {
    // Fit the column: the SVG's own aspect ratio once known (else a guess).
    const w = Math.min(c.colW - 26, size?.w ?? 600);
    const h = size ? Math.round((w * size.h) / size.w) : 260;
    // On hover a ⤢ at the top right says a click opens the zoomable viewer (the click is the body's).
    body = div().id(`svg-${key}`).relative().p(12).flex().justify_center().cursor_pointer().on_click((_e, cx) => c.enlarge(b.svg, size, cx))
      .on_hover((on, cx) => c.setSvgHover(key, on, cx))
      .child(image(rel).w(w).h(Math.min(h, 640)))
      .when(c.svgHover === key, (e) => e.child(div().absolute().top(8).right(8).w(26).h(26).flex().items_center().justify_center()
        .rounded(6).bg(alpha(t.popover, 0.92)).border_1().border_color(t.input).text_size(14).text_color(t.foreground).child("⤢")));
  } else {
    body = v_flex().id(`ascii-${key}`).px(12).py(8).overflow_hidden().font_family(c.mono).text_size(12.5).line_height(`${LINE_H}px`)
      .children(b.ascii.map((l) => codeLine(l, t, t.foreground)));
  }
  return v_flex().w_full().rounded(10).overflow_hidden().border_1().border_color(t.border).bg(c.codeBg)
    .child(head).child(body)
    .when(src, (e) => e.child(div().border_t_1().border_color(c.line).child(codeCard(`${key}:src`, "mermaid", b.source ?? "", null, false, c))));
}

// Styled lines (tool output, file excerpts) in a mono box, with an optional
// line-number gutter starting at `first`.
export function outputBox(key, lines, c, { first = null, cap = 400, color } = {}) {
  const t = c.t;
  if (lines.length > 1 && !lines[lines.length - 1]?.some?.((x) => x.text)) lines = lines.slice(0, -1);
  const n = lines.length;
  const from = Math.max(0, n - cap);
  const shown = lines.slice(from);
  const gutterW = first != null ? Math.max(2, String(first + n).length) * 7.6 + 14 : 0;
  const rows = shown.map((l, i) => {
    const line = codeLine(l, t, color ?? t.muted);
    if (first == null) return line;
    return h_flex().flex_none().child(div().flex_none().w(gutterW).pr(10).text_color(t.dim).opacity(0.7).flex().justify_end().child(String(first + from + i)))
      .child(line);
  });
  return v_flex().id(`out-${key}`).w_full().overflow_x_scroll().font_family(c.mono).text_size(12).line_height(`${LINE_H - 1}px`)
    .when(from > 0, (e) => e.child(div().text_size(11).text_color(t.dim).child(`… ${plural(from, "earlier line")}`)))
    .children(rows);
}

// diffLines (protocol v2): gutter with old/new numbers, +/− tints, highlighted spans.
export function diffView(key, lines, c, { cap = 600 } = {}) {
  const t = c.t;
  const shown = lines.filter((l) => l.kind !== "meta").slice(0, cap); // the card's title names the file
  const maxN = Math.max(...shown.map((l) => Math.max(l.old ?? 0, l.new ?? 0)), 9);
  const nw = String(maxN).length * 7.4 + 8;
  const rows = shown.map((l) => {
    if (l.kind === "hunk" || l.kind === "meta") {
      return h_flex().flex_none().h(LINE_H + 3).items_center().px(8).bg(alpha(t.ansi4, 0.07)).text_color(t.dim)
        .child(codeLine(l.spans, t, t.dim));
    }
    const add = l.kind === "add", del = l.kind === "del";
    const tint = add ? alpha(t.ansi2, 0.13) : del ? alpha(t.ansi1, 0.13) : null;
    let row = h_flex().flex_none().min_w_full()
      .child(div().flex_none().w(nw).pr(6).flex().justify_end().text_color(t.dim).opacity(0.75).child(l.old != null && !add ? String(l.old) : ""))
      .child(div().flex_none().w(nw).pr(6).flex().justify_end().text_color(t.dim).opacity(0.75).child(l.new != null && !del ? String(l.new) : ""))
      .child(div().flex_none().w(16).text_color(add ? t.ansi2 : del ? t.ansi1 : t.dim).child(add ? "+" : del ? "−" : " "))
      .child(codeLine(l.spans, t, t.foreground));
    if (tint) row = row.bg(tint);
    return row;
  });
  return v_flex().id(`diff-${key}`).w_full().rounded(6).overflow_hidden().overflow_x_scroll().bg(c.codeBg).py(4)
    .font_family(c.mono).text_size(12).line_height(`${LINE_H}px`)
    .children(rows)
    .when(lines.length > cap, (e) => e.child(div().px(8).text_size(11).text_color(t.dim).child(`… ${plural(lines.length - cap, "more line")}`)));
}

// A unified diff as text (v1 hosts): +/− tints only.
export function textDiff(key, text, c) {
  const lines = (text ?? "").replace(/\n$/, "").split("\n").slice(0, 600);
  let o = null, n = null;
  const dl = lines.map((l) => {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
    if (m) { o = Number(m[1]); n = Number(m[2]); return { kind: "hunk", spans: [{ text: l }] }; }
    if (l.startsWith("+++") || l.startsWith("---")) return { kind: "meta", spans: [{ text: l }] };
    if (l.startsWith("+")) return { kind: "add", new: n != null ? n++ : null, spans: [{ text: l.slice(1) }] };
    if (l.startsWith("-")) return { kind: "del", old: o != null ? o++ : null, spans: [{ text: l.slice(1) }] };
    const r = { kind: "ctx", old: o != null ? o++ : null, new: n != null ? n++ : null, spans: [{ text: l.replace(/^ /, "") }] };
    return r;
  });
  return diffView(key, dl, c);
}
