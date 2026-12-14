/**
 * MyFlicker-specific ACP extension layer.
 *
 * The generic ACP adapter in `acp-adapter.js` stays standard. This module is the
 * seam for MyFlicker-only behavior: transcript reference handling, 2.x session
 * capability detection, `contextWindow` (M1) synchronization, and the local
 * transcript fallback for `/resume` when ACP `session/list` is unavailable.
 *
 * The adapter calls these hooks (all optional):
 *   initialize(adapter, initializeResult)
 *   transcriptRef(adapter, ref) -> absolute transcript path or null
 *   sessionIdFromRef(adapter, ref)
 *   applySessionMeta(adapter, sessionResult)
 *   capabilities(adapter)             // extra state.capabilities (contextWindow, providerRuntime)
 *   handleCommand(adapter, prompt)     // `/context-window`, `/runtime` -> { disposition: "handled" }
 *   sync(adapter)                     // after configOptions / model changes
 *   supportsSessionList(adapter)
 *   isMethodNotFound(error)            // ACP -32601
 *   listLocalSessions(adapter, scope)  // same shape as `sessions.list()`
 */
import { createReadStream, readFileSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const DRIVER = "myflicker-jsonl";
const SUMMARY_BYTE_CAP = 512 * 1024;
const ALL_SCOPE_FILE_CAP = 4000;
const METHOD_NOT_FOUND = -32601;

// MyFlicker 2.x applies `contextWindow` quickly but may take its time to swap
// the Provider Runtime (`backend`); a timed-out switch must leave the previous
// active option intact instead of half-applying it.
export const CONFIG_SWITCH_TIMEOUT_MS = { contextWindow: 15000, providerRuntime: 30000 };

const CONTEXT_WINDOW_COMMAND = "context-window";
const RUNTIME_COMMAND = "runtime";
const BACKEND_LABELS = { myflicker: "MyFlicker", codex: "Codex", claude: "Claude Code" };

const states = new WeakMap();

function stateFor(adapter) {
  let state = states.get(adapter);
  if (!state) {
    state = { modern: false, listUnsupported: false, modelMeta: new Map() };
    states.set(adapter, state);
  }
  return state;
}

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

function positiveInteger(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return parsed > 0 ? parsed : null;
  }
  return null;
}

function optionValues(option) {
  const values = [];
  const visit = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (Array.isArray(item?.options)) visit(item.options);
      else if (Array.isArray(item?.values)) visit(item.values);
      else if (typeof item?.value === "string") values.push(item);
    }
  };
  visit(option?.options);
  return values;
}

function currentModelId(adapter) {
  return text(adapter.configOption?.("model")?.currentValue) ?? adapter.currentModelId ?? null;
}

function rememberModelMeta(adapter, models) {
  const state = stateFor(adapter);
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model?.modelId !== "string" || !model._meta || typeof model._meta !== "object") continue;
    state.modelMeta.set(model.modelId, model._meta);
  }
  const option = adapter.configOption?.("model");
  for (const item of optionValues(option)) {
    if (typeof item?.value === "string" && item._meta && typeof item._meta === "object") state.modelMeta.set(item.value, item._meta);
  }
}

function defaultAppHome(env = process.env) {
  return env.HERDR_APP_HOME || join(homedir(), ".config", "herdr-app");
}

function appHomeFromArgs(argv = process.argv.slice(2)) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") break;
    if (arg.startsWith("--app-home=")) return arg.slice("--app-home=".length);
    if (arg === "--app-home" && typeof argv[index + 1] === "string" && argv[index + 1] !== "--") return argv[index + 1];
  }
  return undefined;
}

/** Where the shared history-path resolver lives: the source tree, else <appHome>/data/quartz/providers. */
export function resolveHistoryPathsModuleUrl({ appHome, argv = process.argv.slice(2), env = process.env } = {}) {
  const source = new URL("../../providers/history-paths.mjs", import.meta.url);
  try {
    if (statSync(source).isFile()) return source;
  } catch {}
  const root = appHome ?? appHomeFromArgs(argv) ?? defaultAppHome(env);
  const installed = pathToFileURL(join(root, "data", "quartz", "providers", "history-paths.mjs"));
  try {
    if (statSync(installed).isFile()) return installed;
  } catch {}
  return null;
}

