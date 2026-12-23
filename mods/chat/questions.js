// A questions card's answers and keys (Claude AskUserQuestion, Codex
// requestUserInput, an MCP form), made by DialogCard.sync for one dialog.
//
// The cursor `cur = {q, i}` is question q, row i: its options, then its Other
// field. It is only a highlight: `picked` and the Other fields hold the answers.
// On a single-select question a pick and Other text exclude each other, so the
// card always shows what it will send.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { alpha, icon } from "./util.js";
import { SPACE } from "./space.js";

// A header is the short label a question shows beside its text (Claude's
// AskUserQuestion header, "Framework"). Some providers put the whole question
// in it instead (Antigravity's schema.title, Codex requestUserInput), which
// would draw the same sentence twice; such a header adds nothing, so it is
// dropped. A kept one is clipped at this width rather than stretching the row.
const HEADER_MAX_W = 220;

export function questionHeader(q) {
  const header = String(q.header ?? "").replace(/\s+/g, " ").trim();
  if (!header) return null;
  const question = String(q.question ?? "").replace(/\s+/g, " ").trim();
  if (!question) return header;
  return question.startsWith(header) || header.startsWith(question) ? null : header;
}

export class QuestionsForm {
  constructor(questions, { onChange, focusComposer, idPrefix = "dlg", inline = false }) {
    this.questions = questions;
    this.onChange = onChange;
    this.focusComposer = focusComposer;
    this.idPrefix = idPrefix;
    this.inline = inline;
    this.picked = new Map(); // question id → Set of option labels
    this.others = new Map(); // question id → InputState ("Other")
    this.otherFocus = null; // the question id whose Other field has the keyboard
    questions.forEach((q, qi) => {
      this.picked.set(q.id, new Set());
      if (!q.allowOther) return;
      const f = InputState.new({ placeholder: "Other…" });
      f.on("change", (_e, cx) => this.otherChanged(q, cx));
      f.on("focus", (_e, cx) => {
        this.otherFocus = q.id;
        this.cur = { q: qi, i: this.optionCount(q) };
        this.onChange?.(cx);
      });
      f.on("blur", (_e, cx) => {
        if (this.otherFocus === q.id) this.otherFocus = null;
        this.onChange?.(cx);
      });
      this.others.set(q.id, f);
    });
    this.cur = { q: 0, i: questions.length ? this.startRow(questions[0]) : 0 };
  }

  release() {
    for (const f of this.others.values()) f.release();
  }

  // A key on the card: "up", "down", "space", "enter" or "escape", from the
  // composer or (`inOther`: its question's index) from an Other field.
  // Returns the answers when the card is done.
  key(action, { inOther = null } = {}) {
    if (inOther != null) this.cur = { q: inOther, i: this.optionCount(this.questions[inOther]) };
    if (action === "up" || action === "down") this.move(action === "up" ? -1 : 1);
    else if (action === "space") this.space();
    else if (action === "escape") this.toComposer();
    else if (action === "enter") return this.enter(inOther != null);
    return null;
  }

  digit(n) {
    this.pick(this.cur.q, n - 1);
  }

  setOther(qi, text) {
    const q = this.questions[qi];
    if (!q || !this.others.has(q.id)) return;
    this.others.get(q.id).set_value(text);
    this.otherChanged(q);
  }

  otherChanged(q, cx) {
    if (!q.multiSelect && this.otherText(q)) this.picked.get(q.id).clear();
    this.onChange?.(cx);
  }

  debugState() {
    return {
      picked: Object.fromEntries([...this.picked].map(([k, v]) => [k, [...v]])),
      others: Object.fromEntries([...this.others].map(([k, f]) => [k, f.value()])),
      cursor: this.cur,
      otherFocus: this.otherFocus,
    };
  }

