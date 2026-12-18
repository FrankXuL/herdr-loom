// The timeline's spacing, on one scale (4, 6, 8, 10, 14, 18, 22, 28): the gaps
// between rows (turns, prose, work) and inside an answer (blocks, headings).
// cards.js and rich.js read these; nothing else spells them out.

export const SPACE = {
  first: 8, // above the timeline's first row
  turn: 28, // above a user message (from an answer, a notice, a footer, anything)
  reply: 10, // a user message → what follows it
  block: 10, // an answer's paragraphs, lists, code, tables, diagrams
  headingAbove: 18, // above a heading that isn't first
  headingBelow: 6,
  work: 8, // tool rows, work groups and notices ↔ the prose around them
  card: 6, // between the cards of a group
  slot: 22, // the row under a turn's answer: hover actions and the run's footer
  slotGap: 4, // the answer → that row
  lineH: 22, // prose line height at 14 px
  bubble: { x: 14, y: 9, r: 12 }, // chat message bubble padding and corner radius
};

// What a row's own bottom holds below its content: the slot (actions and
// footer) is part of the gap after it, not on top of it.
const trail = (r) => (r?.slot ? SPACE.slotGap + SPACE.slot : 0);

const kindOf = (r) => (r.kind === "item" ? r.item.kind : r.kind);
const isUser = (r) => kindOf(r) === "user";
const isPrompt = (r) => kindOf(r) === "delegation-prompt";

function hasText(value) {
  if (typeof value === "string") return value.trim().length > 0;
  return value != null && JSON.stringify(value).trim().length > 0;
}

// Mirrors cards.js's footer slot condition so a Delegation Run / Member Turn
// with metadata, copyable text, or Quote back deducts its trailing slot height.
export function replyHasSlot(run) {
  if (!run) return false;
  const active = run.status === "starting" || run.status === "running";
  const live = typeof run.streamText === "string" && run.streamText.trim().length > 0;
  const settledBody = !active && (hasText(run.result) || hasText(run.error));
  const hasMeta = Boolean(run.model || run.durationMs);
  return live || settledBody || hasMeta;
}

const PROSE = new Set(["assistant", "delegation-reply"]);

// rows (rows.js) → each row's `gap` (px above it) and `slot` (an answer that
// ends its turn carries the actions/footer row in flow; one mid-run shows
// them over its last line instead, so the 8 px to the work after it holds).
export function space(rows) {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], next = rows[i + 1];
    const k = kindOf(r);
    if (k === "footer") r.slot = true;
    else if (k === "assistant") r.slot = !r.item.streaming && (Boolean(r.footer) || !next || isUser(next) || isPrompt(next));
    else if (k === "delegation-reply") r.slot = replyHasSlot(r.run);
    else r.slot = false;
  }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], prev = rows[i - 1];
    if (!prev) { r.gap = SPACE.first; continue; }
    const k = kindOf(r), pk = kindOf(prev);
    if (k === "footer") { r.gap = SPACE.slotGap; continue; } // the slot itself
    let want;
    if (isUser(r) || isPrompt(r)) want = SPACE.turn;
    else if (pk === "user" || isPrompt(prev)) want = SPACE.reply;
    // A new Primary Agent turn right after another voice (a Member Turn, a
    // notice, a run's footer) gets a clear turn break, not a squeezed 6 px.
    else if (r.turnHead === true && (pk === "delegation-reply" || pk === "notice" || pk === "footer")) want = SPACE.turn;
    else if (PROSE.has(k) && PROSE.has(pk)) want = SPACE.block;
    else want = SPACE.work;
    const floor = prev.slot ? 6 : 0;
    r.gap = Math.max(floor, want - trail(prev));
  }
  return rows;
}
