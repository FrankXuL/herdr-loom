// In-pane Chat toast notifications (spec #40): a pure state controller for
// lifetimes, deduplication, hover-pause, eviction and copy-check resets, plus
// the floating top-right stack renderer. The Chat view owns one controller and
// delegates flash(), tick() and rendering to it.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { alpha, icon, spinner } from "./util.js";

export const TOAST_LIMIT = 3;
export const TOAST_DURATIONS = { success: 3000, info: 3000, warning: 6000, error: null };
export const TOAST_LOADING_TIMEOUT_MS = 30000;
export const TOAST_COPY_CHECK_MS = 1500;
export const TOAST_MAX_WIDTH = 360;
export const TOAST_MIN_WIDTH = 120;
export const TOAST_EDGE_INSET = 16;
export const TOAST_TOP = 8;
export const TOAST_FIND_BAR_TOP = 56;

const TOAST_ICONS = { success: "circle-check", info: "info", warning: "alert", error: "alert" };

function normalizeLevel(level) {
  return Object.hasOwn(TOAST_DURATIONS, level) ? level : "warning";
}

function resolveDuration(level, loading, durationMs) {
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) return durationMs;
  if (loading) return TOAST_LOADING_TIMEOUT_MS;
  return TOAST_DURATIONS[level];
}

export function toastColor(level, t) {
  if (level === "success") return t.ansi2 ?? t.done ?? t.foreground;
  if (level === "info") return t.accent ?? t.foreground;
  if (level === "warning") return t.blocked ?? t.ansi3 ?? t.foreground;
  return t.ansi1 ?? t.foreground;
}

export function toastMaxWidth(width) {
  const pane = Number(width);
  if (!Number.isFinite(pane) || pane <= 0) return TOAST_MAX_WIDTH;
  return Math.max(TOAST_MIN_WIDTH, Math.min(TOAST_MAX_WIDTH, Math.floor(pane - TOAST_EDGE_INSET * 2)));
}

export class Toasts {
  constructor({ now = () => Date.now() } = {}) {
    this.items = [];
    this.nextId = 1;
    this.now = now;
  }

  arm(item, durationMs, now) {
    item.durationMs = durationMs;
    item.remainingMs = durationMs == null ? null : durationMs;
    item.expiresAt = durationMs == null || item.hovered ? null : now + durationMs;
  }

  push({ text, level = "warning", key = null, loading = false, durationMs = null } = {}, now = this.now()) {
    const value = String(text ?? "");
    if (!value) return null;
    const normalized = normalizeLevel(level);
    const dedupeKey = key != null ? `key:${key}` : `${normalized}:${value}`;
    const existingIndex = this.items.findIndex((item) => item.dedupeKey === dedupeKey);
    const lifetime = resolveDuration(normalized, loading === true, durationMs);
    let item;
    if (existingIndex >= 0) {
      item = this.items.splice(existingIndex, 1)[0];
      item.level = normalized;
      item.text = value;
      item.key = key ?? null;
      item.dedupeKey = dedupeKey;
      item.loading = loading === true;
      item.copiedAt = null;
      this.arm(item, lifetime, now);
    } else {
      item = {
        id: this.nextId++,
        level: normalized,
        text: value,
        key: key ?? null,
        dedupeKey,
        loading: loading === true,
        copiedAt: null,
        hovered: false,
        durationMs: lifetime,
        remainingMs: lifetime,
        expiresAt: lifetime == null ? null : now + lifetime,
      };
    }
    this.items.unshift(item);
    this.enforceLimit();
    return item;
  }

  enforceLimit() {
    while (this.items.length > TOAST_LIMIT) {
      let index = -1;
      for (let i = this.items.length - 1; i >= 0; i--) {
        if (this.items[i].durationMs != null) {
          index = i;
          break;
        }
      }
      if (index < 0) index = this.items.length - 1;
      this.items.splice(index, 1);
    }
  }

  dismiss(id) {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.items.splice(index, 1);
    return true;
  }

