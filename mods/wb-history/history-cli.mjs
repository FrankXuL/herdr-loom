#!/usr/bin/env node

import { execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { groupFileName, normalizeGroupSnapshot } from "../chat/groups.js";
import { stripGroupContext } from "../chat/group-context.js";
import { REWIND_SESSION_ALIASES_FILE, resolveRewindSession, stripRewindContext } from "../chat/rewind.js";

const execFile = promisify(nodeExecFile);
const HISTORY_DRIVERS = new Set(["claude-jsonl", "codex-jsonl", "agy-jsonl", "pi-jsonl", "myflicker-jsonl"]);
const GROUP_PROVIDER = "groups";
const MAX_FIRST_MESSAGE = 200;
const MAX_PREVIEW_TEXT = 1600;
const MAX_GROUP_BODY = 4000;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;

const defaultAppHome = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function providerModule(name, appHome) {
  const installed = path.join(appHome, "data", "quartz", "providers", `${name}.mjs`);
  try {
    await fs.access(installed);
    return await import(pathToFileURL(installed).href);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../runtime/providers", `${name}.mjs`);
  return import(pathToFileURL(source).href);
}

async function providerContext(appHome = defaultAppHome()) {
  const [registry, paths] = await Promise.all([
    providerModule("registry", appHome),
    providerModule("history-paths", appHome),
  ]);
  return { appHome, providers: registry.providerStatuses({ appHome }), paths };
}

export async function readRewindAliases(appHome = defaultAppHome()) {
  try {
    const raw = await fs.readFile(path.join(appHome, "data", "herdr-chat", REWIND_SESSION_ALIASES_FILE), "utf8");
    const parsed = json(raw);
    if (!object(parsed) || parsed.version !== 1 || !object(parsed.aliases)) {
      throw new Error("The rewind session map has an unsupported format");
    }
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return { version: 1, aliases: {} };
    throw error;
  }
}

export function rewindTargets(aliases, provider) {
  const map = aliases?.aliases?.[provider];
  if (!object(map)) return new Set();
  return new Set(Object.values(map)
    .filter((reference) => typeof reference === "string" && reference)
    .map((reference) => resolveRewindSession(aliases, provider, reference)));
}

function rewindSources(aliases, provider, target) {
  const map = aliases?.aliases?.[provider];
  if (!object(map)) return [];
  return Object.keys(map).filter((reference) => resolveRewindSession(aliases, provider, reference) === target);
}

function historyProviders(providers) {
  return providers.filter((provider) => HISTORY_DRIVERS.has(provider.history?.driver));
}

function historyRoot(provider, { home, env, paths }) {
  const history = provider.history;
  const rootDir = String(history.rootDir ?? "");
  const segments = rootDir.split(/[\\/]+/).filter(Boolean);
  const override = history.envRoot && typeof env[history.envRoot] === "string" && env[history.envRoot]
    ? env[history.envRoot]
    : null;
  if (path.isAbsolute(rootDir)) return path.resolve(rootDir);
  if (history.driver === "pi-jsonl") return path.resolve(override || path.join(home, ...segments));
  if (history.driver === "myflicker-jsonl") return paths.myflickerProjectsRoot({ home, configHome: override, rootDir });
  if (override) {
    if (["claude-jsonl", "codex-jsonl", "agy-jsonl"].includes(history.driver)) {
      return path.resolve(override, ...segments.slice(1));
    }
    return path.resolve(override);
  }
  return path.resolve(home, ...segments);
}

function historyRoots(provider, options) {
  const primary = historyRoot(provider, options);
  const history = provider.history;
  if (provider.id !== "myflicker" || history.driver !== "myflicker-jsonl" || history.rootDir !== ".myflicker/projects") {
    return [primary];
  }
  const override = history.envRoot && typeof options.env[history.envRoot] === "string" && options.env[history.envRoot]
    ? options.env[history.envRoot]
    : null;
  return options.paths.myflickerProjectsRoots({
    home: options.home,
    configHome: override,
    rootDir: history.rootDir,
    alternateRootDirs: history.alternateRootDirs ?? [],
  });
}

function json(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .filter((part) => ["text", "input_text", "output_text", "plain_text"].includes(part?.type) && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function trimText(value, max) {
  const text = String(value ?? "").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

const INJECTED_CONTEXT_BLOCK_RE = /<(system-reminder|CONTEXT_SUMMARY|SYSTEM_MESSAGE|user-prompt-submit-hook)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;
const UNCLOSED_LEADING_CONTEXT_RE = /^\s*<(system-reminder|CONTEXT_SUMMARY|SYSTEM_MESSAGE|user-prompt-submit-hook)(?:\s[^>]*)?>[\s\S]*$/i;

export function stripInjectedContext(value) {
  let text = String(value ?? "");
  if (!text) return "";
  // Group Chat context envelopes are injected into native provider transcripts too
  // (members read their own copy), so every history/search surface strips them the
  // same way the Group Chat timeline does.
  text = stripGroupContext(text);
  text = text.replace(INJECTED_CONTEXT_BLOCK_RE, "\n");
  if (UNCLOSED_LEADING_CONTEXT_RE.test(text)) return "";
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function mergeAssistantText(previous, next) {
  if (!previous) return next;
  if (!next || previous === next || previous.startsWith(next)) return previous;
  if (next.startsWith(previous)) return next;
  return `${previous}\n${next}`;
}

function makeTurnCollector(retain) {
  const turns = [];
  const seen = new Map();
  let messageCount = 0;
  let firstMessage = "";

  return {
    turns,
    get messageCount() { return messageCount; },
    get firstMessage() { return firstMessage; },
    add(role, rawText, key = null, turnId = null) {
      const text = String(rawText ?? "").trim();
      if (!text) return;
      if (key && seen.has(key)) {
        const existing = seen.get(key);
        if (existing) existing.text = mergeAssistantText(existing.text, text);
        return;
      }
      const item = { role, text, key, ...(typeof turnId === "string" && turnId ? { turnId } : {}) };
      if (key) seen.set(key, retain > 0 ? item : null);
      if (role === "user" && !firstMessage) firstMessage = text;
      messageCount++;
      if (retain > 0) {
        turns.push(item);
        if (turns.length > retain) {
          const removed = turns.shift();
          if (removed.key && seen.get(removed.key) === removed) seen.set(removed.key, null);
        }
      }
    },
  };
}

function normalizeProvider(value) {
  return String(value ?? "").toLowerCase();
}

function timestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function normalizeCwd(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const resolved = path.resolve(value);
  try { return await fs.realpath(resolved); } catch { return resolved; }
}

async function sameCwd(left, right) {
  const [a, b] = await Promise.all([normalizeCwd(left), normalizeCwd(right)]);
  return Boolean(a && b && a === b);
}

export function encodeClaudeProject(cwd) {
  let encoded = cwd.replace(/[^A-Za-z0-9]/g, "-");
  if (encoded.length > 200) encoded = `${encoded.slice(0, 200)}-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}`;
  return encoded;
}

async function* jsonl(file, onReadFile = null) {
  onReadFile?.(file);
  const input = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const row = json(line);
      if (object(row)) yield row;
    }
  } catch {
    // A partially written or unreadable transcript should not hide its valid prefix.
  } finally {
    lines.close();
    input.destroy();
  }
}

export function parseClaudeTurn(row) {
  if (row.isSidechain === true) return null;
  const message = object(row.message) ?? {};
  if (message.isSidechain === true) return null;
  if (row.type === "user") {
    if (row.isMeta === true || row.isCompactSummary === true || message.isMeta === true || message.isCompactSummary === true) return null;
    const content = message.content ?? row.content;
    if (Array.isArray(content) && content.some((part) => part?.type === "tool_result")) return null;
    let text = textOf(content);
    const command = /^<command-name>\/?([^<]*)<\/command-name>[\s\S]*?(?:<command-args>([\s\S]*?)<\/command-args>)?/.exec(text.trim());
    if (command) text = `/${command[1].trim()}${command[2]?.trim() ? ` ${command[2].trim()}` : ""}`;
    if (/^<local-command-(?:stdout|stderr|caveat)>/.test(text.trim()) || /^\[Request interrupted by user/.test(text.trim())) return null;
    text = stripInjectedContext(text);
    if (!text) return null;
    return { role: "user", text };
  }
  if (row.type === "assistant") {
    const content = message.content ?? row.content;
    if (Array.isArray(content) && content.some((part) => part?.type === "tool_result")) return null;
    return { role: "assistant", text: textOf(content), key: typeof message.id === "string" ? `claude:${message.id}` : null };
  }
  return null;
}

async function readClaudeRows(file, onReadFile = null) {
  const rows = [];
  for await (const row of jsonl(file, onReadFile)) rows.push(row);
  return rows;
}

function claudeSidechain(row) {
  return row?.isSidechain === true || object(row?.message)?.isSidechain === true;
}

function claudeParentPath(rows, endId) {
  const byId = new Map();
  for (const row of rows) {
    if (claudeSidechain(row) || typeof row.uuid !== "string" || !row.uuid) continue;
    if (!byId.has(row.uuid)) byId.set(row.uuid, row);
  }
  const reverse = [];
  const visited = new Set();
  let id = endId;
  while (typeof id === "string" && id) {
    if (visited.has(id)) return null;
    const row = byId.get(id);
    if (!row) return null;
    visited.add(id);
    reverse.push(row);
    if (row.parentUuid == null || row.parentUuid === "") break;
    if (typeof row.parentUuid !== "string") return null;
    id = row.parentUuid;
  }
  return reverse.reverse();
}

function activeClaudeParentPath(rows) {
  const terminal = [...rows].reverse().find((row) =>
    (row.type === "user" || row.type === "assistant")
    && typeof row.uuid === "string" && row.uuid && !claudeSidechain(row));
  return terminal ? claudeParentPath(rows, terminal.uuid) ?? [] : [];
}

function collectClaudeRows(rows, retain, { fallbackCwd = null, readTitle = true } = {}) {
  const collector = makeTurnCollector(retain);
  let title = null;
  let cwd = fallbackCwd;
  let updatedAt = 0;
  for (const row of rows) {
    if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
    if (readTitle && row.type === "custom-title" && typeof row.customTitle === "string" && row.customTitle.trim()) title = row.customTitle.trim();
    if (readTitle && row.type === "session_info" && typeof row.name === "string" && row.name.trim()) title = row.name.trim();
    const rowUpdatedAt = timestamp(row.updated_at ?? row.created_at ?? row.timestamp);
    if (rowUpdatedAt != null) updatedAt = Math.max(updatedAt, rowUpdatedAt);
    const turn = parseClaudeTurn(row);
    if (turn) collector.add(turn.role, turn.text, turn.key);
  }
  return { ...collector, title, cwd, updatedAt };
}

async function readClaude(file, retain, onReadFile = null) {
  return collectClaudeRows(await readClaudeRows(file, onReadFile), retain);
}

function claudeCutPrefix(rows, beforeTurnId) {
  const effectivePath = activeClaudeParentPath(rows);
  const cut = effectivePath.findIndex((row) => row.uuid === beforeTurnId && row.type === "user");
  if (cut < 0) return null;
  return { effectivePath, prefix: effectivePath.slice(0, cut), removed: effectivePath.slice(cut) };
}

function sameClaudePrefix(expected, actual) {
  return expected.every((row, index) => {
    const current = actual[index];
    if (!current || current.uuid !== row.uuid || current.type !== row.type) return false;
    const expectedTurn = parseClaudeTurn(row);
    const currentTurn = parseClaudeTurn(current);
    return expectedTurn?.role === currentTurn?.role && expectedTurn?.text === currentTurn?.text;
  });
}

/** Read a Claude replacement through its effective JSONL parentUuid path. */
export async function readClaudeVisibleSession(ref, aliases = null, retain = 0, onReadFile = null) {
  const metadata = object(aliases?.rewindHistory?.claude?.[ref]);
  if (!metadata) return readClaude(ref, retain, onReadFile);

  const sourcePath = typeof metadata.forkSourcePath === "string" && metadata.forkSourcePath
    ? metadata.forkSourcePath
    : typeof metadata.sourcePath === "string" && metadata.sourcePath ? metadata.sourcePath : null;
  const beforeTurnId = typeof metadata.beforeTurnId === "string" ? metadata.beforeTurnId : null;
  let sourceRows = [];
  let cut = null;
  if (sourcePath && beforeTurnId) {
    sourceRows = await readClaudeRows(sourcePath, onReadFile);
    cut = claudeCutPrefix(sourceRows, beforeTurnId);
  }

  let targetExists = false;
  try { targetExists = (await fs.stat(ref)).isFile(); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  if (targetExists) {
    const targetRows = await readClaudeRows(ref, onReadFile);
    const targetPath = activeClaudeParentPath(targetRows);
    if (metadata.pending !== true) {
      return collectClaudeRows(targetPath, retain, { fallbackCwd: targetRows.find((row) => typeof row.cwd === "string")?.cwd ?? null, readTitle: false });
    }
    if (cut) {
      const sourceIds = new Set(cut.effectivePath.map((row) => row.uuid));
      const removedIds = new Set(cut.removed.map((row) => row.uuid));
      const targetIds = new Set(targetPath.map((row) => row.uuid));
      const hasNewUser = targetPath.slice(cut.prefix.length).some((row) =>
        row.type === "user" && !sourceIds.has(row.uuid) && parseClaudeTurn(row)?.role === "user");
      const removedTurnSurvived = [...removedIds].some((id) => targetIds.has(id));
      if (sameClaudePrefix(cut.prefix, targetPath) && hasNewUser && !removedTurnSurvived) {
        return collectClaudeRows(targetPath, retain, { fallbackCwd: targetRows.find((row) => typeof row.cwd === "string")?.cwd ?? null, readTitle: false });
      }
    }
  }

  const fallbackCwd = sourceRows.find((row) => typeof row.cwd === "string")?.cwd ?? null;
  return collectClaudeRows(cut?.prefix ?? [], retain, { fallbackCwd, readTitle: false });
}

function codexCompletedAssistantMessage(row) {
  if (row?.type !== "event_msg") return null;
  const payload = object(row.payload) ?? {};
  const item = object(payload.item) ?? {};
  if (payload.type !== "item_completed" || item.type !== "AgentMessage"
    || typeof item.id !== "string" || !item.id
    || typeof payload.turn_id !== "string" || !payload.turn_id) return null;
  return { itemId: item.id, turnId: payload.turn_id };
}

function attachCodexAssistantTurnId(turn, turnId) {
  if (!turn || turn.role !== "assistant" || typeof turnId !== "string" || !turnId) return;
  turn.turnId = turnId;
  turn.key = `codex:assistant:${turnId}`;
}

export function parseCodexTurn(row, agentMessageTurnIds = null) {
  const payload = object(row.payload) ?? {};
  if (row.type === "event_msg") {
    if (payload.type === "user_message") {
      return codexUserTurn(payload.text ?? payload.message ?? payload.content, { source: "event", turnId: payload.turn_id ?? null });
    }
    if (payload.type === "item_completed" && payload.item?.type === "UserMessage") {
      return codexUserTurn(payload.item.content ?? payload.item.text, {
        source: "event",
        turnId: payload.turn_id ?? null,
        key: payload.item.id ? `codex:user:${payload.item.id}` : null,
      });
    }
    return null;
  }
  if (row.type !== "response_item") return null;
  if (payload.type === "message" && ["user", "assistant"].includes(payload.role)) {
    if (payload.recipient || payload.source === "agent" || payload.isAgent === true) return null;
    const blocks = Array.isArray(payload.content)
      ? payload.content.filter((part) => ["text", "input_text", "output_text"].includes(part?.type))
      : payload.content;
    const turnId = payload.turn_id ?? row.turn_id ?? agentMessageTurnIds?.get?.(payload.id) ?? null;
    const key = payload.role === "assistant" && typeof turnId === "string" ? `codex:assistant:${turnId}` : null;
    if (payload.role === "user") return codexUserTurn(blocks, { key, source: "response_item", turnId });
    const text = textOf(blocks);
    return { role: payload.role, text, key, source: "response_item", turnId };
  }
  return null;
}

function codexUserText(value) {
  const raw = object(value) ? textOf(value.text ?? value.content) : textOf(value);
  const leadingTemplate = /^\s*(?:<environment_context(?:\s[^>]*)?>[\s\S]*?<\/environment_context\s*>|<AGENTS\.md(?:\s[^>]*)?>[\s\S]*?<\/AGENTS\.md\s*>|# AGENTS\.md instructions for [^\r\n]+\r?\n[ \t]*\r?\n[ \t]*<INSTRUCTIONS(?:\s[^>]*)?>[\s\S]*?<\/INSTRUCTIONS\s*>|<permissions instructions(?:\s[^>]*)?>[\s\S]*?<\/permissions instructions\s*>)[ \t]*(?:\r?\n)?/i;
  let text = raw;
  let previous;
  do {
    previous = text;
    text = text.replace(leadingTemplate, "");
  } while (text !== previous);
  return stripInjectedContext(text);
}

function codexUserTurn(value, metadata) {
  const text = codexUserText(value);
  return text ? { role: "user", text, ...metadata } : null;
}

async function readCodex(file, retain, onReadFile = null) {
  const collector = makeTurnCollector(retain);
  let cwd = null;
  let title = null;
  let id = null;
  const turns = [];
  const turnIds = [];
  const seenTurnIds = new Set();
  const agentMessageTurnIds = new Map();
  const pendingAssistantMessages = new Map();
  let hasUserEvents = false;
  for await (const row of jsonl(file, onReadFile)) {
    if (row.type === "session_meta") {
      const payload = object(row.payload) ?? {};
      if (!cwd && typeof payload.cwd === "string") cwd = payload.cwd;
      id ??= typeof payload.id === "string" && payload.id ? payload.id : null;
      title = title ?? payload.name ?? payload.title ?? null;
    }
    const payload = object(row.payload) ?? {};
    const rowTurnId = payload.turn_id ?? row.turn_id;
    if (typeof rowTurnId === "string" && rowTurnId && !seenTurnIds.has(rowTurnId)) {
      seenTurnIds.add(rowTurnId);
      turnIds.push(rowTurnId);
    }
    const completed = codexCompletedAssistantMessage(row);
    if (completed) {
      agentMessageTurnIds.set(completed.itemId, completed.turnId);
      for (const pending of pendingAssistantMessages.get(completed.itemId) ?? []) {
        attachCodexAssistantTurnId(pending, completed.turnId);
      }
      pendingAssistantMessages.delete(completed.itemId);
    }
    const turn = parseCodexTurn(row, agentMessageTurnIds);
    if (!turn) continue;
    if (turn.role === "user" && turn.source === "event") hasUserEvents = true;
    if (row.type === "response_item" && turn.role === "assistant" && !turn.turnId
      && typeof payload.id === "string" && payload.id) {
      const pending = pendingAssistantMessages.get(payload.id) ?? [];
      pending.push(turn);
      pendingAssistantMessages.set(payload.id, pending);
    }
    turns.push(turn);
  }
  for (const turn of turns) {
    if (turn.role === "user" && hasUserEvents && turn.source !== "event") continue;
    collector.add(turn.role, turn.text, turn.key, turn.turnId);
  }
  return { ...collector, id, title: typeof title === "string" && title.trim() ? title.trim() : null, cwd, turnIds };
}

function mergeCodexTurnLists(...lists) {
  const output = [];
  const keyed = new Map();
  for (const turns of lists) {
    for (const turn of turns) {
      const key = typeof turn.turnId === "string" && turn.turnId ? `${turn.turnId}\u0000${turn.role}` : null;
      const existing = key ? keyed.get(key) : null;
      if (existing) {
        if (turn.role === "assistant") existing.text = mergeAssistantText(existing.text, turn.text);
        continue;
      }
      const item = { ...turn };
      output.push(item);
      if (key) keyed.set(key, item);
    }
  }
  return output;
}

async function readCodexVisible(file, aliases, retain, visiting = new Set(), onReadFile = null) {
  const metadata = object(aliases?.rewindHistory?.codex?.[file]);
  if (!metadata) return readCodex(file, retain, onReadFile);
  const current = await readCodex(file, Number.MAX_SAFE_INTEGER, onReadFile);
  let source = null;
  let prefix = [];
  let prefixTurnIds = [];
  let historyValid = false;
  const sourcePath = typeof metadata?.sourcePath === "string" ? metadata.sourcePath : null;
  const beforeTurnId = typeof metadata?.beforeTurnId === "string" ? metadata.beforeTurnId : null;
  if (sourcePath && beforeTurnId && !visiting.has(file) && !visiting.has(sourcePath)) {
    const nextVisiting = new Set(visiting).add(file);
    source = await readCodexVisible(sourcePath, aliases, Number.MAX_SAFE_INTEGER, nextVisiting, onReadFile);
    const anchor = source.turnIds.indexOf(beforeTurnId);
    if (source.historyValid !== false && anchor >= 0) {
      prefixTurnIds = source.turnIds.slice(0, anchor);
      const retained = new Set(prefixTurnIds);
      prefix = source.turns.filter((turn) => retained.has(turn.turnId));
      historyValid = true;
    }
  }
  const visibleTurns = mergeCodexTurnLists(prefix, current.turns);
  const visibleTurnIds = [...new Set([...prefixTurnIds, ...current.turnIds])];
  const collector = makeTurnCollector(retain);
  for (const turn of visibleTurns) {
    const key = turn.key ?? (turn.turnId ? `codex:${turn.role}:${turn.turnId}` : null);
    collector.add(turn.role, turn.text, key, turn.turnId);
  }
  return {
    ...collector,
    id: current.id ?? source?.id ?? codexIdFromPath(file),
    title: metadata ? null : current.title ?? null,
    cwd: current.cwd ?? source?.cwd ?? null,
    turnIds: visibleTurnIds,
    historyValid,
  };
}

/** Read the visible Codex transcript at a canonical path, reconstructing exact retained turn prefixes. */
export async function readCodexVisibleSession(ref, aliases = null, retain = 0, onReadFile = null) {
  return readCodexVisible(ref, aliases, retain, new Set(), onReadFile);
}

function isCodexSubagentMeta(payload) {
  if (!object(payload)) return false;
  if (typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim()) return true;
  if (payload.source && typeof payload.source === "object" && payload.source.subagent) return true;
  return Boolean(
    typeof payload.session_id === "string"
    && typeof payload.id === "string"
    && payload.session_id
    && payload.id
    && payload.session_id !== payload.id
  );
}

async function readCodexMeta(file) {
  for await (const row of jsonl(file)) {
    if (row.type !== "session_meta") continue;
    const payload = object(row.payload) ?? {};
    return {
      id: typeof payload.id === "string" && payload.id ? payload.id : null,
      cwd: typeof payload.cwd === "string" ? payload.cwd : null,
      subagent: isCodexSubagentMeta(payload),
    };
  }
  return { id: null, cwd: null, subagent: false };
}

function stripAgyUserRequest(text) {
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
  if (match) return stripInjectedContext(match[1]);
  return stripInjectedContext(text);
}

export function parseAgyTurn(row) {
  if (row.sender || row.source === "subagent" || row.is_internal === true) return null;
  if (row.type === "USER_INPUT") {
    return { role: "user", text: stripAgyUserRequest(textOf(row.content ?? row.text ?? row.input)) };
  }
  if (row.type === "PLANNER_RESPONSE") {
    return { role: "assistant", text: textOf(row.content ?? row.response) };
  }
  if (row.type === "user" || row.type === "assistant") {
    return { role: row.type, text: textOf(row.content ?? row.text) };
  }
  // SYSTEM_MESSAGE entries are Antigravity subagent messages, not this chat's turns.
  return null;
}

async function readAgy(file, retain) {
  const collector = makeTurnCollector(retain);
  let title = null;
  let cwd = null;
  let updatedAt = null;
  for await (const row of jsonl(file)) {
    if (!title) title = row.title ?? row.custom_title ?? row.customTitle ?? null;
    if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
    const rowUpdatedAt = timestamp(row.updated_at ?? row.created_at ?? row.timestamp);
    if (rowUpdatedAt != null) updatedAt = Math.max(updatedAt ?? 0, rowUpdatedAt);
    const turn = parseAgyTurn(row);
    if (turn) collector.add(turn.role, turn.text);
  }
  return { ...collector, title: typeof title === "string" && title.trim() ? title.trim() : null, cwd, updatedAt };
}

export function parsePiTurn(row) {
  if (row.type !== "message") return null;
  const message = object(row.message) ?? {};
  if (!["user", "assistant"].includes(message.role)) return null;
  const raw = textOf(message.content ?? row.content);
  const text = message.role === "user" ? stripInjectedContext(raw) : raw.trim();
  return text ? { role: message.role, text, key: typeof message.responseId === "string" ? `pi:${message.responseId}` : null } : null;
}

/** Return Pi's persisted ancestry, or null when an older transcript has no usable entry graph. */
export function piActiveEntryIds(entries) {
  const rows = Array.isArray(entries) ? entries : [];
  const hasRewindMarker = rows.some((entry) => entry?.type === "custom" && entry.customType === "herdr-pi-rewind");
  const byId = new Map();
  for (const entry of rows) {
    if (typeof entry?.id === "string" && entry.id) byId.set(entry.id, entry);
    else if (entry?.type === "message" || entry?.type === "custom" && entry.customType === "herdr-pi-rewind") {
      return hasRewindMarker ? new Set() : null;
    }
  }
  const leafId = [...byId.keys()].at(-1);
  if (!leafId) return hasRewindMarker ? new Set() : null;
  const active = new Set();
  let currentId = leafId;
  while (currentId) {
    if (active.has(currentId)) return hasRewindMarker ? new Set() : null;
    active.add(currentId);
    const entry = byId.get(currentId);
    if (!entry) return hasRewindMarker ? new Set() : null;
    currentId = typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null;
  }
  return active;
}

async function readPi(file, retain) {
  const collector = makeTurnCollector(retain);
  const entries = [];
  const pendingTurns = [];
  let id = null;
  let title = null;
  let cwd = null;
  let updatedAt = null;
  for await (const row of jsonl(file)) {
    if (typeof row.id === "string" && row.id) entries.push({ id: row.id, parentId: row.parentId, type: row.type, customType: row.customType });
    else if (row.type === "message") entries.push({ type: "message" });
    if (row.type === "session") {
      if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
      if (!id && typeof row.id === "string") id = row.id;
      title ??= row.name ?? row.title ?? null;
    }
    const rowUpdatedAt = timestamp(row.timestamp);
    if (rowUpdatedAt != null) updatedAt = Math.max(updatedAt ?? 0, rowUpdatedAt);
    const turn = parsePiTurn(row);
    if (turn) pendingTurns.push({ id: typeof row.id === "string" ? row.id : null, turn });
  }
  const activeIds = piActiveEntryIds(entries);
  for (const { id: entryId, turn } of pendingTurns) {
    if (activeIds && (entryId === null || !activeIds.has(entryId))) continue;
    collector.add(turn.role, turn.text, turn.key);
  }
  return {
    ...collector,
    id,
    title: typeof title === "string" && title.trim() ? title.trim() : null,
    cwd,
    updatedAt,
  };
}

async function readPiSessionMeta(file) {
  for await (const row of jsonl(file)) {
    if (row.type !== "session") continue;
    return {
      id: typeof row.id === "string" ? row.id : null,
      cwd: typeof row.cwd === "string" ? row.cwd : null,
    };
  }
  return { id: null, cwd: null };
}

export function parseMyFlickerTurn(row) {
  if (row.type !== "message" || !["user", "assistant"].includes(row.role)
    || row.isMeta === true || row.isCompactSummary === true) return null;
  const raw = typeof row.text === "string" ? row.text : textOf(row.content);
  const withoutReference = stripRewindContext(raw);
  const text = row.role === "user" ? stripInjectedContext(withoutReference) : withoutReference.trim();
  if (!text) return null;
  const id = row.messageId ?? row.uuid ?? row.id;
  return { role: row.role, text, key: typeof id === "string" ? `myflicker:${id}` : null };
}

async function readMyFlicker(file, retain) {
  const collector = makeTurnCollector(retain);
  let title = null;
  let cwd = null;
  let updatedAt = null;
  for await (const row of jsonl(file)) {
    if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
    // The last `custom-title` row is the current name: a generated title can be
    // followed by a rename, so every such row is read, not only the first.
    if (row.type === "custom-title") {
      const meta = object(row.meta);
      const candidate = row.customTitle ?? row.custom_title ?? meta?.customTitle ?? meta?.generatedTitle ?? row.title;
      if (typeof candidate === "string" && candidate.trim()) title = candidate.trim();
    } else if (!title) title = row.title ?? row.customTitle ?? row.custom_title ?? null;
    const rowUpdatedAt = timestamp(row.timestamp ?? row.occurredAt);
    if (rowUpdatedAt != null) updatedAt = Math.max(updatedAt ?? 0, rowUpdatedAt);
    const turn = parseMyFlickerTurn(row);
    if (turn) collector.add(turn.role, turn.text, turn.key);
  }
  return {
    ...collector,
    title: typeof title === "string" && title.trim() ? title.trim() : null,
    cwd,
    updatedAt,
  };
}

function rewindContextTurns(metadata) {
  if (metadata?.mode !== "context" || !Array.isArray(metadata.prefix)) return null;
  const turns = [];
  for (const entry of metadata.prefix) {
    if (!object(entry)) continue;
    const text = stripRewindContext(String(entry.text ?? "")).trim();
    const reply = stripRewindContext(String(entry.reply ?? "")).trim();
    if (text) turns.push({ role: "user", text });
    if (reply) turns.push({ role: "assistant", text: reply });
  }
  return turns;
}

function withRewindContext(metadata, data, retain = 0) {
  const prefix = rewindContextTurns(metadata);
  if (!prefix) return data;
  const collector = makeTurnCollector(retain);
  for (const turn of [...prefix, ...(data?.turns ?? [])]) collector.add(turn.role, stripRewindContext(turn.text));
  return {
    ...data,
    ...collector,
    firstMessage: collector.firstMessage || data?.firstMessage || "",
    messageCount: prefix.length + (data?.messageCount ?? data?.turns?.length ?? 0),
    cwd: data?.cwd ?? metadata.cwd ?? null,
    title: null,
  };
}

function myflickerReferenceId(reference) {
  const value = String(reference ?? "");
  const basename = path.basename(value).replace(/\.jsonl$/i, "");
  if (value.includes("/.local/state/herdr-chat/acp/myflicker/")) {
    try { return decodeURIComponent(basename); } catch { return null; }
  }
  return basename || null;
}

function myflickerSourceMetadata(aliases, reference) {
  const id = myflickerReferenceId(reference);
  const history = object(aliases?.rewindHistory?.myflicker);
  if (!id || !history) return [];
  return Object.values(history).filter((metadata) => object(metadata) && metadata.sourceId === id
    && typeof metadata.replacementId === "string" && metadata.replacementId !== id
    && myflickerReferenceId(metadata.sourcePath) === id && typeof metadata.cwd === "string");
}

async function myflickerPhysicalReferenceMatchesSource(aliases, reference, paths) {
  const candidates = myflickerSourceMetadata(aliases, reference);
  if (!candidates.length) return true;
  const data = await readMyFlicker(reference, 0);
  const cwd = data.cwd ?? await myflickerLockCwd(reference);
  if (cwd) {
    for (const metadata of candidates) if (await sameCwd(metadata.cwd, cwd)) return true;
    return false;
  }
  return candidates.some((metadata) => path.basename(path.dirname(reference)) === paths.myflickerProjectSlug(metadata.cwd));
}

function rewindMetadataForReference(aliases, provider, reference, paths = null) {
  const direct = object(aliases?.rewindHistory?.[provider]?.[reference]);
  if (direct || provider !== "myflicker") return direct;
  const id = myflickerReferenceId(reference);
  if (!id) return null;
  const history = object(aliases?.rewindHistory?.[provider]);
  for (const [targetRef, metadata] of Object.entries(history ?? {})) {
    if (!object(metadata) || metadata.replacementId !== id || myflickerReferenceId(targetRef) !== id) continue;
    if (paths && !String(reference).includes("/.local/state/herdr-chat/acp/myflicker/")) {
      if (typeof metadata.cwd !== "string" || path.basename(path.dirname(reference)) !== paths.myflickerProjectSlug(metadata.cwd)) continue;
    }
    return metadata;
  }
  return null;
}

async function existingMyFlickerTranscript(reference, metadata, options) {
  if (reference?.endsWith(".jsonl")) {
    try { if ((await fs.stat(reference)).isFile()) return reference; } catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  const id = myflickerReferenceId(reference) ?? metadata?.replacementId;
  const cwd = metadata?.cwd;
  if (!id || !cwd) return null;
  const directories = options.paths.myflickerProjectDirs(cwd, {
    home: options.home,
    configHome: options.override,
    rootDir: options.rootDir,
    alternateRootDirs: options.alternateRootDirs,
  });
  for (const directory of directories) {
    const file = path.join(directory, `${id}.jsonl`);
    try { if ((await fs.stat(file)).isFile()) return file; } catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  return null;
}

async function statUpdatedAt(file) {
  try { return (await fs.stat(file)).mtimeMs; } catch { return 0; }
}

async function defaultRunCommand(command, args, options = {}) {
  try {
    const result = await execFile(command, args, {
      encoding: "utf8",
      timeout: options.timeout ?? 2500,
      maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
      ...(options.env ? { env: options.env } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    return { code: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } catch (error) {
    return {
      code: Number.isInteger(error?.code) ? error.code : 1,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      stderr: typeof error?.stderr === "string" ? error.stderr : String(error?.message ?? error ?? ""),
    };
  }
}

function parseAgyList(stdout) {
  const rows = new Map();
  const pattern = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+.+?\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?:\s+(?:idle|active))?\s+(.+)$/i;
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const match = pattern.exec(line.trim());
    if (!match) continue;
    rows.set(match[1], { updatedAt: timestamp(`${match[2]}T${match[3]}:00`), title: match[4].trim() });
  }
  return rows;
}

async function listClaude(cwd, projectsRoot, provider = "claude", aliases = null) {
  const projectDir = path.join(projectsRoot, encodeClaudeProject(cwd));
  let entries;
  try { entries = await fs.readdir(projectDir, { withFileTypes: true }); } catch { return []; }
  const sessions = [];
  const emitted = new Set();
  const targets = rewindTargets(aliases, provider);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name.startsWith("agent-")) continue;
    const sessionRef = path.join(projectDir, entry.name);
    if (resolveRewindSession(aliases, provider, sessionRef) !== sessionRef) continue;
    const data = await readClaudeVisibleSession(sessionRef, aliases, 0);
    if (!data.cwd || !await sameCwd(data.cwd, cwd)) continue;
    const updatedAt = Math.max(await statUpdatedAt(sessionRef), data.updatedAt ?? 0);
    const id = entry.name.slice(0, -".jsonl".length);
    sessions.push({
      id,
      provider,
      cwd,
      title: data.title,
      firstMessage: trimText(data.firstMessage, MAX_FIRST_MESSAGE),
      updatedAt,
      messageCount: data.messageCount,
      sessionRef,
      ...(targets.has(sessionRef) ? { rewindAlias: true } : {}),
    });
    emitted.add(sessionRef);
  }
  const history = object(aliases?.rewindHistory?.[provider]);
  for (const sessionRef of Object.keys(history ?? {})) {
    if (emitted.has(sessionRef) || !targets.has(sessionRef) || resolveRewindSession(aliases, provider, sessionRef) !== sessionRef) continue;
    const data = await readClaudeVisibleSession(sessionRef, aliases, 0);
    if (!data.cwd || !await sameCwd(data.cwd, cwd)) continue;
    sessions.push({
      id: path.basename(sessionRef, ".jsonl"),
      provider,
      cwd,
      title: null,
      firstMessage: trimText(data.firstMessage, MAX_FIRST_MESSAGE),
      updatedAt: Math.max(await statUpdatedAt(sessionRef), data.updatedAt ?? 0),
      messageCount: data.messageCount,
      sessionRef,
      rewindAlias: true,
    });
  }
  return sessions;
}

async function readCodexIndex(codexRoot) {
  const file = path.join(codexRoot, "session_index.jsonl");
  let buffer;
  try { buffer = await fs.readFile(file); } catch { return new Map(); }
  if (buffer.length > MAX_INDEX_BYTES) {
    buffer = buffer.subarray(buffer.length - MAX_INDEX_BYTES);
    const newline = buffer.indexOf(0x0a);
    if (newline >= 0) buffer = buffer.subarray(newline + 1);
  }
  const index = new Map();
  for (const line of buffer.toString("utf8").split(/\r?\n/)) {
    const row = object(json(line));
    if (typeof row?.id !== "string") continue;
    const updatedAt = timestamp(row.updated_at ?? row.updatedAt);
    const title = row.title ?? row.thread_name ?? row.name ?? null;
    const previous = index.get(row.id);
    if (!previous || updatedAt != null && (previous.updatedAt == null || updatedAt > previous.updatedAt)) {
      index.set(row.id, { updatedAt, title: typeof title === "string" && title.trim() ? title.trim() : null });
    }
  }
  return index;
}

async function findCodexRollouts(root) {
  const files = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl")) files.push(file);
    }
  }
  return files;
}

function codexIdFromPath(file) {
  return /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(file)?.[1] ?? null;
}

async function listCodex(cwd, sessionsRoot, provider = "codex", aliases = null) {
  const codexRoot = path.dirname(sessionsRoot);
  const [index, files] = await Promise.all([readCodexIndex(codexRoot), findCodexRollouts(sessionsRoot)]);
  const targets = rewindTargets(aliases, provider);
  const fileRefs = new Set(files.map((file) => path.resolve(file)));
  const sessions = [];
  for (const sessionRef of files) {
    if (resolveRewindSession(aliases, provider, sessionRef) !== sessionRef) continue;
    const id = codexIdFromPath(sessionRef);
    if (!id) continue;
    const meta = await readCodexMeta(sessionRef);
    if (meta.subagent || !meta.cwd || !await sameCwd(meta.cwd, cwd)) continue;
    const data = await readCodexVisibleSession(sessionRef, aliases, 0);
    const sessionId = data.id ?? meta.id ?? id;
    const rewindAlias = targets.has(sessionRef);
    const indexed = rewindAlias ? null : index.get(sessionId) ?? index.get(id);
    const mtime = await statUpdatedAt(sessionRef);
    sessions.push({
      id: sessionId,
      provider,
      cwd,
      title: rewindAlias ? null : data.title ?? indexed?.title ?? null,
      firstMessage: trimText(data.firstMessage, MAX_FIRST_MESSAGE),
      updatedAt: rewindAlias ? mtime : Math.max(indexed?.updatedAt ?? 0, mtime),
      messageCount: data.messageCount,
      sessionRef,
      rewindAlias,
    });
  }
  const aliasMap = aliases?.aliases?.[provider];
  if (object(aliasMap)) {
    const sessionRoot = path.resolve(sessionsRoot);
    const emitted = new Set(sessions.map((session) => path.resolve(session.sessionRef)));
    for (const sourceRef of Object.keys(aliasMap)) {
      const sessionRef = resolveRewindSession(aliases, provider, sourceRef);
      const source = path.resolve(sourceRef);
      const target = path.resolve(sessionRef);
      const relativeSource = path.relative(sessionRoot, source);
      if (target === source || fileRefs.has(target) || emitted.has(target) || !fileRefs.has(source)
        || !relativeSource || relativeSource === ".." || relativeSource.startsWith(`..${path.sep}`) || path.isAbsolute(relativeSource)) continue;
      const meta = await readCodexMeta(sourceRef);
      const data = await readCodexVisibleSession(sessionRef, aliases, 0);
      const sessionCwd = data.cwd ?? meta.cwd;
      if (meta.subagent || !sessionCwd || !await sameCwd(sessionCwd, cwd)) continue;
      const id = meta.id ?? data.id ?? codexIdFromPath(sourceRef) ?? codexIdFromPath(sessionRef);
      if (!id) continue;
      sessions.push({
        id,
        provider,
        cwd,
        title: null,
        firstMessage: trimText(data.firstMessage, MAX_FIRST_MESSAGE),
        updatedAt: await statUpdatedAt(sourceRef),
        messageCount: data.messageCount,
        sessionRef,
        rewindAlias: true,
      });
      emitted.add(target);
    }
  }
  return sessions;
}

async function geminiProfiles(geminiRoot) {
  const profiles = [geminiRoot];
  try {
    for (const entry of await fs.readdir(geminiRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) profiles.push(path.join(geminiRoot, entry.name));
    }
  } catch {}
  return profiles;
}

async function readAgyCache(profileRoot) {
  let parsed;
  try { parsed = json(await fs.readFile(path.join(profileRoot, "cache", "last_conversations.json"), "utf8")); } catch { return []; }
  if (!object(parsed)) return [];
  return Object.entries(parsed).flatMap(([cwd, value]) => {
    const id = typeof value === "string" ? value : value?.conversationId ?? value?.sessionId ?? value?.id;
    return typeof id === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(id) ? [{ cwd, id }] : [];
  });
}

async function readAgyHistory(profileRoot, cwd) {
  const file = path.join(profileRoot, "history.jsonl");
  const workspaceCache = new Map();
  const sessions = new Map();
  for await (const row of jsonl(file)) {
    const id = row.conversationId;
    const workspace = row.workspace;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(id) || typeof workspace !== "string") continue;
    let normalized = workspaceCache.get(workspace);
    if (normalized === undefined) {
      normalized = await normalizeCwd(workspace);
      workspaceCache.set(workspace, normalized);
    }
    if (!normalized || normalized !== cwd) continue;
    const updatedAt = timestamp(row.timestamp);
    const previous = sessions.get(id);
    if (!previous || updatedAt != null && (previous.updatedAt == null || updatedAt > previous.updatedAt)) {
      sessions.set(id, {
        id,
        title: typeof row.display === "string" && row.display.trim() ? row.display.trim() : previous?.title ?? null,
        updatedAt,
      });
    }
  }
  return sessions;
}

function readVarint(buffer, start) {
  let value = 0n;
  let shift = 0n;
  let offset = start;
  for (; offset < buffer.length && shift <= 63n; offset++, shift += 7n) {
    const byte = buffer[offset];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, offset: offset + 1 };
  }
  return null;
}

function protobufFields(input) {
  const buffer = Buffer.from(input ?? []);
  const fields = [];
  for (let offset = 0; offset < buffer.length;) {
    const key = readVarint(buffer, offset);
    if (!key || key.value === 0n) break;
    offset = key.offset;
    const number = Number(key.value >> 3n);
    const wire = Number(key.value & 7n);
    if (!number) break;
    if (wire === 0) {
      const value = readVarint(buffer, offset);
      if (!value) break;
      fields.push({ number, wire, value: value.value });
      offset = value.offset;
    } else if (wire === 1) {
      if (offset + 8 > buffer.length) break;
      fields.push({ number, wire, value: buffer.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wire === 2) {
      const length = readVarint(buffer, offset);
      if (!length || length.value > BigInt(buffer.length)) break;
      offset = length.offset;
      const end = offset + Number(length.value);
      if (end > buffer.length) break;
      fields.push({ number, wire, value: buffer.subarray(offset, end) });
      offset = end;
    } else if (wire === 5) {
      if (offset + 4 > buffer.length) break;
      fields.push({ number, wire, value: buffer.subarray(offset, offset + 4) });
      offset += 4;
    } else break;
  }
  return fields;
}

export function extractAgyWorkspacePaths(metadataBlob) {
  const paths = new Set();
  for (const outer of protobufFields(metadataBlob)) {
    if (outer.number !== 1 || outer.wire !== 2) continue;
    for (const inner of protobufFields(outer.value)) {
      if (![1, 2].includes(inner.number) || inner.wire !== 2) continue;
      const uri = Buffer.from(inner.value).toString("utf8");
      if (!uri.startsWith("file://")) continue;
      try { paths.add(fileURLToPath(uri)); } catch {}
    }
  }
  return [...paths];
}

function protobufStringsAt(message, fieldPath) {
  let values = [Buffer.from(message ?? [])];
  for (const number of fieldPath) {
    values = values.flatMap((value) => protobufFields(value)
      .filter((field) => field.number === number && field.wire === 2 && Buffer.isBuffer(field.value))
      .map((field) => field.value));
  }
  return values.flatMap((value) => {
    const text = value.toString("utf8");
    if (text.includes("\uFFFD") || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) return [];
    return text.trim() ? [text] : [];
  });
}

function parseAgyDatabaseStep(row) {
  const payload = row.step_payload;
  if (row.step_type === 14) {
    const text = protobufStringsAt(payload, [19, 2])[0]
      ?? protobufStringsAt(payload, [19, 3, 1])[0];
    return text ? { role: "user", text: stripAgyUserRequest(text) } : null;
  }
  if (row.step_type === 15) {
    const text = protobufStringsAt(payload, [20, 1])[0];
    return text ? { role: "assistant", text } : null;
  }
  return null;
}

let databaseSyncPromise;
async function databaseSyncClass() {
  if (!databaseSyncPromise) {
    databaseSyncPromise = import("node:sqlite").then((module) => module.DatabaseSync).catch(() => null);
  }
  return databaseSyncPromise;
}

async function agyDatabaseWorkspacePaths(DatabaseSync, file) {
  let database;
  try {
    const uri = pathToFileURL(file);
    uri.searchParams.set("immutable", "1");
    database = new DatabaseSync(uri, { readOnly: true });
    const rows = database.prepare("SELECT data FROM trajectory_metadata_blob").all();
    return rows.flatMap((row) => extractAgyWorkspacePaths(row.data));
  } catch {
    return [];
  } finally {
    database?.close();
  }
}

async function conversationDatabaseIds(profileRoot) {
  let entries;
  try { entries = await fs.readdir(path.join(profileRoot, "conversations"), { withFileTypes: true }); } catch { return []; }
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".db") && /^[A-Za-z0-9_-]{16,128}\.db$/.test(entry.name))
    .map((entry) => entry.name.slice(0, -3));
}

async function brainSessionIds(profileRoot) {
  let entries;
  try { entries = await fs.readdir(path.join(profileRoot, "brain"), { withFileTypes: true }); } catch { return new Set(); }
  return new Set(entries.filter((entry) => entry.isDirectory() && /^[A-Za-z0-9_-]{16,128}$/.test(entry.name)).map((entry) => entry.name));
}

function agyTranscriptPath(profileRoot, id) {
  const base = path.join(profileRoot, "brain", id, ".system_generated", "logs");
  return [path.join(base, "transcript_full.jsonl"), path.join(base, "transcript.jsonl")];
}

async function listAgy(cwd, geminiRoot, {
  runCommand = defaultRunCommand,
  provider = "agy",
  command = "agy",
  env = process.env,
  aliases = null,
} = {}) {
  const sessions = [];
  const candidates = new Map();
  const profiles = await geminiProfiles(geminiRoot);
  const DatabaseSync = await databaseSyncClass();
  const brainIds = new Map();
  for (const profileRoot of profiles) {
    brainIds.set(profileRoot, await brainSessionIds(profileRoot));
    for (const entry of await readAgyCache(profileRoot)) {
      if (await sameCwd(entry.cwd, cwd)) candidates.set(`${profileRoot}:${entry.id}`, { profileRoot, id: entry.id, title: null, firstMessage: null, updatedAt: null });
    }
    for (const [id, history] of await readAgyHistory(profileRoot, cwd)) {
      const key = `${profileRoot}:${id}`;
      const previous = candidates.get(key);
      candidates.set(key, {
        profileRoot,
        id,
        title: history.title ?? previous?.title ?? null,
        firstMessage: history.title ?? previous?.firstMessage ?? null,
        updatedAt: Math.max(history.updatedAt ?? 0, previous?.updatedAt ?? 0) || null,
      });
    }
    for (const id of await conversationDatabaseIds(profileRoot)) {
      const sessionRef = path.join(profileRoot, "conversations", `${id}.db`);
      if (DatabaseSync) {
        const paths = await agyDatabaseWorkspacePaths(DatabaseSync, sessionRef);
        let matches = false;
        for (const workspace of paths) {
          if (await sameCwd(workspace, cwd)) { matches = true; break; }
        }
        if (matches) {
          const key = `${profileRoot}:${id}`;
          if (!candidates.has(key)) candidates.set(key, { profileRoot, id, title: null, firstMessage: null, updatedAt: null });
        }
      }
    }
  }
  const rewindHistory = object(aliases?.rewindHistory?.[provider]);
  for (const [reference, metadata] of Object.entries(rewindHistory ?? {})) {
    if (!object(metadata) || resolveRewindSession(aliases, provider, reference) !== reference
      || typeof metadata.cwd !== "string" || !await sameCwd(metadata.cwd, cwd)) continue;
    const id = metadata.replacementId ?? nativeSessionId(provider, reference);
    if (!id) continue;
    const profileRoot = profiles.find((profile) => path.resolve(reference) === path.resolve(profile, "conversations", `${id}.db`));
    if (!profileRoot) continue;
    const key = `${profileRoot}:${id}`;
    const previous = candidates.get(key);
    candidates.set(key, {
      profileRoot,
      id,
      title: null,
      firstMessage: previous?.firstMessage ?? null,
      updatedAt: previous?.updatedAt ?? null,
    });
  }
  const cliRows = candidates.size
    ? parseAgyList((await runCommand(command, ["conversations", "list", "--sort", "age", "--limit", "0"], {
      cwd,
      timeout: 2500,
      ...(env === process.env ? {} : { env }),
    }))?.stdout)
    : new Map();
  for (const { profileRoot, id, title: knownTitle, firstMessage: knownFirstMessage, updatedAt: knownUpdatedAt } of candidates.values()) {
    const sessionRef = path.join(profileRoot, "conversations", `${id}.db`);
    const resolvedRef = resolveRewindSession(aliases, provider, sessionRef);
    if (resolvedRef !== sessionRef) continue;
    const metadata = object(aliases?.rewindHistory?.[provider]?.[resolvedRef]);
    const [fullTranscript, transcript] = agyTranscriptPath(profileRoot, id);
    const transcriptRef = await fs.stat(fullTranscript).then(() => fullTranscript, () => transcript);
    const [dbStat, transcriptStat] = await Promise.all([
      fs.stat(sessionRef).catch(() => null),
      brainIds.get(profileRoot)?.has(id) ? fs.stat(transcriptRef).catch(() => null) : null,
    ]);
    if ((!dbStat || !dbStat.isFile()) && metadata?.mode !== "context") continue;
    let data = null;
    if (metadata?.mode === "exact" && dbStat?.isFile()) {
      data = await readAgyDatabase(sessionRef, 0);
      if (!data.messageCount && transcriptStat?.isFile()) data = await readAgy(transcriptRef, 0);
    } else if (transcriptStat?.isFile()) {
      data = await readAgy(transcriptRef, 0);
    } else if (metadata) {
      data = await readAgyDatabase(sessionRef, 0);
    }
    if (metadata?.mode === "context") data = withRewindContext(metadata, data);
    const cli = cliRows.get(id);
    sessions.push({
      id,
      provider,
      cwd,
      title: metadata ? null : data?.title ?? cli?.title ?? knownTitle ?? null,
      firstMessage: trimText(data?.firstMessage || knownFirstMessage || cli?.title || "", MAX_FIRST_MESSAGE),
      updatedAt: Math.max(dbStat?.mtimeMs ?? 0, transcriptStat?.mtimeMs ?? 0, data?.updatedAt ?? 0, knownUpdatedAt ?? 0, cli?.updatedAt ?? 0),
      messageCount: data?.messageCount ?? null,
      sessionRef: resolvedRef,
      ...(metadata ? { rewindAlias: true } : {}),
    });
  }
  return sessions;
}

async function findPiSessions(sessionsRoot, includeRootFiles = false) {
  let directories;
  try { directories = await fs.readdir(sessionsRoot, { withFileTypes: true }); } catch { return []; }
  const files = [];
  for (const directory of directories) {
    if (includeRootFiles && directory.isFile() && directory.name.endsWith(".jsonl")) {
      files.push(path.join(sessionsRoot, directory.name));
      continue;
    }
    if (!directory.isDirectory() || !directory.name.startsWith("--") || !directory.name.endsWith("--")) continue;
    let entries;
    try { entries = await fs.readdir(path.join(sessionsRoot, directory.name), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path.join(sessionsRoot, directory.name, entry.name));
    }
  }
  return files;
}

async function listPi(cwd, sessionsRoot, provider = "pi", includeRootFiles = false) {
  const sessions = [];
  for (const sessionRef of await findPiSessions(sessionsRoot, includeRootFiles)) {
    const metadata = await readPiSessionMeta(sessionRef);
    if (!metadata.cwd || !await sameCwd(metadata.cwd, cwd)) continue;
    const data = await readPi(sessionRef, 0);
    if (!data.cwd || !await sameCwd(data.cwd, cwd)) continue;
    const id = data.id ?? metadata.id ?? path.basename(sessionRef, ".jsonl");
    sessions.push({
      id,
      provider,
      cwd,
      title: data.title ?? (trimText(data.firstMessage, MAX_FIRST_MESSAGE) || null),
      firstMessage: trimText(data.firstMessage, MAX_FIRST_MESSAGE),
      updatedAt: await statUpdatedAt(sessionRef),
      messageCount: data.messageCount,
      sessionRef,
    });
  }
  return sessions;
}

async function myflickerLockCwd(sessionRef) {
  const stem = path.basename(sessionRef, ".jsonl");
  for (const lockPath of [path.join(path.dirname(sessionRef), `${stem}.lock`), `${sessionRef}.lock`]) {
    try {
      const lock = object(json(await fs.readFile(lockPath, "utf8")));
      if (typeof lock?.cwd === "string" && lock.cwd.trim()) return lock.cwd;
    } catch {}
  }
  return null;
}

async function myflickerRewindTarget(aliases, sessionId, cwd) {
  const history = object(aliases?.rewindHistory?.myflicker);
  if (!history) return null;
  for (const [reference, metadata] of Object.entries(history)) {
    if (!object(metadata) || metadata.replacementId !== sessionId || metadata.sourceId === sessionId
      || myflickerReferenceId(reference) !== sessionId || typeof metadata.cwd !== "string"
      || !await sameCwd(metadata.cwd, cwd)) continue;
    return { reference, metadata };
  }
  return null;
}

async function isMyFlickerRewindSource(aliases, sessionId, cwd) {
  const history = object(aliases?.rewindHistory?.myflicker);
  if (!history) return false;
  for (const metadata of Object.values(history)) {
    if (object(metadata) && metadata.sourceId === sessionId && metadata.replacementId !== sessionId
      && typeof metadata.cwd === "string" && await sameCwd(metadata.cwd, cwd)) return true;
  }
  return false;
}

async function listMyFlicker(cwd, requestedCwd, provider, { projectsRoots, paths, aliases }) {
  const projectDirs = new Set();
  for (const projectsRoot of projectsRoots) {
    for (const value of [cwd, requestedCwd]) {
      if (typeof value === "string" && value) projectDirs.add(path.join(projectsRoot, paths.myflickerProjectSlug(value)));
    }
  }
  const sessions = new Map();
  for (const projectDir of projectDirs) {
    let entries;
    try { entries = await fs.readdir(projectDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const sessionRef = path.join(projectDir, entry.name);
      const [data, lockCwd] = await Promise.all([readMyFlicker(sessionRef, 0), myflickerLockCwd(sessionRef)]);
      const id = entry.name.slice(0, -".jsonl".length);
      const target = await myflickerRewindTarget(aliases, id, cwd);
      if (data.cwd && !await sameCwd(data.cwd, cwd)) continue;
      if (lockCwd && !await sameCwd(lockCwd, cwd)) continue;
      if (!data.cwd && !lockCwd && target && !await sameCwd(target.metadata.cwd, cwd)) continue;
      if (await isMyFlickerRewindSource(aliases, id, cwd)) continue;
      if (sessions.has(id)) continue;
      const visible = target ? withRewindContext(target.metadata, data) : data;
      const firstMessage = trimText(visible.firstMessage, MAX_FIRST_MESSAGE);
      sessions.set(id, {
        id,
        provider,
        cwd,
        title: target ? null : data.title ?? (firstMessage || null),
        firstMessage,
        updatedAt: Math.max(await statUpdatedAt(sessionRef), visible.updatedAt ?? 0),
        messageCount: visible.messageCount,
        sessionRef: target?.reference ?? sessionRef,
        ...(target ? { rewindAlias: true } : {}),
      });
    }
  }
  return [...sessions.values()];
}

function isEmptySession(session) {
  return !session.title && !session.firstMessage && session.messageCount === 0;
}

function groupsDir(appHome) {
  return path.join(appHome, "data", "herdr-chat", "groups");
}

// A native history id without asking the provider registry: Codex keeps its
// thread id inside the rollout filename, every other driver's leaf is the id.
function nativeSessionId(provider, reference) {
  const leaf = String(reference ?? "").split(/[\\/]/).pop() ?? "";
  if (!leaf) return null;
  if (provider === "codex") {
    return /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.jsonl)?$/i.exec(leaf)?.[1] ?? null;
  }
  return leaf.replace(/\.(?:db|jsonl)$/i, "") || null;
}

function groupBody(snapshot) {
  const parts = [];
  for (const turn of snapshot.turns) {
    const prompt = stripGroupContext(turn.text).trim();
    if (prompt) parts.push(prompt);
    const reply = typeof turn.result === "string" ? stripGroupContext(turn.result).trim() : "";
    if (reply) parts.push(reply);
  }
  return trimText(parts.join("\n\n"), MAX_GROUP_BODY);
}

function groupMatchesQuery(row, query) {
  if (!query) return true;
  const needle = query.toLocaleLowerCase();
  return [row.id, row.title, row.firstMessage, row.cwd, row.body, ...row.members.map((member) => member.label)]
    .some((value) => String(value ?? "").toLocaleLowerCase().includes(needle));
}

// Every Group Chat snapshot below `groups/`, plus the native session files of its
// unpromoted members: those transcripts are fragments of the group conversation,
// not standalone history, so they are hidden from every filter.
async function readGroupSnapshots(appHome) {
  const directory = groupsDir(appHome);
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { return { groups: [], suppressed: [] }; }
  const groups = [];
  const suppressed = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const groupId = entry.name.slice(0, -".json".length);
    let raw = null;
    try { raw = JSON.parse(await fs.readFile(path.join(directory, entry.name), "utf8")); } catch { continue; }
    // Corrupt or future-versioned files are not this build's history: skip, never fail the list.
    const snapshot = normalizeGroupSnapshot(raw, { id: groupId });
    if (!snapshot) continue;
    groups.push(snapshot);
    for (const member of snapshot.members) {
      if (member.promoted === true || !member.sessionFile) continue;
      suppressed.push({ provider: member.provider, sessionFile: member.sessionFile });
    }
  }
  return { groups, suppressed };
}

async function groupRows(snapshotList, cwd) {
  const rows = [];
  for (const snapshot of snapshotList) {
    if (!snapshot.cwd || !await sameCwd(snapshot.cwd, cwd)) continue;
    const firstTurn = snapshot.turns.find((turn) => stripGroupContext(turn.text).trim());
    const firstMessage = firstTurn ? trimText(stripGroupContext(firstTurn.text), MAX_FIRST_MESSAGE) : "";
    rows.push({
      kind: "group",
      id: snapshot.id,
      groupId: snapshot.id,
      chat: snapshot.id,
      provider: GROUP_PROVIDER,
      cwd: snapshot.cwd,
      title: snapshot.title ?? (firstMessage || null),
      firstMessage,
      body: groupBody(snapshot),
      members: snapshot.members.map((member) => ({
        label: member.label,
        provider: member.provider,
        status: member.status,
        promoted: member.promoted,
      })),
      updatedAt: snapshot.updatedAt,
      messageCount: snapshot.turns.length,
      turnCount: snapshot.turns.length,
    });
  }
  return rows;
}

// Both `realpath` and provider session-id matching, so a symlinked or copied
// member transcript cannot leak back into single-provider history.
async function suppressedSession(suppressed) {
  if (!suppressed.length) return () => false;
  const paths = new Set();
  const ids = new Set();
  for (const entry of suppressed) {
    const resolved = await normalizeCwd(entry.sessionFile);
    if (resolved) paths.add(resolved);
    const id = nativeSessionId(entry.provider, entry.sessionFile);
    if (id) ids.add(`${entry.provider}\u0000${id}`);
  }
  return async (session) => {
    const resolved = await normalizeCwd(session.sessionRef);
    if (resolved && paths.has(resolved)) return true;
    const id = nativeSessionId(session.provider, session.sessionRef);
    return Boolean(id && ids.has(`${session.provider}\u0000${id}`));
  };
}

function sessionMatchesQuery(session, query, aliasRefs = []) {
  if (!query) return true;
  const needle = query.toLocaleLowerCase();
  return [session.id, session.provider, session.cwd, session.title, session.firstMessage, session.sessionRef, session.body,
    ...aliasRefs,
    ...(session.members ?? []).map((member) => member.label)]
    .some((value) => String(value ?? "").toLocaleLowerCase().includes(needle));
}

export async function listSessions({ cwd, provider = "all", limit = 50, query = "", home = os.homedir(), env = process.env, runCommand = defaultRunCommand, appHome = defaultAppHome(), registryContext = null } = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) throw new Error("list requires --cwd DIR");
  const normalizedCwd = await normalizeCwd(cwd);
  const kind = normalizeProvider(provider);
  const max = Number(limit);
  if (!Number.isSafeInteger(max) || max < 1) throw new Error("--limit must be a positive integer");
  const aliases = await readRewindAliases(appHome);
  const context = registryContext ?? await providerContext(appHome);
  const historyRecords = historyProviders(context.providers);
  const records = historyRecords.filter((record) => record.installed !== false);
  const selected = kind === GROUP_PROVIDER ? [] : kind === "all" ? records : records.filter((record) => record.id === kind);
  if (!selected.length && kind !== GROUP_PROVIDER) {
    if (kind !== "all" && historyRecords.some((record) => record.id === kind)) return [];
    throw new Error(`unsupported provider: ${provider}`);
  }
  const [groupData, results] = await Promise.all([
    readGroupSnapshots(appHome),
    Promise.all(selected.map(async (record) => {
      const roots = historyRoots(record, { home, env, paths: context.paths });
      const root = roots[0];
      const driver = record.history.driver;
      if (driver === "claude-jsonl") return listClaude(normalizedCwd, root, record.id, aliases);
      if (driver === "codex-jsonl") return listCodex(normalizedCwd, root, record.id, aliases);
      if (driver === "agy-jsonl") {
        const command = typeof record.commandEnv === "string" && env[record.commandEnv] ? env[record.commandEnv] : record.command;
        return listAgy(normalizedCwd, root, { runCommand, provider: record.id, command, env, aliases });
      }
      if (driver === "pi-jsonl") {
        const includeRootFiles = Boolean(record.history.envRoot && typeof env[record.history.envRoot] === "string" && env[record.history.envRoot]);
        return listPi(normalizedCwd, root, record.id, includeRootFiles);
      }
      if (driver === "myflicker-jsonl") {
        return listMyFlicker(normalizedCwd, cwd, record.id, {
          projectsRoots: roots,
          paths: context.paths,
          aliases,
        });
      }
      return [];
    })),
  ]);
  const hidden = await suppressedSession(groupData.suppressed);
  const targets = new Map(records.map((record) => [record.id, rewindTargets(aliases, record.id)]));
  const needle = String(query ?? "").trim();
  const sessions = [];
  for (const session of results.flat()) {
    const canonical = session.provider === "myflicker"
      ? session.sessionRef
      : resolveRewindSession(aliases, session.provider, session.sessionRef);
    if (canonical !== session.sessionRef || await hidden(session)) continue;
    const rewindAlias = session.rewindAlias === true || targets.get(session.provider)?.has(session.sessionRef) === true;
    if (isEmptySession(session) && !rewindAlias) continue;
    if (sessionMatchesQuery(session, needle, rewindSources(aliases, session.provider, session.sessionRef))) sessions.push(session);
  }
  if (kind === "all" || kind === GROUP_PROVIDER) {
    for (const row of await groupRows(groupData.groups, normalizedCwd)) {
      if (groupMatchesQuery(row, needle)) sessions.push(row);
    }
  }
  return sessions
    .map(({ rewindAlias, ...session }) => session)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.provider.localeCompare(b.provider)
      || String(a.id ?? a.sessionRef ?? "").localeCompare(String(b.id ?? b.sessionRef ?? "")))
    .slice(0, max);
}

export function historyProviderChoices(providers) {
  return historyProviders(providers)
    .filter((provider) => provider.installed !== false)
    .map((provider) => ({
      id: provider.id,
      label: provider.label || provider.id,
      icon: typeof provider.icon === "string" && provider.icon.trim() ? provider.icon : null,
      tint: provider.tint !== false,
    }));
}

async function agyPreviewPath(ref, home, env, configuredRoot = null, preferDatabase = false) {
  const id = path.basename(String(ref)).replace(/\.db$/i, "");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) return null;
  const geminiRoot = configuredRoot ?? path.resolve(env.GEMINI_HOME || path.join(home, ".gemini"));
  const profiles = await geminiProfiles(geminiRoot);
  if (preferDatabase) {
    for (const profileRoot of profiles) {
      const database = path.join(profileRoot, "conversations", `${id}.db`);
      try {
        if (!(await fs.stat(database)).isFile()) continue;
        const [fullTranscript, transcript] = agyTranscriptPath(profileRoot, id);
        let transcriptRef = null;
        for (const file of [fullTranscript, transcript]) {
          try {
            if ((await fs.stat(file)).isFile()) { transcriptRef = file; break; }
          } catch {}
        }
        return { database, ...(transcriptRef ? { transcript: transcriptRef } : {}), profileRoot, id };
      } catch {}
    }
  }
  for (const profileRoot of profiles) {
    const [fullTranscript, transcript] = agyTranscriptPath(profileRoot, id);
    for (const file of [fullTranscript, transcript]) {
      try {
        if ((await fs.stat(file)).isFile()) return { transcript: file, profileRoot, id };
      } catch {}
    }
  }
  for (const profileRoot of profiles) {
    const database = path.join(profileRoot, "conversations", `${id}.db`);
    try {
      if ((await fs.stat(database)).isFile()) return { database, profileRoot, id };
    } catch {}
  }
  return null;
}

async function readAgyHistoryDisplay(profileRoot, id) {
  for await (const row of jsonl(path.join(profileRoot, "history.jsonl"))) {
    if (row.conversationId !== id || typeof row.display !== "string" || !row.display.trim()) continue;
    return row.display.trim();
  }
  return null;
}

async function readAgyDatabase(file, retain, historyDisplay = null) {
  const collector = makeTurnCollector(retain);
  const DatabaseSync = await databaseSyncClass();
  let database;
  try {
    if (DatabaseSync) {
      const uri = pathToFileURL(file);
      uri.searchParams.set("immutable", "1");
      database = new DatabaseSync(uri, { readOnly: true });
      const rows = database.prepare("SELECT step_type, step_payload FROM steps ORDER BY idx").all();
      for (const row of rows) {
        const turn = parseAgyDatabaseStep(row);
        if (turn) collector.add(turn.role, turn.text);
      }
    }
  } catch {
    // Older or incomplete databases may not have readable step records.
  } finally {
    database?.close();
  }

  if (retain > 0 && historyDisplay && !collector.firstMessage && collector.turns.length < retain) {
    collector.turns.unshift({ role: "user", text: historyDisplay, key: null });
  }
  return collector;
}

async function pathInsideRoots(roots, file) {
  const resolved = path.resolve(file);
  const real = await fs.realpath(resolved).catch(() => resolved);
  for (const root of roots) {
    const rootPath = path.resolve(root);
    const rootReal = await fs.realpath(rootPath).catch(() => rootPath);
    for (const [base, target] of [[rootPath, resolved], [rootReal, real]]) {
      if (target === base) continue;
      const rel = path.relative(base, target);
      if (rel && !rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel)) return true;
    }
  }
  return false;
}

