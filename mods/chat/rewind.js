const defaultOneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

export const REWIND_SESSION_ALIASES_FILE = "rewind-session-aliases.json";

const emptyAliases = () => ({ version: 1, aliases: {} });
const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);

function normalizeAliases(value) {
  if (!isObject(value) || value.version !== 1 || !isObject(value.aliases)) return emptyAliases();
  const aliases = {};
  for (const [provider, map] of Object.entries(value.aliases)) {
    if (!provider || !isObject(map)) continue;
    const valid = {};
    for (const [from, to] of Object.entries(map)) {
      if (typeof from === "string" && from && typeof to === "string" && to && from !== to) valid[from] = to;
    }
    if (Object.keys(valid).length) aliases[provider] = valid;
  }
  return { version: 1, aliases };
}

/** Resolve a saved native session reference through the latest known replacement. */
export function resolveRewindSession(state, provider, reference) {
  if (typeof reference !== "string" || !reference) return reference;
  const map = normalizeAliases(state).aliases[String(provider ?? "")];
  if (!map) return reference;
  let current = reference;
  const seen = new Set([current]);
  for (let i = 0; i < 100; i++) {
    const next = map[current];
    if (typeof next !== "string" || !next || next === current || seen.has(next)) break;
    current = next;
    seen.add(current);
  }
  return current;
}

/** Record an old-to-new session path, compressing earlier links to the latest path. */
export function linkRewindSession(state, provider, from, to) {
  const prev = normalizeAliases(state);
  if (typeof provider !== "string" || !provider || typeof from !== "string" || !from
    || typeof to !== "string" || !to) return prev;
  const map = { ...(prev.aliases[provider] ?? {}) };
  const latest = resolveRewindSession(prev, provider, to);
  for (const key of Object.keys(map)) {
    if (resolveRewindSession(prev, provider, key) === from || map[key] === from) map[key] = latest;
  }
  if (from !== latest) map[from] = latest;
  else delete map[from];
  for (const [key, value] of Object.entries(map)) if (!value || key === value) delete map[key];
  const aliases = { ...prev.aliases };
  if (Object.keys(map).length) aliases[provider] = map;
  else delete aliases[provider];
  return { version: 1, aliases };
}

/** CAS-backed persistence shared by the Chat mod and history CLI. */
export class RewindSessionAliases {
  constructor({ path, io }) {
    this.file = path;
    this.io = io;
    this.state = emptyAliases();
    this.expected = null;
    this.loaded = false;
  }

  async load() {
    const text = await this.io.readFile(this.file);
    let state = emptyAliases();
    if (typeof text === "string" && text.trim()) {
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new Error("The rewind session map is not valid JSON"); }
      if (!isObject(parsed) || parsed.version !== 1 || !isObject(parsed.aliases)) throw new Error("The rewind session map has an unsupported format");
      state = normalizeAliases(parsed);
    }
    this.state = state;
    this.expected = typeof text === "string" ? text : null;
    this.loaded = true;
    return state;
  }

  resolve(provider, reference) {
    return resolveRewindSession(this.state, provider, reference);
  }

  async link(provider, from, to) {
    if (!this.loaded) await this.load();
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = linkRewindSession(this.state, provider, from, to);
      const text = JSON.stringify(next);
      try {
        await this.io.write(this.file, text, this.expected);
        this.state = next;
        this.expected = text;
        return this.resolve(provider, from);
      } catch (error) {
        if (error?.conflict !== true && error?.code !== "ESTALE") throw error;
        this.loaded = false;
        if (attempt === 4) throw error;
        await this.load();
      }
    }
    throw new Error("Could not save the rewind session map");
  }
}

/** Add position and neighboring prompts to the newest-first backend points. */
export function rewindPointRows(points, oneLine = defaultOneLine) {
  const list = Array.isArray(points) ? points : [];
  const total = list.length;
  return list.map((point, index) => {
    const before = oneLine(list[index + 1]?.text) || "the start of the conversation";
    const after = oneLine(list[index - 1]?.text) || "the latest message";
    const turn = total - index;
    const label = oneLine(point?.text) || "(an image)";
    return {
      value: point?.id,
      label,
      meta: `Turn ${turn} of ${total}`,
      detail: `Before: ${before} · After: ${after}`,
      point,
      turn,
      total,
      keep: turn - 1,
      remove: total - turn + 1,
    };
  }).filter((row) => typeof row.value === "string" && row.value);
}

/** The selected Codex user turn is removed, along with every later turn. */
export function rewindPreview(row) {
  if (!row || !Number.isInteger(row.turn) || !Number.isInteger(row.total) || row.turn < 1 || row.turn > row.total) return null;
  return {
    turn: row.turn,
    total: row.total,
    keep: row.turn - 1,
    remove: row.total - row.turn + 1,
    text: typeof row.point?.text === "string" ? row.point.text : "",
  };
}
