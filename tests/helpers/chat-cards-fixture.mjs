import { readFileSync } from "node:fs";

import { QUOTE_HEADER, parseQuotedMessage, quoteChipLabel } from "../../mods/chat/delegation.js";
import { cardLive, defaultOpen, groupCards, groupContextLabel, groupSummary, latestAgentTool } from "../../mods/chat/rows.js";
import { SPACE } from "../../mods/chat/space.js";
import { commandChips, fileTarget, latestActionLabel, searchChips } from "../../mods/chat/tool-format.js";
import { ASYNC_QUESTIONS, parseAsyncQuestions } from "../../mods/chat/async-questions-data.js";

export const CARDS_SOURCE = readFileSync(new URL("../../mods/chat/cards.js", import.meta.url), "utf8");
const UTIL_SOURCE = readFileSync(new URL("../../mods/chat/util.js", import.meta.url), "utf8");

function stripModuleSyntax(source) {
  return source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
}

// Strict GPUI element test double: every element is a single-use linear value
// that throws if attached to a parent more than once via `.child()` or `.children()`.
export function fakeElement() {
  const node = {
    _isEl: true,
    _parented: false,
    _id: null,
    _children: [],
    _props: {},
    get idValue() { return this._id; },
    get childNodes() { return this._children; },
    get click() { return this.onClick; },
  };
  const attach = (value) => {
    if (value == null || value === false) return;
    if (typeof value === "object" && value._isEl) {
      if (value._parented) {
        throw new Error("element was already added to a parent; elements are single-use values");
      }
      value._parented = true;
    }
    node._children.push(value);
  };
  const builder = new Proxy(node, {
    get(target, method) {
      if (method in target || method === "onClick" || method === "onHover") return target[method];
      if (method === "id") return (value) => { target._id = value; return builder; };
      if (method === "child") return (value) => { attach(value); return builder; };
      if (method === "children") return (values) => {
        for (const value of values ?? []) attach(value);
        return builder;
      };
      if (method === "when") return (condition, render) => (condition ? (render(builder) ?? builder) : builder);
      if (method === "on_click") return (callback) => { target.onClick = callback; return builder; };
      if (method === "on_hover") return (callback) => { target.onHover = callback; return builder; };
      if (method === "toJSON") return undefined;
      return (...args) => { target._props[method] = args; return builder; };
    },
  });
  return builder;
}

export function isFakeElement(value) {
  return Boolean(value && typeof value === "object" && value._isEl);
}

export function allNodes(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const child of value) allNodes(child, out);
  } else {
    out.push(value);
    allNodes(value._children, out);
  }
  return out;
}

export function allText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(allText).join(" ");
  if (!value || typeof value !== "object") return "";
  return [value._children, value._props?.child].map(allText).join(" ");
}

export function loadUtil(overrides = {}) {
  const bindings = {
    svg: () => ({}),
    image: () => ({}),
    div: fakeElement,
    h_flex: fakeElement,
    appHome: () => "/app",
    exec: async () => ({ code: 0, stdout: "[]" }),
    readTextFile: async () => null,
    settings: () => ({}),
    setShared: () => {},
    shared: () => undefined,
    randomBytes: () => "ab",
    randomUUID: () => "cd",
    ...overrides,
  };
  const keys = Object.keys(bindings);
  return new Function(
    ...keys,
    `${stripModuleSyntax(UTIL_SOURCE)}\nreturn { providerTint, PROVIDER_NAMES };`,
  )(...keys.map((key) => bindings[key]));
}

export function loadCards(overrides = {}, exportNames = ["row", "item", "user", "delegationPrompt", "delegationReply"]) {
  const pluralDefault = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const bindings = {
    div: fakeElement,
    v_flex: fakeElement,
    h_flex: fakeElement,
    absTime: () => "",
    alpha: (color, amount) => `${color}/${amount}`,
    baseName: (value) => value,
    count: String,
    duration: String,
    fileChip: fakeElement,
    icon: (name, size) => {
      const el = fakeElement();
      el.child(`icon:${name}`);
      if (size !== undefined) el._props.iconSize = [size];
      return el;
    },
    money: String,
    plural: pluralDefault,
    relTime: String,
    shortPath: (value) => value,
    skillsOf: () => [],
    spinner: (size) => {
      const el = fakeElement();
      el.child(`spinner:${size}`);
      return el;
    },
    thumbnail: (id) => {
      const el = fakeElement();
      if (id !== undefined) el.id(id);
      return el;
    },
    typedText: (it, text) => text ?? it?.text ?? "",
    unwrapHc: (text) => ({ from: null, text }),
    PROVIDER_NAMES: { codex: "Codex" },
    providerIcon: (provider) => {
      const el = fakeElement();
      el.child(`provider-icon:${provider}`);
      return el;
    },
    providerTint: (provider, t) => t?.accent ?? null,
    blocks: (it) => {
      const el = fakeElement();
      el.child(it?.text ?? "");
      return el;
    },
    copyButton: () => fakeElement(),
    diffView: () => fakeElement(),
    markdown: (id, text, c) => {
      const el = fakeElement();
      el._markdownCall = { id, text, context: c };
      el.child(text ?? "");
      return el;
    },
    outputBox: (id, lines) => {
      const el = fakeElement();
      el.child((lines ?? []).map((line) => line.map((span) => span.text).join("")).join("\n"));
      return el;
    },
    prose: (id, text) => {
      const el = fakeElement();
      el.child(text ?? "");
      return el;
    },
    textDiff: (id, text) => {
      const el = fakeElement();
      el.child(text ?? "");
      return el;
    },
    cardLive,
    defaultOpen,
    groupCards,
    groupContextLabel,
    groupSummary,
    latestAgentTool,
    SPACE,
    QUOTE_HEADER,
    parseQuotedMessage,
    quoteChipLabel,
    commandChips,
    fileTarget,
    latestActionLabel,
    searchChips,
    ASYNC_QUESTIONS,
    parseAsyncQuestions,
    ...overrides,
  };
  const keys = Object.keys(bindings);
  const exportsExpr = exportNames
    .map((name) => `${name}: typeof ${name} === "undefined" ? null : ${name}`)
    .join(", ");
  return new Function(
    ...keys,
    `${stripModuleSyntax(CARDS_SOURCE)}\nreturn { ${exportsExpr} };`,
  )(...keys.map((key) => bindings[key]));
}