async function removeSessionAliases(appHome, provider, references) {
  const file = path.join(appHome, "data", "herdr-chat", REWIND_SESSION_ALIASES_FILE);
  let raw;
  try { raw = json(await fs.readFile(file, "utf8")); } catch { return false; }
  if (!object(raw) || raw.version !== 1) return false;
  const candidates = new Set();
  for (const reference of references) {
    if (typeof reference !== "string" || !reference) continue;
    candidates.add(reference);
    if (path.isAbsolute(reference)) candidates.add(path.resolve(reference));
  }
  const aliases = object(raw.aliases) ? { ...raw.aliases } : raw.aliases;
  let changed = false;
  if (object(aliases?.[provider])) {
    const original = aliases[provider];
    const map = {};
    for (const [source, target] of Object.entries(original)) {
      let resolved = null;
      try { resolved = resolveRewindSession(raw, provider, source); } catch {}
      const drop = candidates.has(source) || (path.isAbsolute(source) && candidates.has(path.resolve(source)))
        || (typeof target === "string" && candidates.has(target))
        || (resolved && (candidates.has(resolved) || (path.isAbsolute(resolved) && candidates.has(path.resolve(resolved)))));
      if (drop) { changed = true; continue; }
      map[source] = target;
    }
    if (changed) {
      if (Object.keys(map).length) aliases[provider] = map;
      else delete aliases[provider];
    }
  }
  const rewindHistory = object(raw.rewindHistory) ? { ...raw.rewindHistory } : raw.rewindHistory;
  if (object(rewindHistory?.[provider])) {
    const map = {};
    let removed = false;
    for (const [reference, metadata] of Object.entries(rewindHistory[provider])) {
      const drop = candidates.has(reference) || (path.isAbsolute(reference) && candidates.has(path.resolve(reference)));
      if (drop) { removed = true; changed = true; continue; }
      map[reference] = metadata;
    }
    if (removed) {
      if (Object.keys(map).length) rewindHistory[provider] = map;
      else delete rewindHistory[provider];
    }
  }
  if (!changed) return false;
  const next = {
    ...raw,
    ...(aliases !== undefined ? { aliases } : {}),
    ...(rewindHistory !== undefined ? { rewindHistory } : {}),
  };
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(next), "utf8");
  await fs.rename(temporary, file);
  return true;
}

