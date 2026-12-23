// The composer's menus (slash commands, leading @targets, @files) and the pickers (model,
// thinking level, permission mode, sessions). Menus filter by what's typed
// in the composer; a picker has its own filter field and takes the keyboard
// while open. Both are drawn as an overlay above the composer (main.js puts
// the card in a Popup anchored to it), never in the layout's flow: a
// window of rows that ↑↓ and the mouse wheel move, Esc or a press outside
// closes it.

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { alpha, icon, plural, providerIcon, uiScale } from "./util.js";
import { rank } from "./composer.js";
import { PLATFORM } from "./platform.js";
import { MEMBER_WORD } from "./group-rules.js";

export const ROWS = 8;
const ROW_H = 28;
const ROW_H_WORKBENCH = 32;

// The rows on screen: `m.top` is the first, kept around the selection by the
// keys (follow) and moved on its own by the wheel (scroll).
function windowOf(items, m, rows) {
  const n = items.length;
  m.top = Math.max(0, Math.min(m.top ?? 0, Math.max(0, n - rows)));
  return { start: m.top, list: items.slice(m.top, m.top + rows) };
}

// After ↑↓: the selection on screen.
export function follow(m, rows = ROWS) {
  if (m.top == null) m.top = Math.max(0, m.sel - Math.floor(rows / 2));
  if (m.sel < m.top) m.top = m.sel;
  if (m.sel >= m.top + rows) m.top = m.sel - rows + 1;
}

// The wheel: layout px (positive = up) → whole rows.
export function wheel(m, dy, n, rows = ROWS, rowH = ROW_H) {
  m.acc = (m.acc ?? 0) + dy;
  const steps = Math.trunc(m.acc / rowH);
  if (!steps) return false;
  m.acc -= steps * rowH;
  const before = m.top ?? 0;
  m.top = Math.max(0, Math.min(before - steps, Math.max(0, n - rows)));
  return m.top !== before;
}

export function slashItems(commands, query) {
  return (commands ?? [])
    .map((c, i) => ({ c, r: rank(c.name, query), i }))
    .filter((x) => x.r > 0)
    .sort((a, b) => b.r - a.r || a.i - b.i)
    .map((x) => x.c);
}

