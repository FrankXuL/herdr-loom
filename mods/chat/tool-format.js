// Pure tool-call formatting for the timeline's reading hierarchy (Monocode's
// tools.rs / phases.rs spirit): shell chains collapse to a few short chips,
// searches break into compact pattern capsules, file tools become a verb plus
// the path they touched, and an agent card's subrow gets one semantic line.
//
// No GPUI imports: cards.js draws what these return, and the unit tests call
// them directly.

const COMMAND_NOISE = new Set(["cd", "pwd", "echo", "printf", "true", "false", "sleep", "clear", ":"]);
const MAX_NOISE_TOKEN_LENGTH = Math.max(...[...COMMAND_NOISE].map((token) => token.length));

// `&&`, `||`, `|`, `;` and newlines separate one shell chain's steps. This is a
// display split, not a shell parser: quoting is left alone on purpose.
const STEP_SEPARATOR = /&&|\|\||;|\n|\|/;
const STEP_SEPARATOR_SCAN = /&&|\|\||;|\n|\|/g;
const PATTERN_SEPARATOR = /\s*\|\s*|\n+/;
// Tool titles only display a few short chips, so keep command parsing bounded.
const MAX_COMMAND_TITLE_CHARS = 16 * 1024;
const MAX_COMMAND_TITLE_STEPS = 256;
const MAX_COMMAND_STEP_CHARS = 4 * 1024;
const WHITESPACE_CHAR = /\s/;

const FILE_VERBS = { read: "Read", edit: "Edit", write: "Write" };

function firstToken(step) {
  const value = String(step ?? "");
  let start = 0;
  while (start < value.length && WHITESPACE_CHAR.test(value[start])) start++;
  if (start === value.length) return "";

  let end = start;
  while (end < value.length && !WHITESPACE_CHAR.test(value[end])) {
    end++;
    if (end - start > MAX_NOISE_TOKEN_LENGTH) return null;
  }
  return value.slice(start, end).toLowerCase();
}

const lastSegment = (path) => String(path ?? "").replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? String(path ?? "");

// The steps of a chained shell command, in order, trimmed.
export function shellSteps(command) {
  return String(command ?? "").split(STEP_SEPARATOR).map((step) => step.trim()).filter(Boolean);
}

// A noise step is scaffolding (`cd`, `pwd`, `echo`…), not work worth a chip.
export function isNoiseStep(step) {
  const token = firstToken(step);
  return token === "" || COMMAND_NOISE.has(token);
}

// "git status --short" → "git status": drop option tokens so a chip stays short.
export function stepLabel(step) {
  const value = String(step ?? "");
  let cursor = 0;
  let label = "";
  while (cursor < value.length) {
    while (cursor < value.length && WHITESPACE_CHAR.test(value[cursor])) cursor++;
    if (cursor >= value.length) break;

    const start = cursor;
    if (value[start] === "-") {
      while (cursor < value.length && !WHITESPACE_CHAR.test(value[cursor])) cursor++;
      continue;
    }

    if (label) label += " ";
    if (label.length >= 80) return label.slice(0, 80);
    while (cursor < value.length && !WHITESPACE_CHAR.test(value[cursor])) {
      label += value[cursor++];
      if (label.length >= 80) return label.slice(0, 80);
    }
  }
  return label;
}