function validateNativeSessionRef(driver, refPath) {
  const base = path.basename(refPath);
  if (driver === "claude-jsonl") {
    if (!base.endsWith(".jsonl") || base.startsWith("agent-")) throw new Error(`not a Claude session transcript: ${refPath}`);
  } else if (driver === "codex-jsonl") {
    if (!base.startsWith("rollout-") || !base.endsWith(".jsonl")) throw new Error(`not a Codex rollout transcript: ${refPath}`);
  } else if (driver === "agy-jsonl") {
    if (!base.endsWith(".db")) throw new Error(`not an Antigravity conversation database: ${refPath}`);
  } else if (driver === "pi-jsonl" || driver === "myflicker-jsonl") {
    if (!base.endsWith(".jsonl")) throw new Error(`not a session transcript: ${refPath}`);
  }
}

async function removeNativeSession({ kind, record, ref, home, env, appHome, context }) {
  const driver = record.history.driver;
  const roots = historyRoots(record, { home, env, paths: context.paths });
  const refPath = path.resolve(ref);
  if (!await pathInsideRoots(roots, refPath)) throw new Error(`ref is outside the provider's history root: ${ref}`);
  validateNativeSessionRef(driver, refPath);
  if (driver === "agy-jsonl") {
    const id = path.basename(refPath).replace(/\.db$/i, "");
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) throw new Error(`invalid Antigravity session id: ${ref}`);
    const profileRoot = path.dirname(path.dirname(refPath));
    const hasDatabase = await fs.stat(refPath).then((stat) => stat.isFile(), () => false);
    const hasBrain = await fs.stat(path.join(profileRoot, "brain", id)).then(() => true, () => false);
    if (!hasDatabase && !hasBrain) throw new Error(`session not found: ${ref}`);
    await fs.rm(refPath, { force: true });
    await fs.rm(`${refPath}-wal`, { force: true });
    await fs.rm(`${refPath}-shm`, { force: true });
    await fs.rm(path.join(profileRoot, "brain", id), { recursive: true, force: true });
    await removeSessionAliases(appHome, kind, [refPath]);
    return { provider: kind, ref: refPath };
  }
  const stat = await fs.stat(refPath).catch(() => null);
  if (!stat?.isFile()) throw new Error(`session file not found: ${ref}`);
  await fs.unlink(refPath);
  if (driver === "claude-jsonl") {
    const profileRoot = path.dirname(path.resolve(roots[0]));
    const sessionId = path.basename(refPath).replace(/\.jsonl$/i, "");
    if (/^[A-Za-z0-9_-]+$/.test(sessionId)) {
      await fs.rm(path.join(profileRoot, "tasks", sessionId), { recursive: true, force: true });
    }
  } else if (driver === "myflicker-jsonl") {
    const stem = path.basename(refPath).replace(/\.jsonl$/i, "");
    await fs.rm(path.join(path.dirname(refPath), `${stem}.lock`), { force: true });
    await fs.rm(`${refPath}.lock`, { force: true });
  }
  await removeSessionAliases(appHome, kind, [refPath]);
  return { provider: kind, ref: refPath };
}