  // What Enter does now: on an empty Other field, "type" (the field takes the
  // keyboard) or, from inside it, "back" (to the composer). Else it answers
  // the question, with option `choose` when there is one, then goes to the
  // "next" unanswered question or "submit"s the card.
  enterPlan(inField) {
    const q = this.questions[this.cur.q];
    if (!q) return { then: "submit", choose: null };
    const other = this.isOther(q, this.cur.i);
    if (other && !this.otherText(q)) return { then: inField ? "back" : "type", choose: null };
    const choose = other || (q.multiSelect && this.answered(q)) ? null : this.cur.i;
    const done = this.questions.every((x, j) => j === this.cur.q || this.answered(x));
    return { then: done ? "submit" : "next", choose };
  }

  enter(inField) {
    const plan = this.enterPlan(inField);
    const q = this.questions[this.cur.q];
    if (plan.then === "type") return this.focusOther(q), null;
    if (plan.then === "back") return this.toComposer(), null;
    if (plan.choose != null) this.setOrToggle(q, plan.choose);
    if (inField) this.toComposer();
    this.onChange?.();
    if (plan.then === "submit") return this.answers();
    this.advance();
    return null;
  }

  space() {
    const q = this.questions[this.cur.q];
    if (!q?.multiSelect) return;
    if (this.isOther(q, this.cur.i)) this.focusOther(q);
    else this.pick(this.cur.q, this.cur.i);
  }

  focusOther(q) {
    this.otherFocus = q.id;
    this.others.get(q.id).focus();
  }

  toComposer() {
    this.otherFocus = null;
    this.focusComposer();
  }

  pick(qi, n) {
    const q = this.questions[qi];
    if (!q?.options?.[n]) return;
    this.setOrToggle(q, n);
    this.cur = { q: qi, i: n };
    if (!q.multiSelect) this.advance();
    this.onChange?.();
  }

  setOrToggle(q, n) {
    const label = q.options[n].label;
    const set = this.picked.get(q.id);
    if (!q.multiSelect) {
      set.clear();
      if (this.otherText(q)) this.others.get(q.id).set_value("");
    }
    if (set.has(label)) set.delete(label); else set.add(label);
  }

  move(step) {
    const rows = this.questions.flatMap((q, qi) => Array.from({ length: this.rowCount(q) }, (_, i) => ({ q: qi, i })));
    if (!rows.length) return;
    const at = rows.findIndex((r) => r.q === this.cur.q && r.i === this.cur.i);
    this.cur = rows[(at + step + rows.length) % rows.length];
  }

  advance() {
    const qs = this.questions;
    for (let k = 1; k < qs.length; k++) {
      const qi = (this.cur.q + k) % qs.length;
      if (!this.answered(qs[qi])) {
        this.cur = { q: qi, i: this.startRow(qs[qi]) };
        return;
      }
    }
  }

  startRow(q) {
    const opts = q.options ?? [];
    const picked = opts.findIndex((o) => this.picked.get(q.id).has(o.label));
    return picked >= 0 ? picked : Math.max(0, opts.findIndex((o) => o.recommended));
  }

  optionCount(q) {
    return q.options?.length ?? 0;
  }

  rowCount(q) {
    return this.optionCount(q) + (this.others.has(q.id) ? 1 : 0);
  }

  isOther(q, i) {
    return this.others.has(q.id) && i === this.optionCount(q);
  }

  otherText(q) {
    return this.others.get(q.id)?.value().trim() ?? "";
  }

  answered(q) {
    return this.picked.get(q.id).size > 0 || Boolean(this.otherText(q));
  }

  // {questionId: label | [labels]}, or null while one is unanswered.
  answers() {
    const out = {};
    for (const q of this.questions) {
      if (!this.answered(q)) return null;
      const other = this.otherText(q);
      const set = [...this.picked.get(q.id), ...(other ? [other] : [])];
      out[q.id] = q.multiSelect ? set : set[0];
    }
    return out;
  }

  hint() {
    if (this.inline) return "Choose an option or type Other";
    const q = this.questions[this.cur.q];
    if (!q) return "Enter submits · Esc cancels";
    const typing = this.otherFocus != null;
    const plan = this.enterPlan(typing);
    const enter = { type: "Enter types an answer", back: "Enter goes back", submit: "Enter submits" }[plan.then] ?? (plan.choose == null ? "Enter next" : "Enter picks");
    if (typing) return `${enter} · Esc goes back`;
    const n = Math.min(this.optionCount(q), 9);
    return ["↑↓ move", q.multiSelect && "Space ticks", enter, n > 1 ? `1–${n} choose` : n === 1 && "1 chooses", "Esc cancels"].filter(Boolean).join(" · ");
  }