const historyPathsModules = new Map();

export function historyPathsModule(options = {}) {
  const url = resolveHistoryPathsModuleUrl(options);
  if (!url) return Promise.reject(new Error("cannot resolve the shared history-paths module"));
  const cached = historyPathsModules.get(url.href);
  if (cached) return cached;
  const loading = import(url.href).then((module) => {
    historyPathsModules.set(url.href, module);
    return module;
  });
  return loading;
}

function historyOptions(adapter) {
  const history = adapter.opts?.history ?? {};
  const configHome = typeof process.env.TAKUMI_CONFIG_HOME === "string" && process.env.TAKUMI_CONFIG_HOME
    ? process.env.TAKUMI_CONFIG_HOME
    : undefined;
  return {
    home: homedir(),
    ...(configHome ? { configHome } : {}),
    rootDir: history.rootDir,
    alternateRootDirs: Array.isArray(history.alternateRootDirs) ? history.alternateRootDirs : [],
  };
}

function myflickerConfigFile() {
  const configHome = process.env.TAKUMI_CONFIG_HOME;
  if (typeof configHome === "string" && configHome.trim()) return join(configHome, "config.json");
  return join(homedir(), ".myflicker", "config.json");
}

function localModelContextWindow(modelId) {
  if (!modelId) return null;
  let config;
  try {
    config = JSON.parse(readFileSync(myflickerConfigFile(), "utf8"));
  } catch {
    return null;
  }
  return positiveInteger(config?.modelContextWindows?.[modelId]);
}

function contextWindowFromOptions(adapter) {
  const option = adapter.configOption?.("contextWindow");
  const fromOption = positiveInteger(option?.currentValue);
  if (fromOption) return fromOption;
  const modelId = currentModelId(adapter) ?? localDefaultModel();
  const meta = modelId ? stateFor(adapter).modelMeta.get(modelId) : null;
  return positiveInteger(meta?.contextWindow?.currentValue) ?? localModelContextWindow(modelId);
}

function localDefaultModel() {
  try {
    return text(JSON.parse(readFileSync(myflickerConfigFile(), "utf8"))?.model);
  } catch {
    return null;
  }
}

/** A window size as the footer shows it: `1M`, `400K`, `272K`. */
function formatWindow(value) {
  const size = positiveInteger(value);
  if (!size) return "";
  if (size >= 1_000_000) return `${Number((size / 1_000_000).toFixed(1))}M`;
  if (size >= 1000) return `${Number((size / 1000).toFixed(1))}K`;
  return String(size);
}

function backendLabel(value) {
  const id = text(value);
  if (!id) return null;
  return BACKEND_LABELS[id.toLowerCase()] ?? id;
}

/** The `backend` option MyFlicker 2.x publishes as its Provider Runtime. */
function providerRuntimeCapability(adapter) {
  const option = adapter.configOption?.("backend");
  if (!option) return null;
  const options = optionValues(option).map((item) => ({
    value: item.value,
    label: text(item.name) ?? backendLabel(item.value) ?? item.value,
  }));
  const current = text(option.currentValue) ?? options[0]?.value ?? null;
  if (!current && !options.length) return null;
  return {
    current,
    label: options.find((item) => item.value === current)?.label ?? backendLabel(current) ?? current,
    options,
  };
}

/** The selectable `contextWindow` sizes plus the active one (from `session/new`, a model's `_meta`, or local config). */
function contextWindowCapability(adapter) {
  const option = adapter.configOption?.("contextWindow");
  const options = optionValues(option).map((item) => {
    const value = positiveInteger(item.value);
    return value ? { value, label: text(item.name) ?? formatWindow(value) } : null;
  }).filter(Boolean);
  const current = positiveInteger(option?.currentValue) ?? contextWindowFromOptions(adapter);
  if (!current) return null;
  return {
    current,
    label: options.find((item) => item.value === current)?.label ?? formatWindow(current),
    options,
  };
}