async function removeGroupSession({ ref, cwd, appHome, home, env, context }) {
  if (typeof ref !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(ref)) throw new Error(`invalid group chat id: ${ref}`);
  const directory = groupsDir(appHome);
  const file = path.join(directory, groupFileName(ref));
  const relative = path.relative(path.resolve(directory), path.resolve(file));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`invalid group chat id: ${ref}`);
  let raw;
  try { raw = JSON.parse(await fs.readFile(file, "utf8")); } catch { throw new Error(`group chat snapshot not found: ${ref}`); }
  const snapshot = normalizeGroupSnapshot(raw, { id: ref });
  if (!snapshot) throw new Error(`group chat snapshot is not readable: ${ref}`);
  if (cwd && snapshot.cwd && !await sameCwd(snapshot.cwd, cwd)) throw new Error("group chat does not belong to this project");
  await fs.unlink(file);
  const records = historyProviders(context.providers);
  const removed = new Set();
  for (const member of snapshot.members) {
    if (member.promoted === true || !member.sessionFile || removed.has(member.sessionFile)) continue;
    removed.add(member.sessionFile);
    const record = records.find((item) => item.id === member.provider);
    if (!record) continue;
    try {
      await removeNativeSession({
        kind: member.provider,
        record,
        ref: member.sessionFile,
        home,
        env,
        appHome,
        context,
      });
    } catch {}
  }
  return { provider: GROUP_PROVIDER, ref };
}