  view(t, answer) {
    const qs = this.questions;
    const ready = this.answers() != null;
    const blocks = qs.map((q, qi) => {
      const set = this.picked.get(q.id);
      const current = qi === this.cur.q && qs.length > 1;
      const lit = (i) => qi === this.cur.q && i === this.cur.i;
      const header = questionHeader(q);
      const question = q.question || header || "";
      return v_flex().gap(6)
        .child(h_flex().gap(8).items_center()
          .when(Boolean(header), (e) => e.child(div().flex_none().max_w(HEADER_MAX_W).h(18).px(6).rounded(6).flex().items_center()
            .truncate().tooltip(header).text_size(10.5)
            .text_color(current ? t.accent : t.dim).bg(alpha(current ? t.accent : t.muted, 0.14)).child(header)))
          .child(div().flex_1().min_w(0).text_size(13).text_color(t.foreground).child(question))
          .when(q.multiSelect, (e) => e.child(div().text_size(11).text_color(t.dim).child("choose any"))))
        .child(v_flex().gap(4).children((q.options ?? []).map((o, i) => {
          const on = set.has(o.label);
          const mark = q.multiSelect
            ? div().flex_none().w(14).h(14).rounded(4).border_1().border_color(on ? t.accent : t.input).bg(on ? t.accent : alpha(t.background, 0))
              .flex().items_center().justify_center().child(on ? icon("check", 10).text_color(t.accent_foreground ?? t.background) : div())
            : div().flex_none().w(14).h(14).rounded_full().border_1().border_color(on ? t.accent : t.input)
              .flex().items_center().justify_center().child(on ? div().w(6).h(6).rounded_full().bg(t.accent) : div());
          return h_flex().id(`${this.idPrefix}-q-${q.id}-${i}`).min_h(32).px(10).py(5).gap(10).items_center().rounded(10)
            .border_1().border_color(lit(i) ? t.accent : on ? alpha(t.accent, 0.4) : t.border).bg(on ? alpha(t.accent, 0.08) : lit(i) ? t.hover : t.background).cursor_pointer()
            .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.pick(qi, i); cx.notify(); })
            .child(mark)
            .child(v_flex().flex_1().min_w(0)
              .child(div().text_size(12.5).text_color(t.foreground).child(o.label))
              .when(Boolean(o.description), (e) => e.child(div().text_size(11.5).text_color(t.dim).child(o.description))))
            .when(qi === this.cur.q, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(i < 9 ? String(i + 1) : "")));
        })))
        .when(this.others.has(q.id), (e) => e.child(div().id(`${this.idPrefix}-other-${q.id}`).key_context("HerdrChatDialog")
          .on_action("herdrchat_dialog_enter", (_e, cx) => {
            const out = this.key("enter", { inOther: qi });
            if (out) answer("answers", out, cx);
            cx.notify();
          })
          .on_action("herdrchat_dialog_escape", (_e, cx) => { this.key("escape", { inOther: qi }); cx.notify(); })
          .child(Input.new(this.others.get(q.id)).h(30).px(10).rounded(8).border_1().border_color(lit(this.optionCount(q)) ? t.accent : t.input)
            .bg(t.background).text_size(12.5))));
    });
    return [
      v_flex().gap(SPACE.block).children(blocks),
      h_flex().gap(10).items_center()
        .child(h_flex().id(`${this.idPrefix}-submit`).h(30).px(14).items_center().rounded(10).cursor_pointer()
          .bg(ready ? t.solid : t.raised).text_color(ready ? t.solid_foreground : t.dim).text_size(12.5).font_medium()
          .hover((s) => s.opacity(0.88)).on_click((_e, cx) => { const a = this.answers(); if (a) answer("answers", a, cx); })
          .child("Submit"))
        .child(div().text_size(11).text_color(t.dim).child(this.hint())),
    ];
  }
}