function parseCommandChips(command, max, firstOnly = false) {
  const raw = String(command ?? "");
  const truncated = raw.length > MAX_COMMAND_TITLE_CHARS;
  let wasTruncated = truncated;
  const limit = Math.max(0, max);
  const chipLimit = Number.isNaN(limit) ? 0 : Math.trunc(limit);
  const all = [];
  const seen = new Set();
  if ((firstOnly && chipLimit === 0) || (truncated && chipLimit === 0)) {
    return { chips: [], more: wasTruncated ? null : 0, all, ...(wasTruncated ? { truncated: true } : {}) };
  }

  const input = truncated ? raw.slice(0, MAX_COMMAND_TITLE_CHARS) : raw;
  STEP_SEPARATOR_SCAN.lastIndex = 0;
  let segmentStart = 0;
  let segments = 0;
  let stopped = false;

  const addSegment = (end) => {
    const segmentLength = end - segmentStart;
    const boundedEnd = Math.min(end, segmentStart + MAX_COMMAND_STEP_CHARS);
    if (segmentLength > MAX_COMMAND_STEP_CHARS) wasTruncated = true;
    const step = input.slice(segmentStart, boundedEnd).trim();
    if (isNoiseStep(step)) return;
    const label = stepLabel(step);
    if (!label || seen.has(label)) return;
    seen.add(label);
    all.push(label);
  };

  let separator;
  while ((separator = STEP_SEPARATOR_SCAN.exec(input)) !== null) {
    if (segments >= MAX_COMMAND_TITLE_STEPS) {
      wasTruncated = true;
      break;
    }

    addSegment(separator.index);
    segments++;
    segmentStart = separator.index + separator[0].length;

    if ((firstOnly || wasTruncated) && chipLimit > 0 && all.length >= chipLimit) {
      stopped = true;
      break;
    }
    if (segments >= MAX_COMMAND_TITLE_STEPS && segmentStart < input.length) {
      wasTruncated = true;
      break;
    }
  }

  if (!stopped && segmentStart < input.length) {
    if (segments >= MAX_COMMAND_TITLE_STEPS) {
      wasTruncated = true;
    } else {
      addSegment(input.length);
    }
  }
  const chips = all.slice(0, chipLimit);
  return wasTruncated
    ? { chips, more: null, all, truncated: true }
    : { chips, more: Math.max(0, all.length - chips.length), all };
}

// The chips a chained command deserves: noise filtered, de-duplicated, at most
// `max` shown. Oversized title inputs stop at the limit and leave `more` unknown.
export function commandChips(command, max = 3) {
  return parseCommandChips(command, max);
}

// The patterns a search ran: `a|b` and newline-separated patterns split into
// their own capsules; a bare path search falls back to the folder name.
export function searchPatterns(detail) {
  const raw = detail?.query ?? detail?.pattern ?? "";
  const patterns = String(raw).split(PATTERN_SEPARATOR).map((p) => p.trim()).filter(Boolean);
  if (!patterns.length && detail?.path) patterns.push(lastSegment(detail.path));
  return patterns;
}

// At most `max` search capsules, plus how many were folded away.
export function searchChips(detail, max = 2) {
  const all = searchPatterns(detail);
  const chips = all.slice(0, Math.max(0, max));
  return { chips, more: Math.max(0, all.length - chips.length), all };
}

// A file tool's target: the verb to show and the path to make clickable. The
// line suffix (and the click handler) stay in cards.js, which owns `lineOf`.
export function fileTarget(detail) {
  const verb = FILE_VERBS[detail?.type];
  if (!verb || !detail?.path) return null;
  return {
    verb,
    path: String(detail.path),
    added: detail.added ?? null,
    removed: detail.removed ?? null,
  };
}

// One semantic line for an agent card's subrow: what the step actually did,
// preferring the same chips the tool rows use.
export function latestActionLabel(it, detail) {
  const d = detail ?? {};
  if (d.type === "bash") {
    const { chips, truncated } = parseCommandChips(d.command || it?.title, 1, true);
    return chips[0] ? `$ ${chips[0]}${truncated ? "…" : ""}` : "Running a command";
  }
  if (d.type === "search") {
    const { chips } = searchChips(d, 1);
    return chips[0] ? `Search ${chips[0]}` : "Searching";
  }
  if (FILE_VERBS[d.type] && d.path) return `${FILE_VERBS[d.type]} ${lastSegment(d.path)}`;
  if (d.type === "web") return d.url ? `Fetch ${String(d.url).replace(/^https?:\/\//, "")}` : "Web";
  if (d.type === "agent") return d.description || it?.title || it?.name || "Agent";
  return it?.title || it?.name || d.tool || "Tool";
}