/** Resolve a typed command argument against an option's values or display labels. */
function optionValueFor(option, value) {
  const wanted = String(value ?? "").trim().toLowerCase();
  if (!wanted) return null;
  return optionValues(option).find((item) => (
    String(item.value).toLowerCase() === wanted
    || (text(item.name) ?? "").toLowerCase() === wanted
    || (text(item.name) ?? "").replace(/\s+/g, "-").toLowerCase() === wanted
  )) ?? null;
}

/** The default switch timeout, optionally shortened by tests through `opts`. */
function switchTimeout(adapter, kind) {
  return positiveInteger(adapter.opts?.configSwitchTimeouts?.[kind]) ?? CONFIG_SWITCH_TIMEOUT_MS[kind];
}

function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || !left || !right) return false;
  return left.replace(/\/+$/, "") === right.replace(/\/+$/, "");
}

const INJECTED_CONTEXT_RE = /<(system-reminder|CONTEXT_SUMMARY|SYSTEM_MESSAGE|user-prompt-submit-hook)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;
const UNCLOSED_LEADING_CONTEXT_RE = /^\s*<(system-reminder|CONTEXT_SUMMARY|SYSTEM_MESSAGE|user-prompt-submit-hook)(?:\s[^>]*)?>[\s\S]*$/i;

function stripInjectedContext(value) {
  let content = String(value ?? "");
  if (!content) return "";
  content = content.replace(INJECTED_CONTEXT_RE, "\n");
  return content.replace(UNCLOSED_LEADING_CONTEXT_RE, "").trim();
}

function contentText(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .filter((part) => ["text", "input_text", "output_text", "plain_text"].includes(part?.type) && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

async function readTranscriptSummary(file) {
  const summary = { title: null, firstMessage: "", cwd: null };
  let bytes = 0;
  let stream;
  try {
    stream = createReadStream(file, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      bytes += line.length + 1;
      if (bytes > SUMMARY_BYTE_CAP) break;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== "object") continue;
      if (!summary.cwd && typeof row.cwd === "string" && row.cwd) summary.cwd = row.cwd;
      if (row.type === "custom-title") {
        const title = text(row.meta?.generatedTitle) ?? text(row.customTitle ?? row.custom_title ?? row.title);
        if (title) summary.title = title;
      } else if (!summary.title) {
        summary.title = text(row.customTitle ?? row.custom_title ?? row.title);
      }
      if (!summary.firstMessage && row.type === "message" && row.role === "user"
        && row.isMeta !== true && row.isCompactSummary !== true) {
        const raw = typeof row.text === "string" ? row.text : contentText(row.content);
        summary.firstMessage = stripInjectedContext(raw);
      }
      if (summary.title && summary.firstMessage) break;
    }
  } catch {
    return summary;
  } finally {
    stream?.destroy();
  }
  return summary;
}

async function jsonlFilesIn(directory) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl") && !entry.name.endsWith(".lock"))
    .map((entry) => join(directory, entry.name));
}

async function projectDirectories(root) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return []; }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name));
}

