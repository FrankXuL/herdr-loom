import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { allNodes, allText, fakeElement } from "./helpers/chat-cards-fixture.mjs";

const richSource = await readFile(new URL("../mods/chat/rich.js", import.meta.url), "utf8");
const codeViewSource = await readFile(new URL("../mods/chat/codeview.js", import.meta.url), "utf8");
const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
const t = {
  border: "#ddd", foreground: "#111", muted: "#777", dim: "#999", hover: "#eee", ansi2: "#0a0",
  background: "#fff", selection: "#ace", accent: "#05f", input: "#ccc", popover: "#fff",
};

function stripModuleSyntax(source) {
  return source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
}

function loadRich() {
  const textViews = [];
  const imagePaths = [];
  const home = "/app";
  const bindings = {
    div: fakeElement,
    image: (path) => {
      imagePaths.push(path);
      const el = fakeElement();
      el.imagePath = path;
      return el;
    },
    appHome: () => home,
    v_flex: fakeElement,
    h_flex: fakeElement,
    TextView: {
      markdown(id, text) {
        const el = fakeElement().id(id).child(text);
        el.viewKind = "markdown";
        el.viewText = text;
        textViews.push({ kind: "markdown", id, text, element: el });
        return el;
      },
      html(id, html) {
        const el = fakeElement().id(id).child(html);
        el.viewKind = "html";
        el.viewText = html;
        textViews.push({ kind: "html", id, text: html, element: el });
        return el;
      },
    },
    alpha: (color, amount) => `${color}@${amount}`,
    codeLine: (line) => fakeElement().child(line.map((span) => span.text).join("")),
    homeRel: (path, root) => {
      const value = String(path ?? "").replace(/\\/g, "/");
      const dir = String(root ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
      return value.startsWith(`${dir}/`) ? value.slice(dir.length + 1) : null;
    },
    icon: (name) => fakeElement().child(`icon:${name}`),
    plural: (n, word) => `${n} ${word}`,
    spinner: (size) => fakeElement().child(`spinner:${size}`),
    SPACE: { headingAbove: 18, headingBelow: 10, block: 12 },
  };
  const result = new Function(...Object.keys(bindings), `${stripModuleSyntax(richSource)}\nreturn { codeCard, markdown, appImageRel };`)(...Object.values(bindings));
  return { ...result, textViews, imagePaths };
}

function context(extra = {}) {
  const toggled = [];
  const copyCalls = [];
  const expanded = extra.expanded ?? new Set();
  return {
    t, mono: "monospace", line: "#ddd", codeBg: "#fafafa", colW: 640,
    expanded, copied: () => false,
    copy: (id, text, cx) => copyCalls.push({ id, text, cx }),
    toggle: (id) => {
      toggled.push(id);
      if (expanded.has(id)) expanded.delete(id);
      else expanded.add(id);
    },
    svgSize: () => null,
    ...extra,
    toggled,
    copyCalls,
  };
}

function nodeWithId(tree, id) {
  return allNodes(tree).find((node) => node._id === id);
}

test("closed markdown fences preview by default and keep source copy and source switching visible", () => {
  const rich = loadRich();
  const c = context();
  const source = "# Preview\n\nA **rich** answer.";
  const card = rich.codeCard("reply:0", "markdown", source, null, false, c);

  assert.deepEqual(rich.textViews.map(({ kind, text }) => ({ kind, text })), [{ kind: "markdown", text: source }]);
  assert.match(allText(nodeWithId(card, "copy-code:reply:0")), /Copy source/);
  assert.match(allText(nodeWithId(card, "source-reply:0")), /Show source/);
  nodeWithId(card, "source-reply:0").onClick(null, {});
  assert.deepEqual(c.toggled, ["src:reply:0"]);
  const sourceCard = rich.codeCard("reply:0", "markdown", source, null, false, c);
  assert.match(allText(nodeWithId(sourceCard, "source-reply:0")), /Show preview/);
  assert.equal(rich.textViews.length, 1, "source mode does not add a separate preview selection surface");
});

test("HTML fences use native HTML TextView and preserve normal link routing", () => {
  const rich = loadRich();
  const opened = [];
  const c = context({ openLink: (...args) => opened.push(args) });
  const source = '<h1>Report</h1><a href="https://example.test/report">Open report</a><img src="/app/images/chart.svg" alt="Chart">';
  const card = rich.codeCard("reply:1", "html", source, null, false, c);

  assert.equal(rich.textViews[0].kind, "html");
  assert.equal(rich.textViews[0].text, source);
  rich.textViews[0].element._props.on_link_click[0]("https://example.test/report", "link-click");
  assert.deepEqual(opened, [["https://example.test/report", "link-click"]]);
  assert.match(allText(nodeWithId(card, "copy-code:reply:1")), /Copy source/);
});

test("markdown image syntax remains in the existing native Markdown renderer", () => {
  const rich = loadRich();
  const imageMarkdown = "![chart](data/charts/answer.png)";
  rich.codeCard("reply:2", "md", imageMarkdown, null, false, context());

  assert.equal(rich.textViews[0].kind, "markdown");
  assert.equal(rich.textViews[0].text, imageMarkdown);
});

test("image fences render app-folder-relative images and reject external or escaping paths", () => {
  const rich = loadRich();
  const c = context();
  const card = rich.codeCard("reply:3", "image", "data/screenshots/diagram.png", null, false, c);

  assert.deepEqual(rich.imagePaths, ["data/screenshots/diagram.png"]);
  assert.ok(nodeWithId(card, "image-preview-reply:3"));
  assert.equal(rich.appImageRel("/app/data/screenshots/diagram.png"), "data/screenshots/diagram.png");
  assert.equal(rich.appImageRel("/private/diagram.png"), null);
  assert.equal(rich.appImageRel("../outside.png"), null);
  assert.equal(rich.appImageRel("https://example.test/diagram.png"), null);

  let svgSizeCalls = 0;
  const tallSvgContext = context({ colW: 200, svgSize: () => { svgSizeCalls++; return { w: 100, h: 1000 }; } });
  const tallSvg = rich.codeCard("reply:3a", "svg", "data/diagrams/tall.svg", null, false, tallSvgContext);
  const svgImage = allNodes(tallSvg).find((node) => node.imagePath === "data/diagrams/tall.svg");
  assert.equal(svgSizeCalls, 1);
  assert.deepEqual(svgImage._props.w, [48]);
  assert.deepEqual(svgImage._props.h, [480]);

  const bitmapContext = context({ svgSize: () => { throw new Error("raster image must not request SVG dimensions"); } });
  rich.codeCard("reply:3b", "png", "data/screenshots/diagram.png", null, false, bitmapContext);

  const imagesBefore = rich.imagePaths.length;
  const outside = rich.codeCard("reply:4", "image", "https://example.test/remote.png", null, false, c);
  assert.equal(rich.imagePaths.length, imagesBefore, "the remote image was not loaded");
  assert.match(allText(outside), /https:\/\/example\.test\/remote\.png/, "an unsupported image URL remains available as source");
  assert.equal(rich.appImageRel("/app/data/../private.png"), null, "absolute paths cannot escape appHome with parent segments");
});

test("long previews pass the full body to TextView and fold only by height", () => {
  const rich = loadRich();
  const c = context();
  const source = Array.from({ length: 42 }, (_, i) => `line ${i + 1}`).join("\n");
  const card = rich.codeCard("reply:5", "markdown", source, null, false, c);

  assert.match(allText(nodeWithId(card, "copy-code:reply:5")), /Copy source/);
  assert.equal(rich.textViews[0].text, source);
  assert.deepEqual(nodeWithId(card, "preview-body-reply:5")._props.max_h, [560]);
  assert.match(allText(nodeWithId(card, "code-more-reply:5")), /Show all 42 lines/);
  nodeWithId(card, "code-more-reply:5").onClick(null, {});
  assert.deepEqual(c.toggled, ["code:reply:5"]);
  const expanded = rich.codeCard("reply:5", "markdown", source, null, false, c);
  assert.equal(rich.textViews.at(-1).text, source);
  assert.equal(nodeWithId(expanded, "preview-body-reply:5")._props.max_h, undefined, "expanded content has no hard height cap");
  assert.match(allText(nodeWithId(expanded, "code-more-reply:5")), /Show less/);

  nodeWithId(expanded, "copy-code:reply:5").onClick(null, "copy-click");
  assert.deepEqual(c.copyCalls.at(-1), { id: "code:reply:5", text: source, cx: "copy-click" });

  const singleLine = "x".repeat(12_100);
  const minified = rich.codeCard("reply:5a", "markdown", singleLine, null, false, c);
  assert.equal(rich.textViews.at(-1).text, singleLine, "long single-line markup is not truncated before TextView");
  assert.match(allText(nodeWithId(minified, "code-more-reply:5a")), /Show full preview/);
  nodeWithId(minified, "code-more-reply:5a").onClick(null, {});
  const expandedMinified = rich.codeCard("reply:5a", "markdown", singleLine, null, false, c);
  assert.equal(nodeWithId(expandedMinified, "preview-body-reply:5a")._props.max_h, undefined);
  assert.match(allText(nodeWithId(expandedMinified, "code-more-reply:5a")), /Show less/);
});

test("an open markdown fence stays source while it streams", () => {
  const rich = loadRich();
  const card = rich.codeCard("reply:6", "markdown", "# Partial", null, true, context());

  assert.equal(rich.textViews.length, 0);
  assert.equal(nodeWithId(card, "source-reply:6"), undefined);
  assert.match(allText(card), /Partial/);
});

test("retained CodeView Copy source forwards the complete body without taking the selection-copy path", () => {
  const rich = loadRich();
  const owners = new Map();
  const codeBindings = {
    View: class {}, div: fakeElement, v_flex: fakeElement,
    Scrollbar: { horizontal: () => fakeElement() },
    theme: () => t,
    alpha: (color, amount) => `${color}@${amount}`,
    monoFont: () => "monospace",
    uiScale: () => 1,
    LINE_H: 19,
    codeCard: rich.codeCard,
    markdown: rich.markdown,
  };
  const codeExports = new Function(...Object.keys(codeBindings), `${stripModuleSyntax(codeViewSource)}\nreturn { CodeView, owners };`)(...Object.values(codeBindings));
  const fullSource = Array.from({ length: 45 }, (_, i) => `# row ${i + 1}`).join("\n");
  const copied = [];
  const selections = [];
  codeExports.owners.set("chat", {
    copy: (...args) => copied.push(args),
    copySelection: (...args) => selections.push(args),
    toggle() {},
  });
  const view = new codeExports.CodeView();
  view.p = { owner: "chat", key: "reply:7", lang: "markdown", code: fullSource, full: false, source: false, copied: false };
  view.viewW = 640;
  view.linesW = 0;
  view.sel = null;
  view.dragging = false;
  const card = view.render();
  const copy = nodeWithId(card, "copy-code:reply:7");
  assert.match(allText(copy), /Copy source/);
  copy.onClick(null, "retained-click");

  assert.deepEqual(copied, [["code:reply:7", fullSource, "retained-click"]]);
  assert.deepEqual(selections, []);

  view.p.source = true;
  const sourceCard = view.render();
  assert.match(allText(nodeWithId(sourceCard, "source-reply:7")), /Show preview/);
  assert.equal(rich.textViews.length, 1, "retained source mode reads the src state and leaves the preview selection surface");
});

test("Chat sends source and preview mode through CodeView retained props", () => {
  assert.match(mainSource, /source:\s*this\.expanded\.has\(`src:\$\{key\}`\)/);
  assert.match(mainSource, /p\.source === props\.source/);
  assert.match(mainSource, /else if \(id\.startsWith\("src:"\)\) this\.setCodeProps\(id\.slice\(4\), null, cx\)/);
});
