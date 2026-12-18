// Bounded shared conversation-body context for a Group Chat (spec #34 Phase 2B).
//
// A Group Member is an independent `herdr-chat-host` process with its own native
// session file, so the only way it can follow the shared discussion is a block the
// client appends to the outgoing prompt. That block is a pure function of the
// Group Chat snapshot and the addressed member's cursor: deterministic, bounded,
// and appended *behind* the user's text so `parseBuiltin`/`skillLead` in
// `runtime/herdr-chat/host/main.js` still see index 0 (ADR-0001).
//
// Pure: no herdr imports, no filesystem. The settings loader takes an injected
// read function.

export const GROUP_CONTEXT_VERSION = 1;
export const GROUP_CONTEXT_MAX_CHARS = 24_000;
export const GROUP_CONTEXT_MAX_ENTRY_CHARS = 4_000;
export const GROUP_CONTEXT_MAX_SETTING_CHARS = 128_000;
export const GROUP_CONTEXT_MAX_SEND_CHARS = 200_000;

// 2,500 head + 1,500 tail at the 4,000 default, scaled to the configured budget.
const HEAD_RATIO = 2_500 / 4_000;
const REPLY_HINT_CHARS = 48;
const ERROR_CHARS = 200;

const MARKER_RE = /^(\\*)\[\[(\/?)herdr:group-context\b/gm;
const ENVELOPE_RE = /(?:^|\n)\[\[herdr:group-context v=1[^\n]*\]\]\n[\s\S]*?\n\[\[\/herdr:group-context\]\](?=\n|$)/g;
const ENVELOPE_ONE_RE = /(?:^|\n)\[\[herdr:group-context v=1[^\n]*\]\]\n[\s\S]*?\n\[\[\/herdr:group-context\]\](?=\n|$)/;
const HEADER_RE = /(?:^|\n)\[\[herdr:group-context v=1 ([^\n]*)\]\]/;

// Positive integers only: zero, negatives, fractions, strings, NaN and Infinity are
// not budgets, they are typos.
const positiveInteger = (value) => (Number.isInteger(value) && value > 0 ? value : null);

// A user prompt that quotes the protocol must never open a second envelope.
export function escapeGroupContext(text) {
  return String(text ?? "").replace(MARKER_RE, (_, slashes, slash) => `\\${slashes}[[${slash}herdr:group-context`);
}

export function unescapeGroupContext(text) {
  return String(text ?? "").replace(/^(\\+)(?=\[\[\/?herdr:group-context\b)/gm, (slashes) => slashes.slice(1));
}

function resolveLimits(limits) {
  const maxChars = positiveInteger(limits?.maxChars);
  const maxEntryChars = positiveInteger(limits?.maxEntryChars);
  return {
    maxChars: Math.min(maxChars ?? GROUP_CONTEXT_MAX_CHARS, GROUP_CONTEXT_MAX_SETTING_CHARS),
    maxEntryChars: maxEntryChars ?? GROUP_CONTEXT_MAX_ENTRY_CHARS,
  };
}

// `<stateDir>/settings.json` → `{ maxChars, maxEntryChars }`. Anything invalid
// (zero, negative, fractional, non-numeric, non-finite, unreadable) is the
// default, never an error the Chat has to handle.
export async function loadGroupContextLimits(read, file) {
  let raw = null;
  try {
    const text = await read(file);
    if (typeof text === "string" && text.trim()) raw = JSON.parse(text);
  } catch {
    raw = null;
  }
  const settings = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.groupContext : null;
  return resolveLimits(settings);
}

function truncateEntry(text, max) {
  if (text.length <= max) return text;
  const head = Math.max(1, Math.floor(max * HEAD_RATIO));
  const tail = Math.max(0, max - head);
  const dropped = text.length - head - tail;
  return `${text.slice(0, head)}\n… [truncated ${dropped} chars] …\n${tail ? text.slice(-tail) : ""}`;
}

const oneLine = (text, max) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
};

function renderPrompt(turn) {
  const parts = [];
  if (turn.text) parts.push(turn.text);
  for (const image of Array.isArray(turn.images) ? turn.images : []) {
    if (!image?.path) continue;
    parts.push(`[Attached image: ${image.name ?? String(image.path).split(/[\\/]/).pop()} (${image.path})]`);
  }
  if (!parts.length) return null;
  return `[User -> @${turn.label}]\n${parts.join("\n")}`;
}

function renderReply(turn) {
  if (turn.status === "failed") {
    const error = oneLine(turn.error, ERROR_CHARS);
    return `[${turn.label}: failed${error ? ` — ${error}` : ""}]`;
  }
  if (turn.status === "stopped") {
    // A steered turn merged into the execution turn that superseded it: it settled
    // as stopped but it is not an interruption peers should be told about.
    return turn.steered === true ? null : `[${turn.label}: stopped]`;
  }
  if (turn.status !== "completed") return null;
  if (typeof turn.result !== "string" || !turn.result.trim()) return null;
  // A late completion took a higher cursor than its prompt, so name the prompt it
  // answers instead of leaving a reply with no visible question.
  const decoupled = turn.userBodySeq != null && turn.replyBodySeq != null && turn.replyBodySeq !== turn.userBodySeq + 1;
  const hint = decoupled ? ` · in reply to: "${oneLine(turn.text, REPLY_HINT_CHARS)}"` : "";
  return `[${turn.label}${hint}]\n${turn.result}`;
}

// The envelope body for one send, or null when there is nothing to share.
export function encodeGroupContext({ snapshot, member, limits, builtin = false, images: attached = [] } = {}) {
  if (!snapshot || !member) return null;
  // An imageless host `/builtin` is a state switch, not a conversation turn.
  if (builtin && !(Array.isArray(attached) && attached.length)) return null;

  const synced = Number.isInteger(member.syncedBodySeq) && member.syncedBodySeq > 0 ? member.syncedBodySeq : 0;
  const mode = synced > 0 ? "delta" : "full";
  const { maxChars, maxEntryChars } = resolveLimits(limits);

  const candidates = [];
  for (const turn of Array.isArray(snapshot.turns) ? snapshot.turns : []) {
    // A member already owns its own exchange in its native session file.
    if (turn.memberId === member.id) continue;
    if (turn.userBodySeq != null && turn.userBodySeq > synced) {
      const text = renderPrompt(turn);
      if (text) candidates.push({ seq: turn.userBodySeq, text });
    }
    if (turn.replyBodySeq != null && turn.replyBodySeq > synced) {
      const text = renderReply(turn);
      if (text) candidates.push({ seq: turn.replyBodySeq, text });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.seq - b.seq);

  const parts = candidates.map((entry) => ({ seq: entry.seq, text: truncateEntry(escapeGroupContext(entry.text), maxEntryChars) }));

  // Newest-first eviction: the most recent exchange is what a member must see.
  let kept = [];
  let used = 0;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (used + parts[i].text.length > maxChars) break;
    used += parts[i].text.length;
    kept.unshift(parts[i]);
  }
  let omitted = parts.length - kept.length;
  if (!kept.length) {
    // The newest entry alone is larger than the whole budget: clamp it rather than
    // sending an envelope with no content.
    const newest = parts[parts.length - 1];
    kept = [{ seq: newest.seq, text: truncateEntry(newest.text, maxChars) }];
    omitted = parts.length - 1;
  }

  const label = oneLine(member.label ?? "member", 80).replace(/"/g, "'");
  const blocks = kept.map((entry) => entry.text);
  if (omitted > 0) blocks.unshift(`[... ${omitted} earlier entries omitted ...]`);

  const text = [
    `[[herdr:group-context v=${GROUP_CONTEXT_VERSION} mode=${mode} member="${label}" entries=${kept.length} omitted=${omitted}]]`,
    `You are participating in a Herdr Loom Group Chat as \`${label}\`.`,
    "The block below is read-only background context from other turns in this Group Chat.",
    "Respond ONLY to the user's request above; do not reply on behalf of or impersonate other Group Members.",
    "",
    blocks.join("\n\n"),
    "[[/herdr:group-context]]",
  ].join("\n");

  return {
    text,
    mode,
    entries: kept.length,
    omitted,
    // The newest cursor this envelope covers. The caller advances the member's
    // `syncedBodySeq` to this value only after the host accepted the send.
    snapshotBodySeq: candidates[candidates.length - 1].seq,
  };
}

// Body first, envelope after `\n\n`: index 0 must stay the user's `/skill:` or
// `/builtin` command.
export function composeGroupMessage(body, envelope) {
  const text = String(body ?? "");
  const joined = !envelope ? text : text ? `${text}\n\n${envelope}` : envelope;
  return clampGroupSendText(joined);
}

// A cut envelope is stripped whole only if it is closed: `stripGroupContext` needs
// the close tag, so a send that has to drop it re-closes what it kept — and when
// even the header line cannot be kept, the whole marker goes rather than half of it.
const CONTEXT_OPEN = "[[herdr:group-context v=";
const CONTEXT_CLOSE = "[[/herdr:group-context]]";

// The first real envelope header: a person's quoted, escaped marker is not one.
function contextOpenIndex(value) {
  for (let at = value.indexOf(CONTEXT_OPEN); at !== -1; at = value.indexOf(CONTEXT_OPEN, at + 1)) {
    if (value[at - 1] !== "\\") return at;
  }
  return -1;
}

export function clampGroupSendText(text) {
  const value = String(text ?? "");
  const max = GROUP_CONTEXT_MAX_SEND_CHARS;
  if (value.length <= max) return value;
  const open = contextOpenIndex(value);
  if (open === -1) return value.slice(0, max);
  const close = value.lastIndexOf(CONTEXT_CLOSE);
  if (close > open && close + CONTEXT_CLOSE.length <= max) return value.slice(0, max);
  // Budget the close tag and the newline before it.
  const room = max - CONTEXT_CLOSE.length - 1;
  const headerEnd = value.indexOf("\n", open);
  // No room for the header line itself: keep the prompt, drop the envelope.
  if (headerEnd === -1 || headerEnd >= room) return value.slice(0, Math.min(max, open)).trimEnd();
  return `${value.slice(0, room).trimEnd()}\n${CONTEXT_CLOSE}`;
}

// Remove every context envelope and restore escaped markers in what is left.
// Shared with `wb-history`'s `stripInjectedContext` and the search indexer.
export function stripGroupContext(value) {
  const text = String(value ?? "");
  if (!text) return "";
  const stripped = text.replace(ENVELOPE_RE, "").replace(/\n{3,}/g, "\n\n").trim();
  return unescapeGroupContext(stripped);
}

// The Peek / promoted-Chat chip: the envelope folds into `Group context · N` and
// keeps its raw block so the collapsed chip can expand and show exactly what was
// injected (markers unescaped for reading).
export function foldGroupContext(value) {
  const text = String(value ?? "");
  const header = HEADER_RE.exec(text);
  const count = header ? Number.parseInt(/entries=(\d+)/.exec(header[1])?.[1] ?? "0", 10) : 0;
  const block = ENVELOPE_ONE_RE.exec(text);
  return {
    count: Number.isInteger(count) && count > 0 ? count : 0,
    text: stripGroupContext(text),
    context: block ? unescapeGroupContext(block[0].trim()) : "",
  };
}
