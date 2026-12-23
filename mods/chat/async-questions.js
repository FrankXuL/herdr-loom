// Live Codex async questions travel as custom timeline items. Unlike a dialog,
// an answer is an ordinary message, so the composer and its draft stay intact.
import { QuestionsForm } from "./questions.js";
import { ASYNC_QUESTIONS, parseAsyncQuestions } from "./async-questions-data.js";

// Remove only a complete title and its matching list of options. Anything else
// in the provider's Markdown remains visible above the form.
export function questionProse(text, questions) {
  const lines = text.split("\n");
  const removed = new Set();
  for (const q of questions) {
    for (let i = 0; i < lines.length; i++) {
      if (removed.has(i) || lines[i].trim() !== q.title.trim()) continue;
      let at = i + 1;
      const matched = [i];
      for (const option of q.options) {
        while (at < lines.length && !lines[at].trim()) at++;
        const list = /^\s*(?:[-*+]\s+|\d+[.)]\s+)(.*?)\s*$/.exec(lines[at] ?? "");
        if (!list || list[1] !== option.trim()) break;
        matched.push(at++);
      }
      if (matched.length !== q.options.length + 1) continue;
      for (const index of matched) removed.add(index);
      break;
    }
  }
  return lines.filter((_line, i) => !removed.has(i)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function questionAnswer(questions, answers) {
  return questions.map((q, i) => `${i + 1}. ${q.question}\nAnswer: ${answers[q.id]}`).join("\n");
}

// Only the exact visible format this form sends identifies its own answer on a
// later snapshot. An ordinary message may answer some other async question.
function isQuestionAnswer(text, questions) {
  if (typeof text !== "string" || !questions.length) return false;
  let rest = text;
  for (let i = 0; i < questions.length; i++) {
    const prefix = `${i + 1}. ${questions[i].question}\nAnswer: `;
    if (!rest.startsWith(prefix)) return false;
    rest = rest.slice(prefix.length);
    if (i + 1 < questions.length) {
      const next = `\n${i + 2}. ${questions[i + 1].question}\nAnswer: `;
      const at = rest.indexOf(next);
      if (at < 1 || !rest.slice(0, at).trim()) return false;
      rest = rest.slice(at + 1);
    } else if (!rest.trim()) return false;
  }
  return true;
}

export class AsyncQuestions {
  constructor({ onChange, focusComposer }) {
    this.cards = new Map();
    this.scope = undefined;
    this.onChange = onChange;
    this.focusComposer = focusComposer;
  }

  // A first null -> session file binding is the same newly created session.
  // A later scope change discards old attempts before processing editorText.
  setScope(file) {
    const next = typeof file === "string" && file ? file : null;
    const changed = this.scope !== undefined && this.scope !== null && this.scope !== next;
    if (changed) this.clear();
    this.scope = next;
    return changed;
  }

  remove(id) {
    const card = this.cards.get(id);
    if (!card) return;
    card.form.release();
    this.cards.delete(id);
  }

  clear() {
    for (const id of this.cards.keys()) this.remove(id);
  }

  release() { this.clear(); }

  put(item) {
    const old = this.cards.get(item.id);
    if (old?.source === item.text && item.kind === "custom" && item.customType === ASYNC_QUESTIONS) return;
    if (old) this.remove(item.id);
    const data = parseAsyncQuestions(item);
    if (!data) return;
    const questions = data.questions.map((q, i) => ({
      id: String(i), question: q.title, options: q.options.map((label) => ({ label })), allowOther: true,
    }));
    const form = new QuestionsForm(questions, {
      onChange: this.onChange, focusComposer: this.focusComposer, idPrefix: `async-${item.id}`, inline: true,
    });
    this.cards.set(item.id, { source: item.text, original: data.text, prose: questionProse(data.text, data.questions), questions, form, status: "ready", attempt: null, error: null });
  }

  snapshot(items, file) {
    const changed = this.setScope(file);
    const seen = new Set();
    const unanswered = [];
    for (const item of items) {
      if (item.kind === "custom" && item.customType === ASYNC_QUESTIONS) {
        seen.add(item.id);
        this.put(item);
        const card = this.cards.get(item.id);
        if (card?.status === "ready") unanswered.push(card);
      } else if (item.kind === "user" && ["composer", "queued"].includes(item.source)) {
        const matches = unanswered.filter((card) => isQuestionAnswer(item.text, card.questions));
        if (matches.length === 1) {
          matches[0].status = "sent";
          unanswered.splice(unanswered.indexOf(matches[0]), 1);
        }
      }
    }
    for (const id of this.cards.keys()) if (!seen.has(id)) this.remove(id);
    return changed;
  }

  patch(rec, file) {
    const changed = this.setScope(file);
    for (const id of rec.remove ?? []) this.remove(id);
    for (const item of rec.upsert ?? []) {
      if (this.cards.has(item.id) || (item.kind === "custom" && item.customType === ASYNC_QUESTIONS)) this.put(item);
    }
    return changed;
  }

  get(id) { return this.cards.get(id) ?? null; }

  begin(id, answers) {
    const card = this.cards.get(id);
    if (!card || card.status !== "ready" || !answers) return null;
    const attempt = { id, card, text: questionAnswer(card.questions, answers) };
    card.status = "sending";
    card.error = null;
    card.attempt = attempt;
    return attempt;
  }

  sent(attempt, result) {
    if (this.cards.get(attempt.id) !== attempt.card || attempt.card.attempt !== attempt) return;
    attempt.card.status = "sent";
    // A pending or queued send can still be returned in editorText.
    if (result?.disposition !== "pending" && result?.disposition !== "queued") attempt.card.attempt = null;
  }

  failed(attempt) {
    if (this.cards.get(attempt.id) !== attempt.card || attempt.card.attempt !== attempt) return false;
    attempt.card.status = "ready";
    attempt.card.attempt = null;
    attempt.card.error = "Could not send. Your choices are ready to retry.";
    return true;
  }

  // The host concatenates unacknowledged returns with blank lines. Match a
  // complete pending answer at a boundary; never remove an ambiguous match.
  restoreEditorText(text) {
    let remaining = text;
    const attempts = [...this.cards.values()].map((card) => card.attempt).filter(Boolean);
    for (const attempt of attempts) {
      const needle = attempt.text;
      let at = remaining.indexOf(needle);
      while (at >= 0 && !((at === 0 || remaining.slice(at - 2, at) === "\n\n")
        && (at + needle.length === remaining.length || remaining.slice(at + needle.length, at + needle.length + 2) === "\n\n"))) {
        at = remaining.indexOf(needle, at + 1);
      }
      if (at < 0 || remaining.indexOf(needle, at + needle.length) >= 0) continue;
      const same = attempts.filter((other) => other.text === needle);
      if (same.length !== 1) {
        // The host supplied no identifier, so retain the text and make every
        // possible matching form retryable rather than guessing which failed.
        for (const other of same) this.failed(other);
        continue;
      }
      const before = remaining.slice(0, at).replace(/\n\n$/, "");
      const after = remaining.slice(at + needle.length).replace(/^\n\n/, "");
      remaining = [before, after].filter(Boolean).join("\n\n");
      this.failed(attempt);
    }
    return remaining;
  }
}