export async function deleteSession({
  provider,
  ref,
  cwd = null,
  home = os.homedir(),
  env = process.env,
  appHome = defaultAppHome(),
  registryContext = null,
} = {}) {
  const kind = normalizeProvider(provider);
  if (typeof ref !== "string" || !ref) throw new Error("delete requires --ref REF");
  const context = registryContext ?? await providerContext(appHome);
  if (kind === GROUP_PROVIDER) {
    return { deleted: true, ...await removeGroupSession({ ref, cwd, appHome, home, env, context }) };
  }
  if (kind === "all") throw new Error("delete requires a specific provider");
  const record = historyProviders(context.providers).find((item) => item.id === kind);
  if (!record) throw new Error(`delete requires a provider with a supported history driver: ${kind}`);
  const roots = historyRoots(record, { home, env, paths: context.paths });
  let refPath = path.resolve(ref);
  if (!await pathInsideRoots(roots, refPath)) {
    const aliases = await readRewindAliases(appHome);
    const resolved = resolveRewindSession(aliases, kind, ref);
    const target = resolved ? path.resolve(resolved) : null;
    if (target && await pathInsideRoots(roots, target)) refPath = target;
  }
  const removed = await removeNativeSession({ kind, record, ref: refPath, home, env, appHome, context });
  return { deleted: true, ...removed };
}