  dismissKey(key) {
    if (key == null) return false;
    const index = this.items.findIndex((item) => item.key === key);
    if (index < 0) return false;
    this.items.splice(index, 1);
    return true;
  }

  clear() {
    const changed = this.items.length > 0;
    this.items = [];
    return changed;
  }

  newestText() {
    return this.items[0]?.text ?? null;
  }

  setHovered(id, hovered, now = this.now()) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return false;
    const next = Boolean(hovered);
    if (item.hovered === next) return false;
    item.hovered = next;
    if (item.durationMs != null) {
      if (next) {
        item.remainingMs = item.expiresAt == null
          ? item.remainingMs ?? item.durationMs
          : Math.max(0, item.expiresAt - now);
        item.expiresAt = null;
      } else {
        const remaining = item.remainingMs ?? item.durationMs;
        item.remainingMs = null;
        item.expiresAt = now + Math.max(0, remaining);
      }
    }
    return true;
  }

  markCopied(id, now = this.now()) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return false;
    item.copiedAt = now;
    return true;
  }

  tick(now = this.now()) {
    let changed = false;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (item.copiedAt != null && now - item.copiedAt >= TOAST_COPY_CHECK_MS) {
        item.copiedAt = null;
        changed = true;
      }
      if (!item.hovered && item.expiresAt != null && now >= item.expiresAt) {
        this.items.splice(i, 1);
        changed = true;
      }
    }
    return changed;
  }
}

function toastCard(item, t, { maxWidth, toasts, onChange }) {
  const color = toastColor(item.level, t);
  const lead = item.loading
    ? spinner(14, color)
    : icon(TOAST_ICONS[item.level] ?? "alert", 14).text_color(color);
  const actions = [];
  if (item.level === "error") {
    const copied = item.copiedAt != null;
    const copyIcon = copied
      ? icon("check", 12).text_color(toastColor("success", t))
      : icon("copy", 12);
    actions.push(div().id(`chat-toast-copy-${item.id}`).flex_none().p(3).rounded(5).cursor_pointer()
      .text_color(t.dim).hover((entry) => entry.bg(t.hover).text_color(t.foreground))
      .tooltip(copied ? "Copied" : "Copy message")
      .on_click((_event, eventCx) => {
        eventCx?.write_to_clipboard?.(item.text);
        toasts?.markCopied?.(item.id);
        onChange?.();
        eventCx?.notify?.();
      })
      .child(copyIcon));
  }
  actions.push(div().id(`chat-toast-close-${item.id}`).flex_none().p(3).rounded(5).cursor_pointer()
    .text_color(t.dim).hover((entry) => entry.bg(t.hover).text_color(t.foreground))
    .tooltip("Dismiss")
    .on_click((_event, eventCx) => {
      toasts?.dismiss?.(item.id);
      onChange?.();
      eventCx?.notify?.();
    })
    .child(icon("x", 12)));

  return h_flex().id(`chat-toast-${item.id}`).items_start().gap(8).px(10).py(8).rounded(10)
    .max_w(maxWidth).bg(t.popover).border_1().border_color(alpha(color, 0.35)).shadow_md()
    .text_color(t.foreground)
    .on_hover((hovered, eventCx) => {
      if (toasts?.setHovered?.(item.id, hovered)) eventCx?.notify?.();
    })
    .child(lead)
    .child(div().flex_1().min_w(0).whitespace_normal().text_size(12.5).line_height("18px").text_color(t.foreground).child(item.text))
    .child(h_flex().flex_none().gap(2).items_center().children(actions));
}

export function toastStack(toasts, t, { width, findOpen = false, onChange = null } = {}) {
  const list = Array.isArray(toasts) ? toasts : toasts?.items ?? [];
  if (!list.length) return null;
  const maxWidth = toastMaxWidth(width);
  return v_flex().id("chat-toasts").absolute()
    .top(findOpen ? TOAST_FIND_BAR_TOP : TOAST_TOP).right(TOAST_EDGE_INSET)
    .items_end().gap(8)
    .children(list.map((item) => toastCard(item, t, { maxWidth, toasts, onChange })));
}