async function localSessionRows(adapter, scope) {
  const { myflickerProjectDirs, myflickerProjectsRoots } = await historyPathsModule();
  const options = historyOptions(adapter);
  const cwd = typeof adapter.opts?.cwd === "string" ? adapter.opts.cwd : null;
  let directories = [];
  if (scope === "cwd" && cwd) {
    directories = myflickerProjectDirs(cwd, options);
  } else {
    for (const root of myflickerProjectsRoots(options)) directories.push(...await projectDirectories(root));
  }

  const files = [];
  for (const directory of new Set(directories)) {
    if (files.length >= ALL_SCOPE_FILE_CAP) break;
    files.push(...await jsonlFilesIn(directory));
  }

  const rows = new Map();
  for (const file of files.slice(0, ALL_SCOPE_FILE_CAP)) {
    const summary = await readTranscriptSummary(file);
    if (scope === "cwd" && summary.cwd && cwd && !samePath(summary.cwd, cwd)) continue;
    if (!summary.title && !summary.firstMessage) continue;
    const id = basename(file).replace(/\.jsonl$/i, "");
    if (rows.has(id)) continue;
    let modified = 0;
    try { modified = (await stat(file)).mtimeMs; } catch {}
    const name = summary.title ?? null;
    const path = stateFor(adapter).modern ? adapter.sessionRef(id) : file;
    adapter.sessionRefs?.set(path, id);
    adapter.titles?.set(id, name);
    rows.set(id, {
      path,
      name,
      firstMessage: name ?? summary.firstMessage ?? id,
      modified,
      messageCount: null,
      cwd: summary.cwd ?? cwd ?? null,
    });
  }
  return [...rows.values()].sort((left, right) => right.modified - left.modified);
}

