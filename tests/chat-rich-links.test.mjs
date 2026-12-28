import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { fakeElement } from "./helpers/chat-cards-fixture.mjs";

const source = await readFile(new URL("../mods/chat/rich.js", import.meta.url), "utf8");

function stripModuleSyntax(text) {
  return text.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
}

function loadRich() {
  const textViews = [];
  const bindings = {
    div: fakeElement,
    v_flex: fakeElement,
    TextView: {
      markdown(id, text) {
        const element = fakeElement().id(id).child(text);
        textViews.push({ id, text, element });
        return element;
      },
    },
    SPACE: { headingAbove: 18, headingBelow: 10, block: 12 },
  };
  const rendered = new Function(...Object.keys(bindings), `${stripModuleSyntax(source)}\nreturn { markdown, blocks };`)(...Object.values(bindings));
  return { ...rendered, textViews };
}

function context(opened) {
  return { openLink: (url, cx) => opened.push({ url, cx }) };
}

function clickView(view, url, cx = "link-click") {
  view.element._props.on_link_click[0](url, cx);
}

test("bare HTTP URLs become native Markdown autolinks and click through the supplied safe opener", () => {
  const rich = loadRich();
  const opened = [];
  const urls = [
    "http://localhost:4317/api/status?ready=true#details",
    "https://127.0.0.1:8443/report?q=中文#片段",
    "https://example.test/docs/a(b)",
  ];
  const reply = `Open ${urls.join(" and ")}.`;

  const view = rich.markdown("reply", reply, context(opened));

  assert.equal(rich.textViews[0].text, `Open ${urls.map((url) => `<${url}>`).join(" and ")}.`);
  for (const url of urls) clickView(rich.textViews[0], url);
  assert.deepEqual(opened, urls.map((url) => ({ url, cx: "link-click" })));
  assert.equal(view, rich.textViews[0].element);
});

test("multiple URLs remain separate and a Chinese prefix or sentence punctuation stays outside", () => {
  const rich = loadRich();
  const reply = "打开链接：https://example.test/中文?q=一#节。再看 http://localhost:3000/one 和 https://example.test/two!";

  rich.markdown("reply-multiple", reply, context([]));

  assert.equal(
    rich.textViews[0].text,
    "打开链接：<https://example.test/中文?q=一#节>。再看 <http://localhost:3000/one> 和 <https://example.test/two>!",
  );
});

test("emphasis markers stay outside the link while underscores and balanced parentheses stay in its path", () => {
  const rich = loadRich();
  const reply = "**https://example.test/path_with_parts/a(b)** and *https://example.test/single*";

  rich.markdown("reply-emphasis", reply, context([]));

  assert.equal(
    rich.textViews[0].text,
    "**<https://example.test/path_with_parts/a(b)>** and *<https://example.test/single>*",
  );
});

test("English and Chinese sentence punctuation stays outside URLs while balanced parentheses stay linked", () => {
  const rich = loadRich();
  const opened = [];
  const reply = "See https://example.test/a(b)).,!?;:，。！？；：、 then https://example.test/end?x=1#tail。";

  rich.markdown("reply-punctuation", reply, context(opened));

  assert.equal(
    rich.textViews[0].text,
    "See <https://example.test/a(b)>).,!?;:，。！？；：、 then <https://example.test/end?x=1#tail>。",
  );
});

test("existing Markdown links, angle autolinks, images, code and local file links remain untouched", () => {
  const rich = loadRich();
  const reply = [
    "[web](https://example.test/already-linked)",
    "<https://example.test/angle-autolink>",
    "![chart](data/charts/answer.png)",
    "[source](./src/main.js#L27)",
    "[manual]: https://example.test/reference",
    "Use [manual] for the reference link.",
    "Inline `https://example.test/inline-code` remains code.",
    "    https://example.test/indented-code",
    "```text",
    "https://example.test/fenced-code",
    "```",
  ].join("\n\n");

  rich.markdown("reply-markdown", reply, context([]));

  assert.equal(rich.textViews[0].text, reply);
});

test("CRLF fenced blocks end before following prose URLs without changing block data", () => {
  const rich = loadRich();
  const opened = [];
  const markdown = "```text\r\nhttps://example.test/in-code\r\n```\r\nOpen https://example.test/after-fence";
  const item = { id: "crlf-fence", blocks: [{ type: "markdown", text: markdown }] };

  rich.blocks(item, context(opened));

  assert.equal(
    rich.textViews[0].text,
    "```text\r\nhttps://example.test/in-code\r\n```\r\nOpen <https://example.test/after-fence>",
  );
  assert.equal(item.blocks[0].text, markdown);
  clickView(rich.textViews[0], "https://example.test/after-fence");
  assert.deepEqual(opened, [{ url: "https://example.test/after-fence", cx: "link-click" }]);
});

test("plain streaming text and Markdown rich blocks share URL rendering", () => {
  const rich = loadRich();
  const opened = [];
  const c = context(opened);
  const streaming = { id: "streaming", text: "Live at http://localhost:8080/live" };
  const delegatedLive = rich.markdown("delegated-live", "Delegated stream at https://example.test/live", c);
  const finished = {
    id: "finished",
    text: "Final at https://example.test/final",
    blocks: [{ type: "markdown", text: "Final at https://example.test/final" }],
  };

  rich.blocks(streaming, c);
  rich.blocks(finished, c);

  assert.deepEqual(rich.textViews.map(({ text }) => text), [
    "Delegated stream at <https://example.test/live>",
    "Live at <http://localhost:8080/live>",
    "Final at <https://example.test/final>",
  ]);
  clickView(rich.textViews[0], "https://example.test/live");
  clickView(rich.textViews[1], "http://localhost:8080/live");
  clickView(rich.textViews[2], "https://example.test/final");
  assert.deepEqual(opened, [
    { url: "https://example.test/live", cx: "link-click" },
    { url: "http://localhost:8080/live", cx: "link-click" },
    { url: "https://example.test/final", cx: "link-click" },
  ]);
  assert.equal(delegatedLive, rich.textViews[0].element);
  assert.equal(streaming.text, "Live at http://localhost:8080/live");
  assert.equal(finished.blocks[0].text, "Final at https://example.test/final");
});
