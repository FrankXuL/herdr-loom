import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { allNodes, fakeElement } from "./helpers/chat-cards-fixture.mjs";

const sourceFile = new URL("../mods/wb-file-preview/mermaid.js", import.meta.url);
const localRenderer = new URL("../runtime/mermaid/render.mjs", import.meta.url);
const source = await fs.readFile(sourceFile, "utf8");
const theme = {
  background: "#fafafa",
  foreground: "#222222",
  border: "#888888",
  accent: "#1262a3",
  muted: "#555555",
};

function stripModuleSyntax(text) {
  return text.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
}

function loadMermaid(home, palette = theme) {
  const markdownCalls = [];
  const imageCalls = [];
  const overlayCalls = [];
  const execCalls = [];
  const bindings = {
    appHome: () => home,
    div: fakeElement,
    exec: async (command, args, options) => {
      execCalls.push({ command, args, options });
      const invoked = spawnSync(process.execPath, [localRenderer.pathname, ...args.slice(1)], {
        cwd: path.dirname(localRenderer.pathname),
        encoding: "utf8",
        timeout: options?.timeout,
      });
      if (invoked.error) throw invoked.error;
      return { code: invoked.status ?? 1, stdout: invoked.stdout ?? "", stderr: invoked.stderr ?? "" };
    },
    image: (relative) => {
      imageCalls.push(relative);
      const image = fakeElement();
      image.imagePath = relative;
      return image;
    },
    openOverlay: (overlay) => overlayCalls.push(overlay),
    path,
    theme: () => palette,
    writeTextFile: async (file, text, expected) => {
      if (expected !== undefined) {
        let current;
        try { current = await fs.readFile(file, "utf8"); } catch (error) {
          if (error?.code !== "ENOENT") throw error;
          current = null;
        }
        if (current !== expected) throw new Error("write compare failed");
      }
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    },
    TextView: {
      markdown(id, text) {
        markdownCalls.push({ id, text });
        const el = fakeElement().id(id);
        el.viewText = text;
        el.on_link_click = (callback) => { el.linkHandler = callback; return el; };
        markdownCalls.at(-1).element = el;
        return el;
      },
    },
    v_flex: fakeElement,
  };
  const names = Object.keys(bindings);
  const api = new Function(...names, `${stripModuleSyntax(source)}\nreturn { prepareMarkdown, markdownBody, hasMarkdownImages };`)(
    ...names.map((name) => bindings[name]),
  );
  return { ...api, markdownCalls, imageCalls, execCalls, overlayCalls };
}