// The leading @ menu combines new-task provider targets and existing
// Chat-scoped Delegated Sessions with workspace file references. Targets are
// filtered and relevance-ranked by provider, display label and `#n` number,
// then placed ahead of the host-ranked file results unchanged.
export function mentionItems(targets, files, query, currentProvider = null, labelFor = defaultProviderLabel) {
  const seen = new Set();
  const list = (targets ?? []).map((target, i) => {
    const item = normalizeTarget(target, labelFor);
    if (!item) return null;
    item.current = item.kind === "provider" && item.provider === currentProvider;
    const key = item.kind === "session" ? `session:${item.id}` : `provider:${item.provider}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const relevance = Math.max(rank(item.provider, query), rank(item.label, query), rank(`${item.provider} ${item.label}`, query));
    return relevance > 0 ? { item, relevance, i } : null;
  }).filter(Boolean).sort((a, b) => b.relevance - a.relevance || a.i - b.i).map((x) => x.item);
  return [...list, ...(files ?? [])];
}

// A Group Chat's leading @ menu lists only members: the active Group Members in
// the order they were last addressed (their list already is MRU), each with its
// live status, then one `New member` row per installed provider. Filtering keeps
// that order instead of re-ranking, so a just-used member stays on top.
const mentions = (query, ...values) => {
  const q = String(query ?? "").trim().toLowerCase();
  return !q || values.some((value) => String(value ?? "").toLowerCase().includes(q));
};

export function groupMentionItems(members, providers, query, labelFor = defaultProviderLabel) {
  const list = [];
  const seenMembers = new Set();
  for (const entry of members ?? []) {
    const id = entry?.id;
    if (!id || seenMembers.has(id)) continue;
    const provider = entry.provider ?? "";
    const label = entry.label ?? labelFor(provider);
    if (!mentions(query, provider, label)) continue;
    seenMembers.add(id);
    list.push({ kind: "member", id, provider, label, status: entry.status ?? "cold" });
  }
  const fresh = [];
  const seenProviders = new Set();
  for (const entry of providers ?? []) {
    const provider = typeof entry === "string" ? entry : entry?.provider;
    if (!provider || seenProviders.has(provider)) continue;
    seenProviders.add(provider);
    const label = (typeof entry === "object" && entry?.label) || labelFor(provider);
    if (!mentions(query, provider, label)) continue;
    fresh.push({ kind: "newMember", provider, label });
  }
  return [...list, ...fresh];
}

function normalizeTarget(target, labelFor) {
  if (typeof target === "string") return target ? { kind: "provider", provider: target, label: labelFor(target) } : null;
  if (!target?.provider) return null;
  if (target.kind === "session") {
    return { kind: "session", id: target.id, provider: target.provider, label: target.label ?? `${target.provider} #${target.ordinal ?? 1}` };
  }
  return { kind: "provider", provider: target.provider, label: target.label ?? labelFor(target.provider) };
}

function defaultProviderLabel(provider) {
  return provider.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

const SOURCE = { builtin: "", extension: "ext", prompt: "prompt", skill: "skill" };

// The card every menu and picker sits in. `o`: {id, onWheel(dy, cx), onOutside(cx)}; dy in layout px.
function card(t, o) {
  let el = v_flex().id(o.id).p(4).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_md();
  if (o.onWheel) el = el.on_scroll_wheel((e, cx) => { cx.stop_propagation(); o.onWheel(e.delta.y / uiScale(), cx); }); // window pt → layout px
  if (o.onOutside) el = el.on_mouse_down_out((_e, cx) => o.onOutside(cx));
  return el;
}

// menu: {kind, query, items, sel, top}; o: {onPick(index, cx), onWheel, onOutside, keys(name) → "⇧⌘M"|null}
export function menuView(menu, t, o) {
  if (!menu?.items?.length) {
    if ((menu?.kind === "files" || menu?.kind === "mentions") && menu.loading) {
      const text = menu.kind === "mentions" ? "Searching providers and files…" : "Searching files…";
      return card(t, { id: "menu-card", onOutside: o.onOutside }).child(div().px(10).py(8).text_size(12).text_color(t.dim).child(text));
    }
    return null;
  }
  const { start, list } = windowOf(menu.items, menu, ROWS);
  const rows = list.map((it, k) => {
    const i = start + k;
    const sel = i === menu.sel;
    let row = h_flex().id(`menu-${i}`).h(ROW_H).px(10).gap(10).items_center().rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); o.onPick(i, cx); });
    if (sel) row = row.bg(t.selected);
    if (menu.kind === "slash") {
      const key = o.keys?.(it.name);
      row = row.child(div().flex_none().text_size(12.5).text_color(t.foreground).child(`/${it.name}`))
        .when(Boolean(it.args), (e) => e.child(div().flex_none().text_size(11.5).text_color(t.dim).child(it.args)))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(it.description ?? ""))
        .when(Boolean(key), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(key)))
        .when(Boolean(SOURCE[it.source]), (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(SOURCE[it.source])));
    } else if (menu.kind === "mentions" && it?.kind === "member") {
      // A Group Member: who, and what it is doing right now.
      const color = it.status === "blocked" ? t.blocked : it.status === "working" ? t.working : it.status === "idle" ? t.ansi2 : t.dim;
      row = row.child(icon("bot", 12).text_color(t.accent))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(it.label ?? it.provider))
        .child(div().flex_none().text_size(10.5).text_color(color).child(MEMBER_WORD[it.status] ?? "Cold"));
    } else if (menu.kind === "mentions" && (it?.kind === "newMember" || it?.kind === "provider")) {
      row = row.child(icon("sparkles", 12).text_color(t.accent))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground)
          .child(`${menu.group || it.kind === "newMember" ? "New member" : "New task"} · ${it.label ?? it.provider}`))
        .when(it.current, (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child("current provider")));
    } else if (menu.kind === "mentions" && it?.kind === "session") {
      row = row.child(icon("bot", 12).text_color(t.accent))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(it.label ?? it.provider))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child("Delegated Session"));
    } else {
      const slash = it.lastIndexOf("/");
      row = row.child(icon("file-text", 12).text_color(t.dim))
        .child(div().flex_none().text_size(12.5).text_color(t.foreground).child(slash >= 0 ? it.slice(slash + 1) : it))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(slash >= 0 ? it.slice(0, slash) : ""));
    }
    return row;
  });
  const more = menu.items.length > ROWS ? ` · ${start + 1}–${start + list.length} of ${menu.items.length}` : "";
  const hint = menu.kind === "mentions" ? "↑↓ choose · Enter route / insert file · Tab complete · Esc close"
    : "↑↓ choose · Enter " + (menu.kind === "slash" && !menu.skillsOnly ? "run" : "insert") + (menu.skillsOnly ? "" : " · Tab complete") + " · Esc close";
  const footer = h_flex().px(10).pt(4).gap(10).text_size(10.5).text_color(t.dim)
    .child(div().flex_1().child(`${plural(menu.items.length, menu.kind === "files" ? "file" : menu.kind === "mentions" ? "result" : menu.skillsOnly ? "skill" : "command")}${more}`))
    .child(hint);
  return card(t, { id: "menu-card", onWheel: (dy, cx) => o.onWheel(dy, cx), onOutside: o.onOutside })
    .child(v_flex().gap(1).children(rows)).child(footer);
}