async function previewGroup({ ref, count, appHome }) {
  const file = path.join(groupsDir(appHome), groupFileName(ref));
  let raw = null;
  try { raw = JSON.parse(await fs.readFile(file, "utf8")); } catch { raw = null; }
  const snapshot = normalizeGroupSnapshot(raw, { id: ref });
  if (!snapshot) throw new Error(`group chat preview requires a readable snapshot: ${ref}`);
  const recent = count > 0 ? snapshot.turns.slice(-count) : [];
  const turns = [];
  for (const turn of recent) {
    // Snapshots store stripped text already; strip again so a hand-edited or
    // older file can never surface raw protocol markers in a preview.
    const prompt = stripGroupContext(turn.text).trim();
    if (prompt) turns.push({ role: "user", text: trimText(prompt, MAX_PREVIEW_TEXT) });
    const reply = typeof turn.result === "string" ? stripGroupContext(turn.result).trim() : "";
    if (reply) turns.push({ role: "assistant", text: trimText(reply, MAX_PREVIEW_TEXT) });
  }
  return { provider: GROUP_PROVIDER, ref, turns };
}

export async function previewSession({ provider, ref, turns = 8, home = os.homedir(), env = process.env, appHome = defaultAppHome(), registryContext = null } = {}) {
  const kind = normalizeProvider(provider);
  if (typeof ref !== "string" || !ref) throw new Error("preview requires --ref REF");
  const count = Number(turns);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("--turns must be a non-negative integer");
  if (kind === GROUP_PROVIDER) return previewGroup({ ref, count, appHome });
  const context = registryContext ?? await providerContext(appHome);
  const record = historyProviders(context.providers).find((item) => item.id === kind);
  if (!record) throw new Error(`preview requires a provider with a supported history driver: ${kind}`);
  const aliases = await readRewindAliases(appHome);
  let resolvedRef = resolveRewindSession(aliases, kind, ref);
  if (record.history.driver === "myflicker-jsonl" && ref.endsWith(".jsonl")
    && !ref.includes("/.local/state/herdr-chat/acp/myflicker/")
    && !await myflickerPhysicalReferenceMatchesSource(aliases, ref, context.paths)) {
    resolvedRef = ref;
  }
  let rewindMetadata = rewindMetadataForReference(aliases, kind, resolvedRef, context.paths);
  const driver = record.history.driver;
  let transcript = resolvedRef;
  let agySource = null;
  if (driver === "agy-jsonl") {
    agySource = await agyPreviewPath(
      resolvedRef,
      home,
      env,
      historyRoot(record, { home, env }),
      rewindMetadata?.mode === "exact",
    );
    transcript = agySource?.database && rewindMetadata?.mode === "exact"
      ? null
      : agySource?.transcript ?? null;
  } else if (driver === "myflicker-jsonl") {
    const history = record.history;
    const override = history.envRoot && typeof env[history.envRoot] === "string" && env[history.envRoot]
      ? env[history.envRoot]
      : null;
    transcript = await existingMyFlickerTranscript(resolvedRef, rewindMetadata, {
      paths: context.paths,
      home,
      override,
      rootDir: history.rootDir,
      alternateRootDirs: history.alternateRootDirs ?? [],
    });
  }
  let visible = [];
  if (transcript) {
    let data = null;
    if (driver === "claude-jsonl") data = await readClaudeVisibleSession(transcript, aliases, count);
    else if (driver === "codex-jsonl") data = await readCodexVisibleSession(transcript, aliases, count);
    else if (driver === "agy-jsonl") data = await readAgy(transcript, count);
    else if (driver === "pi-jsonl") data = await readPi(transcript, count);
    else if (driver === "myflicker-jsonl") data = await readMyFlicker(transcript, count);
    if (driver === "myflicker-jsonl" && rewindMetadata?.cwd && data?.cwd && !await sameCwd(rewindMetadata.cwd, data.cwd)) {
      rewindMetadata = null;
    }
    if (rewindMetadata?.mode === "context" && data) data = withRewindContext(rewindMetadata, data, count);
    visible = data.turns.map((turn) => ({ role: turn.role, text: trimText(turn.text, MAX_PREVIEW_TEXT) }));
  } else if (driver === "agy-jsonl" && agySource?.database) {
    const historyDisplay = await readAgyHistoryDisplay(agySource.profileRoot, agySource.id);
    let data = await readAgyDatabase(agySource.database, count, historyDisplay);
    if (!data.messageCount && agySource.transcript) data = await readAgy(agySource.transcript, count);
    if (rewindMetadata?.mode === "context") data = withRewindContext(rewindMetadata, data, count);
    visible = data.turns.map((turn) => ({ role: turn.role, text: trimText(turn.text, MAX_PREVIEW_TEXT) }));
  } else if (rewindMetadata?.mode === "context") {
    const data = withRewindContext(rewindMetadata, { turns: [] }, count);
    visible = data.turns.map((turn) => ({ role: turn.role, text: trimText(turn.text, MAX_PREVIEW_TEXT) }));
  }
  return { provider: kind, ref, turns: visible };
}