export const myflickerAcpExtension = {
  id: "myflicker",

  matches(opts) {
    return opts?.id === "myflicker" || opts?.history?.driver === DRIVER;
  },

  initialize(adapter, initialized) {
    const state = stateFor(adapter);
    const capabilities = initialized?.agentCapabilities?.sessionCapabilities;
    // 0.5.1 advertises list/fork/resume; 2.x drops `list` (returns -32601) and
    // makes session/load take a session id instead of an absolute transcript.
    const modern = Boolean(capabilities && typeof capabilities === "object" && !capabilities.list);
    state.modern = modern;
    state.listUnsupported = modern;
    state.modelMeta.clear();
  },

  transcriptRef(adapter, ref) {
    if (stateFor(adapter).modern) return null;
    if (typeof ref !== "string" || !isAbsolute(ref) || !/\.jsonl$/i.test(ref)) return null;
    try {
      return statSync(ref).isFile() ? ref : null;
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
      throw error;
    }
  },

  sessionIdFromRef(adapter, ref) {
    return this.transcriptRef(adapter, ref);
  },

  applySessionMeta(adapter, result) {
    rememberModelMeta(adapter, result?.models?.availableModels);
  },

  /** Extra selectable ACP options the bundled host spreads into `state.capabilities`. */
  capabilities(adapter) {
    const contextWindow = contextWindowCapability(adapter);
    const providerRuntime = providerRuntimeCapability(adapter);
    return {
      ...(contextWindow ? { contextWindow } : {}),
      ...(providerRuntime ? { providerRuntime } : {}),
    };
  },

  /**
   * Intercept handled slash commands before `AcpAdapter.prompt()` echoes the
   * message and starts a run, so switching an option never lands in the
   * timeline. The host rolls its optimistic composer entry back when the
   * adapter answers `{ disposition: "handled" }`.
   */
  async handleCommand(adapter, prompt) {
    if (Array.isArray(prompt?.images) && prompt.images.length) return null;
    const raw = typeof prompt?.text === "string" ? prompt.text.trim() : "";
    const match = /^\/(context-window|runtime)(?:\s+([\s\S]*))?$/.exec(raw);
    if (!match) return null;
    const command = match[1];
    const value = (match[2] ?? "").trim();
    const title = command === CONTEXT_WINDOW_COMMAND ? "Context window" : "Provider Runtime";
    if (!value) throw new Error(`/${command} needs a value: ${this.availableValues(adapter, command)}`);

    if (command === CONTEXT_WINDOW_COMMAND) {
      const option = adapter.configOption?.("contextWindow");
      if (!option) throw new Error(`${adapter.name} does not expose a selectable context window.`);
      const target = optionValueFor(option, value);
      if (!target) throw new Error(`Unsupported ${title.toLowerCase()} "${value}": ${this.availableValues(adapter, command)}`);
      await this.switchOption(adapter, {
        configId: option.id ?? "contextWindow",
        value: target.value,
        timeoutMs: switchTimeout(adapter, "contextWindow"),
        title,
        label: text(target.name) ?? formatWindow(target.value) ?? target.value,
      });
      return { disposition: "handled" };
    }

    const option = adapter.configOption?.("backend");
    if (!option) throw new Error(`${adapter.name} does not expose a Provider Runtime.`);
    const target = optionValueFor(option, value) ?? optionValues(option).find((item) => backendLabel(item.value)?.toLowerCase() === value.toLowerCase());
    if (!target) throw new Error(`Unsupported ${title.toLowerCase()} "${value}": ${this.availableValues(adapter, command)}`);
    await this.switchOption(adapter, {
      configId: option.id ?? "backend",
      value: target.value,
      timeoutMs: switchTimeout(adapter, "providerRuntime"),
      title,
      label: text(target.name) ?? backendLabel(target.value) ?? target.value,
    });
    return { disposition: "handled" };
  },

  availableValues(adapter, command) {
    const option = adapter.configOption?.(command === CONTEXT_WINDOW_COMMAND ? "contextWindow" : "backend");
    const labels = optionValues(option).map((item) => text(item.name) ?? item.value);
    return labels.length ? labels.join(", ") : "no values are available";
  },

  /**
   * `session/set_config_option` with a fixed timeout. A timeout or RPC error
   * leaves `configOptions` and the active option exactly as they were, and
   * throws a message the Chat shows as a visible notice.
   */
  async switchOption(adapter, { configId, value, timeoutMs, title, label }) {
    const agent = adapter.require();
    const sessionId = adapter.requireSession();
    const previous = adapter.configOptions;
    // Keep the host's "command hasn't answered" hint quiet during a slow swap.
    const beat = setInterval(() => adapter.emit({ type: "heartbeat" }), 2000);
    try {
      const result = await agent.request("session/set_config_option", { sessionId, configId, value }, timeoutMs);
      if (Array.isArray(result?.configOptions)) {
        adapter.configOptions = result.configOptions;
      } else {
        adapter.configOptions = previous;
        const option = adapter.configOption?.(configId);
        if (option) option.currentValue = value;
      }
      adapter.applySessionMeta?.({ configOptions: adapter.configOptions, ...(result?.models ? { models: result.models } : {}) });
      return result;
    } catch (error) {
      adapter.configOptions = previous;
      const reason = error instanceof Error ? error.message : String(error);
      const seconds = Math.round(timeoutMs / 1000);
      const timedOut = /did not answer/.test(reason);
      throw new Error(`${title} could not switch to ${label}: ${reason}${timedOut ? ` (timed out after ${seconds} s)` : ""}. The previous ${title.toLowerCase()} is unchanged.`);
    } finally {
      clearInterval(beat);
    }
  },

  sync(adapter) {
    rememberModelMeta(adapter, []);
    const previous = adapter.contextWindow;
    const contextWindow = contextWindowFromOptions(adapter);
    if (!contextWindow || contextWindow === previous) return;
    adapter.contextWindow = contextWindow;
    // The unmodified host recomputes `usage.contextWindow` and `usage.percent`
    // from `usage()` on this event. Stay quiet until a window or live usage
    // exists (an initial sync has nothing to refresh).
    if (previous !== null || adapter.contextUsed !== null) adapter.emit?.({ type: "usage_update" });
  },

  supportsSessionList(adapter) {
    return stateFor(adapter).listUnsupported !== true;
  },

  isMethodNotFound(error) {
    const code = error?.rpcCode ?? error?.code;
    return code === METHOD_NOT_FOUND || /-32601/.test(String(error?.message ?? ""));
  },

  async listLocalSessions(adapter, scope) {
    stateFor(adapter).listUnsupported = true;
    return localSessionRows(adapter, scope === "cwd" ? "cwd" : "all");
  },
};

/** Return the extension hooks for a provider, or null when none apply. */
export function providerExtension(opts) {
  return myflickerAcpExtension.matches(opts) ? myflickerAcpExtension : null;
}