// A list to choose from, with its own filter field.
// items: [{value, label, detail?, meta?, current?}]: a row is the label (one line, cut
// to fit), the detail after it (cut first), the meta at the end (never cut: counts, times).
// hint: its shortcut ("⇧⌘M"), shown by the title. scopes: {labels, index, onChange(index, cx)}:
// lists of the same things the title row switches between (Tab too).
// onQuery(cx): the list is searched elsewhere (the host: /resume); the picker shows
// what setItems() gives it, as given, and calls this when the filter changes.
// loading: no list yet (one is on its way: setItems).
function renderRailGlyph(tab, t) {
  if (tab.glyph === "favorites") return icon("star-filled", 14);
  if (tab.glyph === "agent") return providerIcon(tab.agentProvider, 15);
  if (tab.glyph === "orchestrator") return icon("sparkles", 14);
  if (tab.glyph === "claude") return providerIcon("claude", 15);
  if (tab.glyph === "gpt") return providerIcon("codex", 15);
  if (tab.glyph === "gemini") return icon("gemini", 14);
  if (tab.glyph === "pi") return providerIcon("pi", 15);
  return div().text_size(11).font_semibold().text_color(t.foreground)
    .child(String(tab.glyph ?? tab.label?.slice(0, 1) ?? "?").slice(0, 2));
}