export function buildHistoryCommand(subcommand, args = [], { node = process.execPath, script = fileURLToPath(import.meta.url) } = {}) {
  return { command: node, args: [script, subcommand, ...args.map(String)] };
}

function parseFlags(args) {
  const flags = new Map();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!flag.startsWith("--")) throw new Error(`unexpected argument: ${flag}`);
    if (flag === "--include-providers") {
      flags.set("include-providers", true);
      continue;
    }
    const value = args[index + 1];
    if (value == null || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    flags.set(flag.slice(2), value);
    index++;
  }
  return flags;
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command !== "list" && command !== "preview" && command !== "delete") {
    throw new Error("usage: history-cli.mjs list --cwd DIR [--provider all|claude|codex|agy|pi|myflicker] [--limit 50] [--query WORD] [--include-providers] | preview --provider P --ref REF [--turns 8] | delete --provider P --ref REF [--cwd DIR] [--home DIR]");
  }
  const flags = parseFlags(rest);
  let result;
  const appHome = flags.get("app-home") ?? defaultAppHome();
  if (command === "list") {
    const registryContext = await providerContext(appHome);
    const sessions = await listSessions({
      cwd: flags.get("cwd"),
      provider: flags.get("provider") ?? "all",
      limit: flags.get("limit") ?? 50,
      query: flags.get("query") ?? "",
      appHome,
      registryContext,
    });
    result = flags.has("include-providers")
      ? { sessions, providers: historyProviderChoices(registryContext.providers) }
      : sessions;
  } else if (command === "delete") {
    const registryContext = await providerContext(appHome);
    result = await deleteSession({
      provider: flags.get("provider"),
      ref: flags.get("ref"),
      cwd: flags.get("cwd") ?? null,
      home: flags.get("home") ?? os.homedir(),
      appHome,
      registryContext,
    });
  } else {
    result = await previewSession({
      provider: flags.get("provider"),
      ref: flags.get("ref"),
      turns: flags.get("turns") ?? 8,
      appHome,
    });
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`history-cli: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}