async function withHome(run) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-mermaid-test-"));
  try {
    return await run(home);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

function imagePaths(tree) {
  return allNodes(tree).filter((node) => typeof node.imagePath === "string").map((node) => node.imagePath);
}

test("renders a Chinese Mermaid flowchart with the shipped offline renderer", async () => {
  await withHome(async (home) => {
    const renderer = loadMermaid(home);
    const markdown = [
      "# 流程",
      "在编辑器中的未保存内容。",
      "```mermaid",
      "flowchart TD",
      "  A[开始] --> B{已准备好?}",
      "  B -->|是| C[发布完成]",
      "  B -->|否| A",
      "```",
      "渲染之后的文字。",
    ].join("\n");

    const prepared = await renderer.prepareMarkdown(markdown, "preview/uid");

    assert.equal(prepared.source, markdown);
    assert.equal(prepared.key, "preview/uid");
    assert.equal(prepared.diagrams.length, 1);
    assert.equal(prepared.diagrams[0].ok, true);
    assert.match(prepared.diagrams[0].path, /^data\/wb-file-preview\/mermaid\/[a-f0-9]{16}\/diagram-0\.svg$/);
    assert.equal(renderer.execCalls.length, 1, "all diagrams in a preview use one local renderer process");
    assert.equal(renderer.execCalls[0].command, "node");
    assert.deepEqual(renderer.execCalls[0].options, { on: null, timeout: 30_000 });
    assert.equal(renderer.execCalls[0].args[0], path.join(home, "mods", "wb-file-preview", "renderer", "render.mjs"));
    assert.equal((await fs.readdir(path.join(home, "data"))).filter((name) => name.startsWith("wb-file-preview-mermaid-")).length, 0);

    const svgPath = path.join(home, ...prepared.diagrams[0].path.split("/"));
    const svg = await fs.readFile(svgPath, "utf8");
    assert.match(svg, /^<svg\b/);
    assert.doesNotMatch(svg, /@import|fonts\.googleapis\.com|var\(|color-mix\(/i);
    assert.match(svg, /开始/);
    assert.match(svg, /已准备好\?/);
    assert.match(svg, /发布完成/);

    const onLinkClick = () => {};
    const body = renderer.markdownBody({ id: "md-uid-1", text: markdown, onLinkClick, prepared });
    assert.deepEqual(imagePaths(body), [prepared.diagrams[0].path]);
    const diagram = allNodes(body).find((node) => node._id === "md-uid-1-mermaid-0");
    assert.equal(typeof diagram?.onClick, "function", "a rendered Mermaid diagram opens the image viewer on click");
    diagram.onClick({}, { stop_propagation() {} });
    assert.deepEqual(renderer.overlayCalls.at(-1), {
      mod: "chat", kind: "dialog", width: 0.85, height: 0.85,
      props: { viewer: { path: prepared.diagrams[0].path } },
    });
    assert.equal(renderer.markdownCalls.map((call) => call.text).join(""), "# 流程\n在编辑器中的未保存内容。\n渲染之后的文字。");
    assert.ok(renderer.markdownCalls.every((call) => call.element.linkHandler === onLinkClick));
  });
});

test("standalone and inline image syntax outside Markdown code fences is prepared", async () => {
  await withHome(async (home) => {
    const renderer = loadMermaid(home);
    assert.equal(renderer.hasMarkdownImages("![chart](images/chart.svg)"), true);
    assert.equal(renderer.hasMarkdownImages("```md\n![code](images/code.svg)\n```"), false);
    assert.equal(renderer.hasMarkdownImages("~~~\n![unfinished](images/unfinished.svg)"), false);
    assert.equal(renderer.hasMarkdownImages("Text ![inline](images/inline.svg)"), true);
  });
});

test("standalone local Markdown images expose an enlarge action and linked images keep their link action", async () => {
  await withHome(async (home) => {
    const renderer = loadMermaid(home);
    const markdown = "![chart](images/chart.svg)\n\n[![linked](images/linked.png)](docs/report.md)\n\n![broken](images/broken.heic)\n\nInline ![chart](images/chart.svg) stays readable.\n\nReference ![chart][chart]\n\n[chart]: images/chart.svg\n\n![remote](https://example.test/chart.png)\n\n![escape](images/escape.svg)\n\n```md\n![code](images/code.svg)\n```\n\n```mermaid\nflowchart TD\n A-->B\n```";
    const project = path.join(home, "project", "docs");
    await fs.mkdir(path.join(project, "images"), { recursive: true });
    await fs.mkdir(path.join(home, "project"), { recursive: true });
    await fs.writeFile(path.join(project, "images", "chart.svg"), "<svg width=\"40\" height=\"20\"></svg>");
    await fs.writeFile(path.join(project, "images", "linked.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64"));
    await fs.writeFile(path.join(project, "images", "broken.heic"), "not a supported image");
    await fs.writeFile(path.join(home, "outside.svg"), "<svg></svg>");
    await fs.symlink(path.join(home, "outside.svg"), path.join(project, "images", "escape.svg"));
    const stale = path.join(home, "data", "wb-file-preview", "images", "0123456789abcdef-0123456789abcdef.svg");
    await fs.mkdir(path.dirname(stale), { recursive: true });
    await fs.writeFile(stale, "old generated preview");
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await fs.utimes(stale, old, old);
    const links = [];
    const onLinkClick = (url) => links.push(url);
    const resolveImage = (target) => /^(?:https?:|\/\/)/i.test(target) ? null : path.join(project, target);
    const prepared = await renderer.prepareMarkdown(markdown, "images", { resolveImage, projectRoot: path.join(home, "project") });
    assert.equal(prepared.images.length, 2, "external, code-fenced, and symlink-escaping targets are not copied");
    assert.deepEqual(prepared.images.map(({ w, h }) => [w, h]), [[40, 20], [1, 1]]);
    assert.equal(prepared.diagrams[0].ok, true, "one failed image conversion does not block Mermaid rendering");
    assert.equal(renderer.execCalls.length, 1, "all diagrams and validated local image copies share one Node renderer process");
    assert.match(prepared.images[0].path, /^data\/wb-file-preview\/images\/[a-f0-9]{16}-[a-f0-9]{16}\.svg$/);
    await fs.access(path.join(home, ...prepared.images[0].path.split("/")));
    await assert.rejects(fs.access(stale), { code: "ENOENT" });
    const body = renderer.markdownBody({ id: "images", text: markdown, onLinkClick, prepared });
    const nodes = allNodes(body);
    const zoomButtons = nodes.filter((node) => /^image-enlarge-/.test(node._id ?? ""));
    assert.equal(zoomButtons.length, 4, "standalone, linked, inline, and reference images each have an enlarge entry");
    zoomButtons[0].onClick({}, { stop_propagation() {} });
    assert.deepEqual(renderer.overlayCalls.at(-1), {
      mod: "chat", kind: "dialog", width: 0.85, height: 0.85,
      props: { viewer: { path: prepared.images[0].path, w: 40, h: 20 } },
    });
    const linked = nodes.find((node) => node._id?.startsWith("markdown-image-target-images-")
      && node._children.some((child) => child.imagePath === prepared.images[1].path));
    assert.equal(typeof linked?.onClick, "function");
    linked.onClick({}, {});
    assert.deepEqual(links, ["docs/report.md"]);
    assert.match(renderer.markdownCalls.map((call) => call.text).join("\n"), /https:\/\/example\.test\/chart\.png/);
    assert.match(renderer.markdownCalls.map((call) => call.text).join("\n"), /images\/code\.svg/);
    assert.match(renderer.markdownCalls.map((call) => call.text).join("\n"), /images\/broken\.heic/, "a failed image remains available as Markdown source");
    assert.match(renderer.markdownCalls.map((call) => call.text).join("\n"), /Inline !\[chart\]\(images\/chart\.svg\) stays readable/);
    assert.ok(nodes.some((node) => /^image-enlarge-images-markdown-\d+-inline-/.test(node._id ?? "")));
    const chartFile = path.join(project, "images", "chart.svg");
    await fs.writeFile(chartFile, "<svg width=\"80\" height=\"40\"></svg>");
    const nextTime = new Date(Date.now() + 2_000);
    await fs.utimes(chartFile, nextTime, nextTime);
    const refreshed = await renderer.prepareMarkdown(markdown, "images-refreshed", { resolveImage, projectRoot: path.join(home, "project") });
    assert.notEqual(refreshed.images[0].path, prepared.images[0].path, "changed source files get a new GPUI image cache path");
  });
});

test("a Mermaid diagram failure keeps successfully prepared Markdown images available", async () => {
  await withHome(async (home) => {
    const renderer = loadMermaid(home);
    const project = path.join(home, "project");
    await fs.mkdir(path.join(project, "docs", "images"), { recursive: true });
    await fs.writeFile(path.join(project, "docs", "images", "chart.svg"), "<svg width=\"48\" height=\"24\"></svg>");
    const markdown = "![chart](images/chart.svg)\n\n```mermaid\npie\n title Unsupported pie\n```";
    const prepared = await renderer.prepareMarkdown(markdown, "renderer-failed", {
      projectRoot: project,
      resolveImage: (target) => path.join(project, "docs", target),
    });
    assert.equal(prepared.images.length, 1);
    assert.equal(prepared.diagrams[0].ok, false);
    const body = renderer.markdownBody({ id: "renderer-failed", text: markdown, prepared });
    assert.deepEqual(imagePaths(body), [prepared.images[0].path]);
    assert.match(renderer.markdownCalls.at(-1).text, /Unsupported pie/);
  });
});

test("renders sequence participants and messages as real SVG", async () => {
  await withHome(async (home) => {
    const renderer = loadMermaid(home);
    const markdown = [
      "```mermaid",
      "sequenceDiagram",
      "  participant U as 用户",
      "  participant S as 服务端",
      "  U->>S: 发送请求",
      "  S-->>U: 返回结果",
      "```",
    ].join("\n");

    const prepared = await renderer.prepareMarkdown(markdown, "sequence-view");
    assert.equal(prepared.diagrams.length, 1);
    assert.equal(prepared.diagrams[0].ok, true);
    const svg = await fs.readFile(path.join(home, ...prepared.diagrams[0].path.split("/")), "utf8");
    for (const label of ["用户", "服务端", "发送请求", "返回结果"]) assert.ok(svg.includes(label), `SVG contains ${label}`);
    assert.match(svg, /^<svg\b/);
  });
});

test("composites transparent dark theme colors onto the background for readable nodes", async () => {
  await withHome(async (home) => {
    const darkTheme = {
      background: "#20242b",
      foreground: "#e8eaef",
      border: "#ffffff2d",
      raised: "#ffffff21",
      accent: "#8ab4f8",
      muted: "#aab4c5",
    };
    const renderer = loadMermaid(home, darkTheme);
    const markdown = "```mermaid\nflowchart TD\n  A[暗色节点] --> B[可读文字]\n```";
    const prepared = await renderer.prepareMarkdown(markdown, "dark-theme");
    const svg = await fs.readFile(path.join(home, ...prepared.diagrams[0].path.split("/")), "utf8");
    assert.equal(prepared.diagrams[0].ok, true);
    assert.match(svg, /#e8eaef/i);
    assert.match(svg, /#3d4046/i, "translucent raised color is composited over dark background");
    assert.match(svg, /#989ba1/i, "connectors use a readable foreground-to-background mix");
    assert.doesNotMatch(svg, /#f4f4f5/i);
  });
});

test("keeps the renderer's distinct XY series colors in the offline SVG", async () => {
  await withHome(async (home) => {
    const renderer = loadMermaid(home);
    const markdown = [
      "```mermaid",
      "xychart-beta",
      "  title \"Sales\"",
      "  x-axis [Jan, Feb, Mar]",
      "  bar [1, 3, 2]",
      "  line [3, 2, 4]",
      "```",
    ].join("\n");
    const prepared = await renderer.prepareMarkdown(markdown, "xy-series");
    assert.equal(prepared.diagrams[0].ok, true);
    const svg = await fs.readFile(path.join(home, ...prepared.diagrams[0].path.split("/")), "utf8");
    assert.match(svg, /#1262a3/i);
    assert.match(svg, /#1274a1/i);
    assert.doesNotMatch(svg, /@import|fonts\.googleapis\.com|var\(|color-mix\(/i);
  });
});

test("renders each valid diagram independently and keeps invalid and ordinary fences readable", async () => {
  await withHome(async (home) => {
    const renderer = loadMermaid(home);
    const markdown = [
      "Before.",
      "```mermaid",
      "flowchart LR",
      "  A[One] --> B[Two]",
      "```",
      "```js",
      "const untouched = true;",
      "```",
      "~~~mermaid",
      "pie",
      "  title Unsupported pie chart",
      "  \"A\": 1",
      "~~~",
      "```mermaid",
      "unknownDiagram",
      "  definitely not valid Mermaid syntax",
      "```",
      "After.",
    ].join("\n");

    const prepared = await renderer.prepareMarkdown(markdown, "mixed");
    assert.equal(prepared.diagrams.length, 3);
    assert.equal(prepared.diagrams.filter((diagram) => diagram.ok).length, 1);
    assert.equal(renderer.execCalls.length, 1);
    const body = renderer.markdownBody({ id: "mixed-body", text: markdown, onLinkClick: () => {}, prepared });
    assert.deepEqual(imagePaths(body), [prepared.diagrams[0].path]);
    const displayedMarkdown = renderer.markdownCalls.map((call) => call.text).join("\n");
    assert.match(displayedMarkdown, /const untouched = true;/);
    assert.match(displayedMarkdown, /Unsupported pie chart/);
    assert.match(displayedMarkdown, /definitely not valid Mermaid syntax/);
    assert.doesNotMatch(displayedMarkdown, /flowchart LR/);
    assert.match(displayedMarkdown, /Before\./);
    assert.match(displayedMarkdown, /After\./);
  });
});

test("falls back to linked Markdown when preparation is absent or stale", async () => {
  await withHome(async (home) => {
    const renderer = loadMermaid(home);
    const markdown = "See [docs](https://example.test).\n\n```mermaid\nflowchart TD\n A-->B\n```";
    const onLinkClick = () => {};
    const original = renderer.markdownBody({ id: "fallback", text: markdown, onLinkClick });
    assert.equal(renderer.markdownCalls.at(-1).text, markdown);
    assert.equal(renderer.markdownCalls.at(-1).element.linkHandler, onLinkClick);
    assert.equal(imagePaths(original).length, 0);
    const prepared = await renderer.prepareMarkdown(markdown, "current");
    const stale = renderer.markdownBody({ id: "fallback", text: `${markdown}\nchanged`, onLinkClick, prepared });
    assert.equal(renderer.markdownCalls.at(-1).text, `${markdown}\nchanged`);
    assert.equal(renderer.markdownCalls.at(-1).element.linkHandler, onLinkClick);
    assert.equal(imagePaths(stale).length, 0);
    assert.equal(renderer.execCalls.length, 1);
  });
});

test("prunes only old generated cache directories and reuses content across reopened previews", async () => {
  await withHome(async (home) => {
    const cache = path.join(home, "data", "wb-file-preview", "mermaid");
    const oldGenerated = path.join(cache, "0123456789abcdef");
    const unrelated = path.join(cache, "user-cache");
    await fs.mkdir(oldGenerated, { recursive: true });
    await fs.mkdir(unrelated, { recursive: true });
    await fs.writeFile(path.join(oldGenerated, "old.svg"), "old");
    await fs.writeFile(path.join(unrelated, "keep.txt"), "keep");
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000);
    await fs.utimes(oldGenerated, old, old);
    await fs.utimes(path.join(oldGenerated, "old.svg"), old, old);

    const renderer = loadMermaid(home);
    const markdown = "```mermaid\nflowchart TD\n  A[One] --> B[Two]\n```";
    const first = await renderer.prepareMarkdown(markdown, "first-open");
    const second = await renderer.prepareMarkdown(markdown, "reopened-with-new-uid");
    assert.equal(first.diagrams[0].path, second.diagrams[0].path);
    await assert.rejects(fs.stat(oldGenerated), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(unrelated, "keep.txt"), "utf8"), "keep");
  });
});

test("keeps the cache for a preview still shown while pruning old entries", async () => {
  await withHome(async (home) => {
    const renderer = loadMermaid(home);
    const firstSource = "```mermaid\nflowchart TD\n  A[Open] --> B[Visible]\n```";
    const first = await renderer.prepareMarkdown(firstSource, "still-open");
    renderer.markdownBody({ id: "visible-preview", text: firstSource, prepared: first });
    const cacheDir = path.join(home, ...first.diagrams[0].path.split("/").slice(0, 4));
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1_000);
    await fs.utimes(cacheDir, old, old);

    const nextSource = "```mermaid\nsequenceDiagram\n  A->>B: New render\n```";
    const next = await renderer.prepareMarkdown(nextSource, "another-preview");
    assert.equal(next.diagrams[0].ok, true);
    assert.ok((await fs.stat(cacheDir)).isDirectory());
  });
});

test("removes a malformed private manifest when the Node renderer fails", async () => {
  await withHome(async (home) => {
    const manifest = path.join(home, "data", "wb-file-preview-mermaid-invalid.json");
    const output = path.join(home, "data", "wb-file-preview", "mermaid", "0123456789abcdef");
    await fs.mkdir(path.dirname(manifest), { recursive: true });
    await fs.writeFile(manifest, "{");
    const result = spawnSync(process.execPath, [localRenderer.pathname, home, manifest, output, JSON.stringify(theme)], { encoding: "utf8" });
    assert.equal(result.status, 2);
    await assert.rejects(fs.stat(manifest), { code: "ENOENT" });
  });
});

test("cleans old generated manifests without touching unrelated app data", async () => {
  await withHome(async (home) => {
    const data = path.join(home, "data");
    const oldManifest = path.join(data, `wb-file-preview-mermaid-${"1".repeat(16)}-2-old.json`);
    const clearedManifest = path.join(data, `wb-file-preview-mermaid-${"2".repeat(16)}-3-cleared.json`);
    const unrelated = path.join(data, "user-note.json");
    await fs.mkdir(data, { recursive: true });
    await fs.writeFile(oldManifest, "old source");
    await fs.writeFile(clearedManifest, "");
    await fs.writeFile(unrelated, "keep");
    const old = new Date(Date.now() - 25 * 60 * 60 * 1_000);
    await fs.utimes(oldManifest, old, old);

    const renderer = loadMermaid(home);
    const markdown = "```mermaid\nflowchart TD\n  A[One] --> B[Two]\n```";
    const prepared = await renderer.prepareMarkdown(markdown, "cleanup");
    assert.equal(prepared.diagrams[0].ok, true);
    await assert.rejects(fs.stat(oldManifest), { code: "ENOENT" });
    await assert.rejects(fs.stat(clearedManifest), { code: "ENOENT" });
    assert.equal(await fs.readFile(unrelated, "utf8"), "keep");
  });
});