export class Picker {
  constructor(kind, title, items, onChoose, {
    hint = null,
    scopes = null,
    empty = "Nothing matches",
    onQuery = null,
    loading = false,
    sections = null,
    isCurrent = null,
    stayOpenOnClick = false,
    workbench = false,
    rail = null,
    onToggleFavorite = null,
    getError = null,
    getFooterAction = null,
    totalCount = null,
  } = {}) {
    this.kind = kind;
    this.title = title;
    this.hint = hint;
    this.scopes = scopes;
    this.empty = empty;
    this.onQuery = onQuery;
    this.getSections = typeof sections === "function" ? sections : null;
    this.isCurrent = typeof isCurrent === "function" ? isCurrent : null;
    this.stayOpenOnClick = Boolean(stayOpenOnClick);
    this.isWorkbench = Boolean(workbench);
    this.getRail = typeof rail === "function" ? rail : null;
    this.onToggleFavorite = typeof onToggleFavorite === "function" ? onToggleFavorite : null;
    this.getError = typeof getError === "function" ? getError : null;
    this.getFooterAction = typeof getFooterAction === "function" ? getFooterAction : null;
    this.getTotalCount = typeof totalCount === "function" ? totalCount : null;
    this.grouped = false;
    this.lastColW = 600;
    this.progress = null; // {done, total} while the list is still being read (total 0: not known yet)
    this.onChoose = onChoose;
    this.input = InputState.new({ placeholder: this.isWorkbench ? "Search models…" : "Filter…" });
    this.query = "";
    this.all = [];
    this.setItems(items);
    this.loading = loading;
    // The list shown doesn't answer the filter or scope yet (onQuery's reply is on its way):
    // Enter waits for it, and its first row is selected.
    this.stale = loading;
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      this.sel = 0;
      this.top = 0;
      if (this.onQuery) {
        this.stale = true;
        this.onQuery(cx);
      }
      cx.notify();
    });
  }

  sections() {
    return this.getSections ? (this.getSections() ?? []) : [];
  }

  visibleRows(colW = this.lastColW) {
    const n = this.sections().length;
    if (this.isWorkbench) {
      const hasRight = n > 0;
      const wide = hasRight && colW >= 520;
      return wide ? 8 : hasRight ? 6 : 9;
    }
    return n >= 3 ? 6 : n > 0 ? 7 : 10;
  }

  // A new list. The selected row stays selected if it's still there (a list that
  // grows while it's read), else the current item's, else the first. An Enter
  // that waited for it picks now (cx).
  setItems(items, { progress = null, grouped = false } = {}, cx = null) {
    const was = this.all[this.sel]?.value;
    const keep = was !== undefined && !this.stale ? items.findIndex((x) => x.value === was) : -1;
    this.stale = false;
    this.all = items;
    this.progress = progress;
    this.grouped = Boolean(grouped);
    this.loading = false;
    if (keep >= 0) this.sel = keep;
    else {
      this.sel = this.query ? 0 : Math.max(0, items.findIndex((x) => (this.isCurrent ? this.isCurrent(x) : x.current)));
      this.top = null;
    }
    follow(this, this.visibleRows());
    if (this.enterWaits && cx) {
      this.enterWaits = false;
      this.choose(null, cx, { via: "enter" });
    }
  }

  // Tab: next rail tab, next scope, else the pick (as Enter).
  tab(cx) {
    const rail = this.getRail?.();
    if (rail?.tabs?.length > 1) {
      const idx = Math.max(0, rail.tabs.findIndex((tab) => tab.id === rail.activeId));
      const next = rail.tabs[(idx + 1) % rail.tabs.length];
      rail.onSelect?.(next.id, cx);
      return;
    }
    if (!this.scopes) return this.choose(null, cx);
    this.scope((this.scopes.index + 1) % this.scopes.labels.length, cx);
  }

  scope(i, cx) {
    if (!this.scopes || i === this.scopes.index || !this.scopes.labels[i]) return;
    this.scopes.index = i;
    this.loading = true;
    this.stale = true;
    this.scopes.onChange(i, cx);
    cx.notify();
  }

  items() {
    if (!this.query || this.onQuery) return this.all;
    return this.all
      .map((x) => ({ x, r: Math.max(rank(x.label, this.query), rank(x.value, this.query), rank(x.detail ?? "", this.query) * 0.5, rank(x.meta ?? "", this.query) * 0.5) }))
      .filter((y) => y.r > 0).sort((a, b) => b.r - a.r).map((y) => y.x);
  }

  move(d) {
    const n = this.items().length;
    if (n) this.sel = (this.sel + d + n) % n;
    follow(this, this.visibleRows());
  }

  wheel(dy) {
    return wheel(this, dy, this.items().length, this.visibleRows(), this.isWorkbench ? ROW_H_WORKBENCH : ROW_H);
  }

  // i: a row (a click on what's shown); null: the selection (Enter), which waits for a list on its way.
  choose(i, cx, { via = i == null ? "enter" : "click" } = {}) {
    if (i == null && this.stale) {
      this.enterWaits = true;
      return;
    }
    const it = this.items()[i ?? this.sel];
    if (it) this.onChoose(it, cx, { via });
  }

  focus() {
    this.input.focus();
  }

  // On their own row under the title, wrapping: an agent's list of scopes has no
  // bound (a model picker has a tab per provider), and the title row keeps the ✕.
  scopeTabs(t) {
    const sc = this.scopes;
    return h_flex().px(4).gap(2).flex_wrap().children(sc.labels.map((l, i) => {
      const on = i === sc.index;
      let el = div().id(`picker-scope-${i}`).px(7).py(1).rounded(5).text_size(11).cursor_pointer()
        .text_color(on ? t.foreground : t.dim).hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.scope(i, cx); });
      if (on) el = el.bg(t.selected);
      return el.child(l);
    }));
  }

  viewWorkbench(t, actions, o = {}) {
    const colW = typeof o.width === "number" && Number.isFinite(o.width) ? o.width : 600;
    this.lastColW = colW;
    const activeSections = this.sections();
    const hasRight = activeSections.length > 0;
    const wide = hasRight && colW >= 520;
    const cardW = wide ? Math.min(colW, 580) : Math.min(colW, 360);
    const rows = this.visibleRows(colW);
    const items = this.items();
    const { start, list } = windowOf(items, this, rows);
    const rail = this.getRail?.() ?? null;
    const railTabs = rail?.tabs ?? [];
    const errorText = this.getError?.() ?? null;
    const footerAction = this.getFooterAction?.() ?? null;
    const total = this.getTotalCount ? this.getTotalCount() : this.all.length;
    const showSearch = total > 4;

    let searchWrap = div().id("picker-input").key_context("HerdrChatMenu");
    for (const a of ["herdrchat_enter", "herdrchat_up", "herdrchat_down", "herdrchat_tab", "herdrchat_escape"]) {
      searchWrap = searchWrap.on_action(a, (_e, cx) => actions(a, cx));
    }
    if (PLATFORM.pasteChords.length) {
      searchWrap = searchWrap.on_action("herdrchat_paste", (_e, cx) => {
        const text = cx.read_from_clipboard();
        if (text) this.input.replace(text);
      });
    }
    searchWrap = searchWrap.child(
      showSearch
        ? div().border_b_1().border_color(alpha(t.border, 0.45)).pb(2)
          .child(Input.new(this.input).h(28).px(8).bg(alpha(t.background, 0)).text_size(12.5))
        : div().h(1).overflow_hidden().opacity(0).child(Input.new(this.input).h(1)),
    );

    const listNodes = [];
    list.forEach((it, k) => {
      const i = start + k;
      if (this.grouped && it.groupTitle && (k === 0 || list[k - 1].groupTitle !== it.groupTitle)) {
        listNodes.push(
          div().id(`pick-group-${it.groupId ?? k}`).px(8).pt(k === 0 ? 2 : 6).pb(2)
            .text_size(11).font_medium().text_color(t.dim).child(it.groupTitle),
        );
      }
      const current = this.isCurrent ? this.isCurrent(it) : Boolean(it.current);
      const fav = Boolean(it.favorite);
      let row = h_flex().id(`pick-${i}`).h(ROW_H_WORKBENCH).px(8).gap(6).items_center().rounded(8).cursor_pointer()
        .tooltip(it.detail || it.label)
        .on_click((_e, cx) => { cx.stop_propagation(); this.choose(i, cx, { via: "click" }); });
      if (i === this.sel) row = row.bg(t.selected);
      else row = row.hover((s) => s.bg(t.hover));
      row = row.child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(it.label))
        .when(Boolean(it.meta), (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(it.meta)))
        .child(div().w(14).flex_none().flex().items_center().justify_center()
          .child(current ? icon("check", 12).text_color(t.foreground) : div()));
      if (this.onToggleFavorite) {
        const starColor = fav ? (t.blocked ?? t.ansi3 ?? t.accent) : t.dim;
        row = row.child(
          div().id(`pick-fav-${i}`).w(22).h(22).flex_none().flex().items_center().justify_center().rounded(11)
            .cursor_pointer().text_color(starColor).opacity(fav ? 1 : 0.35)
            .tooltip(fav ? "Remove favorite" : "Pin to favorites")
            .hover((s) => s.bg(t.hover).opacity(1))
            .on_click((_e, cx) => { cx.stop_propagation(); this.onToggleFavorite(it, cx); this.focus(); })
            .child(icon(fav ? "star-filled" : "star", 12)),
        );
      }
      listNodes.push(row);
    });

    const emptyLabel = this.loading
      ? "Loading…"
      : this.progress
        ? "Reading sessions…"
        : rail?.activeId === "__favorites__" && !this.query
          ? "No favorite models yet — click ☆ to pin."
          : this.query
            ? "Nothing matches"
            : this.empty;

    const middleCol = v_flex().id("picker-models").flex_1().min_w(0).min_h(0).gap(3)
      .on_scroll_wheel((e, cx) => { cx.stop_propagation(); if (this.wheel(e.delta.y / uiScale())) cx.notify(); })
      .child(searchWrap)
      .when(!this.loading && listNodes.length > 0, (e) => e.child(v_flex().gap(1).children(listNodes)))
      .when(this.loading || items.length === 0, (e) => e.child(div().px(8).py(8).text_size(12).text_color(t.dim).child(emptyLabel)))
      .when(!hasRight && Boolean(errorText), (e) => e.child(
        div().id("picker-error").px(8).py(6).rounded(8).bg(alpha(t.ansi1, 0.14)).text_color(t.ansi1).text_size(11.5).child(errorText),
      ));

    const renderSection = (sec) => {
      const header = h_flex().gap(5).items_center().px(2)
        .child(div().text_size(11).font_medium().text_color(t.dim).child(sec.label))
        .when(Boolean(sec.switching), (e) => e.child(icon("spinner", 11).text_color(t.dim)));
      const subHint = sec.hint ? div().px(2).text_size(10.5).text_color(t.dim).child(sec.hint) : null;
      if (sec.layout === "list") {
        const listItems = (sec.options ?? []).map((opt, idx) => {
          const optDisabled = Boolean(sec.disabled || opt.disabled);
          let el = h_flex().id(`${sec.id}-opt-${idx}`).h(26).px(8).gap(6).items_center().rounded(7).text_size(12);
          if (opt.selected) el = el.bg(t.selected).text_color(t.foreground).font_medium();
          else el = el.text_color(t.muted);
          if (optDisabled) el = el.opacity(0.55);
          if (opt.tip) el = el.tooltip(opt.tip);
          if (opt.onSelect) {
            el = el.cursor_pointer()
              .when(!optDisabled, (e) => e.hover((s) => s.bg(t.hover).text_color(t.foreground)))
              .on_click((_e, cx) => { cx.stop_propagation(); opt.onSelect(cx); this.focus(); });
          }
          return el
            .child(div().flex_1().min_w(0).truncate().child(opt.label))
            .when(Boolean(opt.selected), (e) => e.child(icon("check", 11).text_color(t.foreground)));
        });
        return v_flex().id(`picker-section-${sec.id}`).gap(3)
          .child(header)
          .when(Boolean(subHint), (e) => e.child(subHint))
          .child(v_flex().gap(1).children(listItems));
      }
      const segments = (sec.options ?? []).map((opt, idx) => {
        const optDisabled = Boolean(sec.disabled || opt.disabled);
        let el = div().id(`${sec.id}-opt-${idx}`).h(26).px(8).flex().items_center().rounded(7).text_size(11.5);
        if (opt.selected) el = el.bg(t.selected).text_color(t.foreground).font_medium();
        else el = el.text_color(t.muted);
        if (optDisabled) el = el.opacity(0.55);
        if (opt.tip) el = el.tooltip(opt.tip);
        if (opt.onSelect) {
          el = el.cursor_pointer()
            .when(!optDisabled, (e) => e.hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .on_click((_e, cx) => { cx.stop_propagation(); opt.onSelect(cx); this.focus(); });
        }
        return el.child(opt.label);
      });
      return v_flex().id(`picker-section-${sec.id}`).gap(3)
        .child(header)
        .when(Boolean(subHint), (e) => e.child(subHint))
        .child(h_flex().gap(3).flex_wrap().children(segments));
    };

    const renderFooterAction = () => {
      if (!footerAction) return null;
      const sa = footerAction.secondaryAction;
      const act = footerAction.action;
      const buttons = h_flex().gap(6).items_center().justify_end();
      if (sa) {
        buttons.child(
          div().id(sa.id ?? "picker-action-secondary").h(26).px(8).flex().items_center().rounded(7)
            .text_size(11.5).text_color(t.muted).cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); sa.onClick?.(cx); this.focus(); })
            .child(sa.label),
        );
      }
      if (act) {
        const disabled = Boolean(act.disabled);
        let btn = div().id(act.id ?? "picker-action-primary").h(26).px(10).flex().items_center().rounded(7)
          .text_size(11.5).font_medium();
        if (act.primary && !disabled) btn = btn.bg(t.solid ?? t.accent).text_color(t.solid_foreground ?? t.background);
        else btn = btn.bg(alpha(t.hover, 0.7)).text_color(t.muted);
        if (disabled) btn = btn.opacity(0.55);
        else btn = btn.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => { cx.stop_propagation(); act.onClick?.(cx); this.focus(); });
        buttons.child(btn.child(act.label));
      }
      return v_flex().id("picker-footer-action").gap(5).pt(8).border_t_1().border_color(alpha(t.border, 0.5))
        .when(Boolean(footerAction.hint), (e) => e.child(div().text_size(10.5).text_color(t.dim).child(footerAction.hint)))
        .child(buttons);
    };

    const rightPanel = hasRight
      ? (wide
        ? v_flex().id("picker-sections").w(224).flex_none().min_h(0).pl(10).gap(8).border_l_1().border_color(alpha(t.border, 0.5))
        : v_flex().id("picker-sections").pt(8).gap(8).border_t_1().border_color(alpha(t.border, 0.5)))
        .child(v_flex().flex_1().min_h(0).gap(10).overflow_y_scroll().children(activeSections.map(renderSection)))
        .when(Boolean(footerAction), (e) => e.child(renderFooterAction()))
        .when(Boolean(errorText), (e) => e.child(
          div().id("picker-error").px(8).py(6).rounded(8).bg(alpha(t.ansi1, 0.14)).text_color(t.ansi1).text_size(11.5).child(errorText),
        ))
      : null;

    const railCol = railTabs.length > 0
      ? v_flex().id("picker-rail").w(34).flex_none().items_center().gap(2).py(2)
        .border_r_1().border_color(alpha(t.border, 0.45))
        .children(railTabs.flatMap((tab) => {
          const active = tab.id === rail.activeId;
          const nodes = [];
          if (tab.dividerBefore) nodes.push(div().w(16).h(1).mt(2).mb(2).bg(alpha(t.border, 0.7)));
          let btn = div().id(`picker-rail-${tab.id}`).w(28).h(28).flex_none().flex().items_center().justify_center()
            .rounded(9).cursor_pointer().tooltip(tab.label)
            .on_click((_e, cx) => { cx.stop_propagation(); rail.onSelect?.(tab.id, cx); this.focus(); });
          if (active) {
            btn = btn.bg(t.hover).text_color(tab.isFavorite ? (t.blocked ?? t.ansi3 ?? t.accent) : t.foreground);
          } else {
            btn = btn.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground));
          }
          nodes.push(btn.child(renderRailGlyph(tab, t)));
          return nodes;
        }))
      : null;

    const mainRow = h_flex().flex_1().min_w(0).min_h(0).gap(6)
      .when(Boolean(railCol), (e) => e.child(railCol))
      .child(middleCol);
    const body = wide
      ? h_flex().h(344).min_h(0).gap(6).child(mainRow).child(rightPanel)
      : v_flex().gap(6).child(mainRow).when(Boolean(rightPanel), (e) => e.child(rightPanel));
    const more = items.length > rows ? ` · ${start + 1}–${start + list.length} of ${items.length}` : "";
    const keys = `↑↓ choose · Enter pick & close · Click keep open${railTabs.length > 1 ? " · Tab source" : ""} · Esc close`;

    return v_flex().id("picker-card").w(cardW).p(6).gap(4).rounded(14)
      .border_1().border_color(alpha(t.border, 0.7)).bg(t.popover).shadow_md()
      .on_mouse_down_out((_e, cx) => o.onOutside?.(cx))
      .child(h_flex().px(6).pt(1).pb(2).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(this.title))
        .when(Boolean(this.hint), (e) => e.child(div().text_size(11).text_color(t.dim).child(this.hint)))
        .child(div().id("picker-close").flex_none().cursor_pointer().text_color(t.dim)
          .on_click((_e, cx) => { cx.stop_propagation(); actions("herdrchat_escape", cx); }).child(icon("x", 12))))
      .child(body)
      .child(div().px(6).pt(2).text_size(10.5).text_color(t.dim).child(`${items.length}${more} · ${keys}`));
  }

  // actions(a, cx): the view's key handler; o: {onOutside(cx), width?}
  view(t, actions, o = {}) {
    if (this.isWorkbench) return this.viewWorkbench(t, actions, o);
    const activeSections = this.sections();
    const rows = this.visibleRows();
    const items = this.items();
    const { start, list } = windowOf(items, this, rows);
    let wrap = div().id("picker-input").key_context("HerdrChatMenu");
    for (const a of ["herdrchat_enter", "herdrchat_up", "herdrchat_down", "herdrchat_tab", "herdrchat_escape"]) wrap = wrap.on_action(a, (_e, cx) => actions(a, cx));
    // The composer's extra paste keys (composer.js) bind in this context too: the filter takes the clipboard's text.
    if (PLATFORM.pasteChords.length) wrap = wrap.on_action("herdrchat_paste", (_e, cx) => { const text = cx.read_from_clipboard(); if (text) this.input.replace(text); });
    wrap = wrap.child(Input.new(this.input).h(30).px(8).rounded(7).border_1().border_color(t.input).bg(t.background).text_size(12.5));
    const more = items.length > rows ? ` · ${start + 1}–${start + list.length} of ${items.length}` : "";
    const p = this.progress;
    const reading = p ? (p.total ? ` · reading ${p.done}/${p.total}…` : " · reading…") : "";
    const scopeHint = this.scopes ? " · Tab " + this.scopes.labels[(this.scopes.index + 1) % this.scopes.labels.length].toLowerCase() : "";
    const keys = this.stayOpenOnClick
      ? `↑↓ choose · Enter pick & close · Click keep open${scopeHint} · Esc close`
      : `↑↓ choose · Enter pick${scopeHint} · Esc close`;
    const renderSection = (sec) => {
      let header = h_flex().gap(6).items_center()
        .child(div().text_size(11).font_medium().text_color(t.dim).child(sec.label))
        .when(Boolean(sec.switching), (e) => e.child(icon("spinner", 11).text_color(t.dim)))
        .child(div().flex_1().min_w(0))
        .when(Boolean(sec.hint), (e) => e.child(div().text_size(10.5).text_color(t.dim).child(sec.hint)));
      if (sec.secondaryAction) {
        const sa = sec.secondaryAction;
        header = header.child(div().id(sa.id ?? `${sec.id}-secondary`).px(6).py(2).rounded(5).text_size(11).text_color(t.muted)
          .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); sa.onClick?.(cx); this.focus(); })
          .child(sa.label));
      }
      if (sec.action) {
        const act = sec.action;
        const disabled = Boolean(act.disabled);
        let btn = div().id(act.id ?? `${sec.id}-action`).px(8).py(2).rounded(5).text_size(11).font_medium()
          .border_1();
        if (act.primary && !disabled) {
          btn = btn.border_color(t.accent ?? t.solid).bg(t.accent ?? t.solid).text_color(t.solid_foreground ?? t.background);
        } else {
          btn = btn.border_color(alpha(t.border, 0.8)).bg(t.surface).text_color(t.muted);
        }
        if (disabled) btn = btn.opacity(0.55);
        else btn = btn.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => { cx.stop_propagation(); act.onClick?.(cx); this.focus(); });
        header = header.child(btn.child(act.label));
      }
      const pills = (sec.options ?? []).map((opt, idx) => {
        const optDisabled = Boolean(sec.disabled || opt.disabled);
        let el = div().id(`${sec.id}-opt-${idx}`).h(24).px(8).flex().items_center().rounded(6).border_1().text_size(11.5);
        if (opt.selected) {
          el = el.border_color(alpha(t.accent, 0.6)).bg(alpha(t.accent, 0.16)).text_color(t.foreground).font_medium();
        } else {
          el = el.border_color(alpha(t.border, 0.8)).bg(t.surface).text_color(t.muted);
        }
        if (optDisabled) el = el.opacity(0.55);
        if (opt.tip) el = el.tooltip(opt.tip);
        if (opt.onSelect) {
          el = el.cursor_pointer()
            .when(!optDisabled, (e) => e.hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .on_click((_e, cx) => { cx.stop_propagation(); opt.onSelect(cx); this.focus(); });
        }
        return el.child(opt.label);
      });
      return v_flex().id(`picker-section-${sec.id}`).gap(4)
        .child(header)
        .child(h_flex().gap(4).flex_wrap().children(pills));
    };
    return card(t, { id: "picker-card", onWheel: (dy, cx) => { if (this.wheel(dy)) cx.notify(); }, onOutside: o.onOutside }).w_full().gap(4)
      .child(h_flex().px(6).pt(2).gap(8).items_center().child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(this.title))
        .when(Boolean(this.hint), (e) => e.child(div().text_size(11).text_color(t.dim).child(this.hint)))
        .child(div().id("picker-close").flex_none().cursor_pointer().text_color(t.dim).on_click((_e, cx) => { cx.stop_propagation(); actions("herdrchat_escape", cx); }).child(icon("x", 12))))
      .when(Boolean(this.scopes), (e) => e.child(this.scopeTabs(t)))
      .when(activeSections.length > 0, (e) => e.child(
        v_flex().id("picker-sections").gap(6).px(6).py(6).rounded(8)
          .bg(alpha(t.background ?? t.surface, 0.55)).border_1().border_color(alpha(t.border, 0.6))
          .children(activeSections.map(renderSection)),
      ))
      .child(wrap)
      .when(!this.loading, (e) => e.child(v_flex().gap(1).children(list.map((it, k) => {
        const i = start + k;
        const current = this.isCurrent ? this.isCurrent(it) : Boolean(it.current);
        let row = h_flex().id(`pick-${i}`).h(ROW_H).px(8).gap(10).items_center().rounded(6).cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); this.choose(i, cx, { via: "click" }); })
          .child(div().w(12).flex_none().child(current ? icon("check", 12).text_color(t.accent) : div()))
          .child(div().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(it.label))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(it.detail ?? ""))
          .when(Boolean(it.meta), (e) => e.child(div().flex_none().text_size(11.5).text_color(t.dim).child(it.meta)));
        if (i === this.sel) row = row.bg(t.selected);
        return row;
      }))))
      .when(this.loading || items.length === 0, (e) => e.child(div().px(8).py(6).text_size(12).text_color(t.dim).child(this.loading ? "Loading…" : this.progress ? "Reading sessions…" : this.query ? "Nothing matches" : this.empty)))
      .child(div().px(8).text_size(10.5).text_color(t.dim).child(`${items.length}${more}${reading} · ${keys}`));
  }
}
