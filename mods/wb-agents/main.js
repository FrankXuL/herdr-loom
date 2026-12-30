// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Popover, InputState, Input } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, appHome, exec, checking, nextCommand, notify } from "herdr";
import { routeSubagentClick } from "./chat-routing.js";
import { GROUP_ICON, agentOrder, groupMembers, groupParents, memberProviderIcon, orderBySpace } from "./groups.js";
import { contextFor, contextPercent, contextPresentation, contextTerminals, supportedProviderForTerminal } from "./context.js";
import { paneTitle } from "./titles.js";
import { summarizeTasks, windowedTasks, earlierTasks, drawnTaskStatus, currentTask } from "./tasks.js";
import { UNREAD_SHARED, unreadMarks, markUnread, unmark, settleUnread as settleUnreadMarks, attentionList, nextAttention, otherSpaceAttention } from "./unread.js";
import { normalizeScope, queryTerms, matchesTerms, scopeAgents, agentSearchText } from "./filter.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };
const exactTokens = (value) => typeof value === "number" && Number.isFinite(value)
  ? Math.round(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  : "Not reported";

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    this.contextReadings = {};
    this.contextPolling = false;
    this.taskReadings = {};
    this.taskPolling = false;
    this.taskOpen = {};
    this.taskAll = {};
    this.titlesPublished = {};
    this.unreadState = { focus: null };
    this.attentionCycle = {};
    this.query = "";
    this.scope = normalizeScope(localStorage.getItem("agents.scope"));
    this.search = InputState.new({ placeholder: "Filter agents…" });
    this.search.on("change", (_e, cx) => { this.query = this.search.value(); cx.notify(); });
    cx.timer.every(30000, (cx) => cx.notify());
    if (!checking()) {
      this.pollContext(cx);
      cx.timer.every(10000, (cx) => this.pollContext(cx));
      cx.timer.every(4000, (cx) => this.pollTasks(cx));
      cx.timer.every(500, (cx) => this.settleUnread(cx));
      cx.spawn(async (cx) => {
        for (;;) {
          const command = await nextCommand();
          this.command(command, cx);
          cx.notify();
        }
      });
    }
  }

  command(command, cx) {
    if (command === "next-attention") {
      const list = attentionList(agents(), unreadMarks(shared(UNREAD_SHARED)));
      const target = nextAttention(list, focused()?.agent ?? focused()?.terminal, this.attentionCycle);
      if (target) run("agent.focus", { terminal: target.address });
      else notify({ title: "No agents need your attention" });
      cx?.notify?.();
      return;
    }
    if (command === "toggle") {
      const address = focused()?.agent ?? focused()?.terminal;
      const a = agents().find((item) => item.focused) ?? agents().find((item) => item.address === address);
      if (a) this.toggleUnread(a.address, cx);
    }
  }

  toggleUnread(address, cx) {
    const marks = unreadMarks(shared(UNREAD_SHARED));
    if (marks[address]) {
      setShared(UNREAD_SHARED, unmark(marks, address));
    } else {
      const a = agents().find((item) => item.address === address);
      if (a && a.status !== "idle") return;
      const focus = focused();
      const focusedHere = Boolean(a?.focused || (focus?.agent ?? focus?.terminal) === address);
      setShared(UNREAD_SHARED, markUnread(marks, address, { focused: focusedHere }));
    }
    cx?.notify?.();
  }

  settleUnread(cx) {
    if (checking()) return;
    const current = unreadMarks(shared(UNREAD_SHARED));
    const next = settleUnreadMarks(this.unreadState, { marks: current, agents: agents(), terminals: terminals(), focus: focused() });
    if (next !== current) {
      setShared(UNREAD_SHARED, next);
      cx?.notify?.();
    }
  }

  setScope(scope, cx) {
    this.scope = normalizeScope(scope);
    try { localStorage.setItem("agents.scope", this.scope); } catch {}
    cx?.notify?.();
  }

  scopeButton(t, scope, icon, tip, cx) {
    const on = this.scope === scope;
    return div().id(`ag-scope-${scope}`).size(22).flex_none().flex().items_center().justify_center().rounded(7).cursor_pointer()
      .text_color(on ? t.foreground : t.dim)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .tooltip(tip)
      .on_click((_e, e) => { e.stop_propagation(); this.setScope(scope, e); })
      .child(svg(icon).size(13));
  }

  statusButton(t, a, compact, cx) {
    if (a.status !== "idle" && !a.unread) return this.status(t, a, compact);
    const marked = Boolean(a.unread);
    return div().id(`unread-${a.address}`).flex_none().flex().items_center().justify_center().p(2).rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(marked ? "Unread · click to mark read" : "Mark as unread")
      .on_mouse_down("left", (_e, e) => e.stop_propagation())
      .on_click((_e, e) => { e.stop_propagation(); this.toggleUnread(a.address, e); })
      .child(this.status(t, a, compact));
  }

  // Read local supported TUI terminals not already covered by the shared chat store.
  pollContext(cx) {
    if (checking() || this.contextPolling) return;
    const all = contextTerminals(terminals(), shared("quartz.providers.registry"));
    const store = shared("quartz.chat.context") ?? {};
    const skip = [];
    const now = Date.now();
    for (const terminal of all) {
      const reading = contextFor({
        shared: store,
        address: terminal.address,
        chatId: terminal.labels?.["herdr-chat.chat"],
        now,
      });
      if (contextPercent(reading) != null) skip.push(terminal.address);
    }
    if (!all.length || skip.length === all.length) {
      if (Object.keys(this.contextReadings).length) {
        this.contextReadings = {};
        cx.notify();
      }
      return;
    }

    const args = [`${appHome()}/mods/wb-agents/context-tui.mjs`];
    if (skip.length) args.push("--skip", skip.join(","));
    this.contextPolling = true;
    cx.spawn(async (asyncCx) => {
      try {
        const result = await exec("node", args);
        if (result?.code !== 0) return;
        const parsed = JSON.parse(result.stdout ?? "{}");
        const readings = parsed?.readings;
        if (!readings || typeof readings !== "object" || Array.isArray(readings)) return;
        if (JSON.stringify(readings) === JSON.stringify(this.contextReadings)) return;
        this.contextReadings = readings;
        asyncCx.notify();
      } catch {
        // Context is optional; a failed read leaves the last successful snapshot in place.
      } finally {
        this.contextPolling = false;
      }
    });
  }

  // Task lists and reported session titles, read every few seconds for local agents (TUI and
  // native Chat hosts). Separate from context so covered terminals still get their tasks.
  pollTasks(cx) {
    if (checking() || this.taskPolling) return;
    const args = [`${appHome()}/mods/wb-agents/context-tui.mjs`, "--tasks"];
    this.taskPolling = true;
    cx.spawn(async (asyncCx) => {
      try {
        const result = await exec("node", args);
        if (result?.code !== 0) return;
        const parsed = JSON.parse(result.stdout ?? "{}");
        const tasks = parsed?.tasks && typeof parsed.tasks === "object" && !Array.isArray(parsed.tasks) ? parsed.tasks : {};
        const titles = parsed?.titles && typeof parsed.titles === "object" && !Array.isArray(parsed.titles) ? parsed.titles : {};
        let changed = false;
        if (JSON.stringify(tasks) !== JSON.stringify(this.taskReadings)) { this.taskReadings = tasks; changed = true; }
        if (JSON.stringify(titles) !== JSON.stringify(this.titlesPublished)) {
          this.titlesPublished = titles;
          setShared("wb.titles", titles);
        }
        if (changed) asyncCx.notify();
      } catch {
        // Task lists are optional; a failed read keeps the last snapshot.
      } finally {
        this.taskPolling = false;
      }
    });
  }

  contextForTerminal(terminal, contextStore) {
    if (!terminal?.address) return null;
    return contextFor({
      shared: contextStore,
      tui: supportedProviderForTerminal(terminal, shared("quartz.providers.registry")) ? this.contextReadings : {},
      address: terminal.address,
      chatId: terminal.labels?.["herdr-chat.chat"],
    });
  }

  contextMeter(t, reading, id, indent) {
    const { percent, level, tooltip } = contextPresentation(reading);
    const rate = typeof reading?.rate === "number" && Number.isFinite(reading.rate) ? reading.rate : null;
    const rateLabel = rate == null ? null : `${reading.rateEstimated === true ? "~" : ""}${Math.round(rate)}/s`;
    const showRate = rateLabel != null && (percent == null || reading?.streaming === true);
    const cachePct = typeof reading?.cacheHitPct === "number" && Number.isFinite(reading.cacheHitPct) ? reading.cacheHitPct : null;
    const cacheStatus = reading?.cacheUsageStatus ?? (cachePct == null ? null : "available");
    const cacheLabel = cachePct != null ? `Cache ${Math.round(cachePct)}%`
      : cacheStatus === "no_input" ? "Cache —"
        : cacheStatus === "unknown" || cacheStatus === "not_provided" ? "Cache unknown" : null;
    if (percent == null && !rateLabel && reading?.streaming !== true && cacheLabel == null) return null;
    const color = level === "high" ? t.blocked : level === "warn" ? t.working : t.dim;
    let meter = h_flex()
      .id(id)
      .w_full()
      .h(cacheLabel ? 14 : 8)
      .flex_none()
      .pl(indent)
      .gap(6)
      .items_center()
      .tooltip(tooltip)
      .when(percent != null, (el) => el.child(div().flex_1().min_w(0).h(3).rounded(2).overflow_hidden().bg(t.border)
        .child(div().h_full().rounded(2).w(`${percent}%`).bg(color))))
      .when(percent == null, (el) => el.child(div().flex_1().min_w(0)))
      .child(div().w(showRate ? 42 : 28).h(8).flex_none().text_right().text_size(9).text_color(color)
        .child(showRate ? rateLabel : percent == null ? "live" : `${Math.floor(percent)}%`));
    if (cacheLabel == null) return meter;
    const button = h_flex().id(`${id}-cache-rate`).h(14).px(4).gap(3).items_center().rounded(4)
      .cursor_pointer().text_size(9).text_color(t.dim).hover((element) => element.bg(t.border))
      .tooltip(`${tooltip} · click for cache counts and range`)
      .child(cacheLabel);
    const panel = v_flex().p(9).gap(5).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md()
      .child(div().text_size(12).font_medium().text_color(t.foreground).child("Cache hit rate"))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Context used"))
        .child(div().text_color(t.foreground).child(reading?.used == null ? "Not reported" : `${exactTokens(reading.used)} tokens`)))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Remaining"))
        .child(div().text_color(t.foreground).child(reading?.used == null || reading?.window == null ? "Not reported" : `${exactTokens(Math.max(0, reading.window - reading.used))} tokens`)))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Context limit"))
        .child(div().text_color(t.foreground).child(reading?.window == null ? "Not reported" : `${exactTokens(reading.window)} tokens`)))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Context scope"))
        .child(div().text_color(t.foreground).child("Current Agent session")))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Rate"))
        .child(div().text_color(t.foreground).child(cachePct == null ? cacheStatus === "no_input" ? "Unavailable · no input" : cacheStatus === "unknown" || cacheStatus === "not_provided" ? "Unknown" : "Not reported" : `${Math.round(cachePct)}%`)))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Cache read"))
        .child(div().text_color(t.foreground).child(`${exactTokens(reading?.cacheReadTokens)} tokens`)))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Effective input"))
        .child(div().text_color(t.foreground).child(`${exactTokens(reading?.effectiveInputTokens)} tokens`)))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Cache write"))
        .child(div().text_color(t.foreground).child(`${exactTokens(reading?.cacheWriteTokens)} tokens`)))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Range"))
        .child(div().text_color(t.foreground).child(reading?.cacheScope ?? "Not reported")))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Context source"))
        .child(div().text_color(t.foreground).child(reading?.contextSource ?? (reading?.cacheSource === "Provider Runtime telemetry" ? "Provider Runtime usage" : "Agent session transcript"))))
      .child(h_flex().gap(12).justify_between().text_size(11).child(div().text_color(t.dim).child("Cache source"))
        .child(div().text_color(t.foreground).child(reading?.cacheSource ?? "Agent session transcript")));
    return meter.child(Popover.new(`agent-cache-${id}`).anchor("bottom_right")
      .open(this.contextCachePopover === id)
      .on_open_change((open, cx) => { this.contextCachePopover = open ? id : null; cx.notify(); })
      .trigger(button)
      .content(panel));
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  openSubagent(addr) {
    const terminal = terminals().find((t) => t.address === addr);
    if (!terminal) return this.peek(addr);
    // A promoted Delegated Session's own tab comes first: its view publishes
    // where it is, and a click there focuses it instead of opening Peek.
    const chat = terminal.labels?.["herdr-chat.chat"];
    const published = chat ? shared("quartz.chat.promotedTabs")?.[chat] ?? null : null;
    const promoted = published && panes().some((p) => p.pane === published.pane) ? published : null;
    // The selected layout opts in; a chat label alone doesn't imply the mod is installed.
    const action = routeSubagentClick(terminal, props()?.quartzChat === true, this.listed.has(addr), promoted);
    if (action.kind === "focusTab") {
      run("overlay.close", { id: "terminal-peek" });
      if (this.shownChat) closeOverlay(this.shownChat);
      this.shownChat = null;
      run("tab.select", { id: action.tab });
      run("pane.focus", { pane: action.pane });
    } else if (action.kind === "chat") {
      run("overlay.close", { id: "terminal-peek" });
      if (this.shownChat) closeOverlay(this.shownChat);
      this.shownChat = openOverlay(action.overlay);
    } else if (action.kind === "focus") run("pane.focus", { terminal: action.terminal });
    else this.peek(action.terminal);
  }

  // A Group Chat's virtual parent row: focus the pane the group lives in, its tab first, so a row
  // in the Priority view reaches a group whose tab is not the one on screen.
  openGroup(parent) {
    if (!parent?.pane) return;
    if (parent.tab) run("tab.select", { id: parent.tab });
    run("pane.focus", { pane: parent.pane });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact, contextStore) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    // A Group Member's program is the chat host: the row shows the agent it is,
    // not its host, and tints the glyph only when its provider record opts in.
    const member = k.labels?.["herdr-chat.group"];
    const provider = k.labels?.["herdr-chat.provider"];
    const providerRegistry = shared("quartz.providers.registry");
    const pic = icon(k.program, 14, t.foreground)
      ?? (member ? icon(memberProviderIcon(provider, providerRegistry), 14, t.foreground) : null);
    const on = k.address === shown;
    const context = this.contextForTerminal(k, contextStore);
    const meter = this.contextMeter(t, context, `sub-context-${k.address}`, s.lines.length * 13 + (pic ? 22 : 0));
    const row = v_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(meter ? 38 : 26)
      .flex_none()
      .gap(0)
      .items_center()
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => {
        this.openSubagent(k.address);
      })
      .child(h_flex().w_full().h(26).flex_none().gap(0).items_center().text_size(12.5)
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.labels?.["herdr-chat.session-label"] || k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact)))
      .when(Boolean(meter), el => el.child(meter));
    return row;
  }

  isTasksOpen(a, tasks) {
    return Boolean(tasks?.length) && Boolean(this.taskOpen[a.address] ?? (a.focused || a.status === "blocked"));
  }

  taskChip(t, a, tasks, cx) {
    if (!tasks?.length) return null;
    const sum = summarizeTasks(tasks);
    const open = this.isTasksOpen(a, tasks);
    return h_flex().id(`tasks-chip-${a.address}`).h(18).px(3).gap(2).rounded(4).flex_none().items_center()
      .text_size(11).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(`${sum.done} of ${sum.total} tasks done. Click to ${open ? "fold" : "show"} them.`)
      .on_mouse_down("left", (_e, e) => e.stop_propagation())
      .on_click((_e, e) => {
        e.stop_propagation();
        this.taskOpen[a.address] = !open;
        e.notify();
      })
      .when(sum.allDone, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(10).flex_none().text_color(t.ansi2)))
      .child(`${sum.done}/${sum.total}`)
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none());
  }

  taskGlyph(t, status) {
    const slot = h_flex().w(12).flex_none().items_center().justify_center();
    if (status === "done") return slot.child(svg("mods/workspace-chrome/check.svg").size(10).flex_none().text_color(t.ansi2));
    if (status === "active") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(10).flex_none().text_color(t.working).spin(900));
    if (status === "blocked") return slot.child(div().size(7).flex_none().rounded(2).bg(t.blocked));
    if (status === "stopped") return slot.child(svg("mods/wb-explorer/icons/x.svg").size(10).flex_none().text_color(t.muted));
    return slot.child(div().size(8).flex_none().rounded(2).border_1().border_color(t.dim));
  }

  // The task rows under an agent row: the whole list for the agent in view and one that
  // blocks, one line for what another working agent is on, and a count-only chip otherwise.
  taskRows(t, a, tasks, indent, cx) {
    if (!tasks?.length) return { nodes: [], height: 0 };
    const open = this.isTasksOpen(a, tasks);
    const line = (x) => {
      const st = drawnTaskStatus(x.status, a.status);
      return h_flex().h(22).gap(7).pr(8).flex_none().items_center().text_size(12)
        .child(this.taskGlyph(t, st))
        .child(div().flex_1().min_w(0).truncate()
          .text_color(st === "done" ? t.dim : st === "pending" || st === "stopped" ? t.muted : t.foreground)
          .when(st === "done", (el) => el.line_through())
          .child(x.text));
    };
    const more = (id, text, tip, toggleAll = false) => h_flex().id(`tasks-${id}-${a.address}`).h(22).gap(7).pr(8).flex_none().items_center()
      .text_size(12).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, e) => e.stop_propagation())
      .on_click((_e, e) => {
        e.stop_propagation();
        if (toggleAll) this.taskAll[a.address] = !this.taskAll[a.address];
        else this.taskOpen[a.address] = true;
        e.notify();
      })
      .child(div().w(12).flex_none())
      .child(text);
    if (!open) {
      const now = currentTask(tasks);
      if (!now || a.status === "idle" || a.status === "done") return { nodes: [], height: 0 };
      return {
        height: 20,
        nodes: [h_flex().id(`tasks-now-${a.address}`).h(20).flex_none().pl(indent).pr(8).gap(6).items_center().text_size(11.5).text_color(t.muted)
          .child(this.taskGlyph(t, drawnTaskStatus(now.status, a.status)))
          .child(div().flex_1().min_w(0).truncate().child(now.text))],
      };
    }
    const view = windowedTasks(tasks, Boolean(this.taskAll[a.address]));
    const folded = earlierTasks(tasks.slice(0, view.earlier));
    const lines = [];
    if (view.earlier > 0) lines.push(more("earlier", folded.text, folded.tip, true));
    for (const task of view.shown) lines.push(line(task));
    if (view.more > 0) lines.push(more("more", `${view.more} more`, null, true));
    if (this.taskAll[a.address] && tasks.length > 8) lines.push(more("less", "Show less", null, true));
    return {
      height: lines.length * 22 + 4,
      nodes: [v_flex().id(`tasks-${a.address}`).flex_none().pl(indent).pb(4).border_l(1).border_color(t.border).children(lines)],
    };
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(7).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(7).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = sortOf();
    const unread = unreadMarks(shared(UNREAD_SHARED));
    const rawAgents = agents();
    let list = rawAgents.map((a) => (a.status === "idle" && unread[a.address] ? { ...a, status: "done", unread: true } : a));
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    const allPanes = panes();
    const terminalsByAddress = new Map(all.map((terminal) => [terminal.address, terminal]));
    const contextStore = shared("quartz.chat.context") ?? {};
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    // Every open Group Chat is a parent row of its own (spec #34 2D-3): not an agent, always shown
    // while its pane lives, so a live group is never invisible, even with no member warm.
    list = [...list, ...groupParents(shared("quartz.chat.groups"), allPanes, spaces())];
    const activeSpace = spaces().find((s) => s.active) ?? null;
    list = scopeAgents(list, this.scope, activeSpace?.id ?? null);
    const otherSpaces = this.scope === "space" ? otherSpaceAttention(rawAgents, unread, activeSpace?.id ?? null) : { need: 0, done: 0 };

    // A row reads "task \u00b7 space" in Priority and "detail" under its space header: the detail is
    // a tab someone named or the agent's own title, never an automatic tab number unless two rows
    // would otherwise read the same.
    const leads = leadPanes(allPanes);
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const knownTitles = shared("wb.titles") ?? {};
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? paneTitle(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab), knownTitles) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }
    const machineOf = (a) => (a.address.includes("/") ? a.address.split("/")[0] : null);
    const terms = queryTerms(this.query);
    if (terms.length) {
      const hit = (a, text) => matchesTerms(agentSearchText({ agent: a, label: text, machine: machineOf(a), status: a.status }), terms);
      list = list.filter((a) => {
        if (a.group) return matchesTerms(`${a.title ?? ""} ${a.space_name ?? ""}`, terms);
        if (hit(a, label(a))) return true;
        return this.tree(all, a.address).some((s) => hit(
          s.t,
          s.t.labels?.["herdr-chat.session-label"] || s.t.name || s.t.template || "",
        ));
      });
    }
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    // The grouped view follows the person's space order; neighbours then make a
    // group below, in that same order.
    else list = orderBySpace(list, spaces());
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    // The core numbers terminals: a group id means nothing there, so only agents are handed over —
    // the sidebar's own numbering below still counts the groups.
    setAgentOrder(agentOrder(list));

    // A Group Chat's children are its live warm unpromoted members, not a terminal tree: each is
    // one `provider #N` with its own status and context bar, and clicking it opens its Peek.
    const groupKids = (a, i) => {
      const members = collapsed ? [] : groupMembers(a.address, all).map((terminal) => ({ t: terminal, lines: [] }));
      const head = groupRow(a, i, members);
      if (collapsed || this.folded.has(a.address)) return [head];
      return [head, ...members.map((s) => this.subRow(t, s, shown, byPriority, contextStore))];
    };

    const withKids = (a, i) => {
      if (a.group) return groupKids(a, i);
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority, contextStore))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A Group Chat's virtual parent row: the group glyph, its title, its aggregated urgency and the
    // fold for its members. It is not an agent, so it has no Pin (v1), no turn duration and no tree.
    const groupRow = (a, i, members) => {
      const idle = a.status === "idle";
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(9)
          .flex_none()
          .items_center()
          .gap(4)
          .when(a.pane === focused()?.pane, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.openGroup(a))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(t.muted).child(String(i + 1)))
          .child(div().flex_none().px(2).child(svg(GROUP_ICON).size(12).text_color(t.muted)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const top = h_flex()
        .w_full()
        .h(30)
        .flex_none()
        .items_center()
        .gap(9)
        .child(div().id(`agent-fold-${a.address}`)
          .when(members.length > 0, (el) => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(svg(GROUP_ICON).size(16).flex_none().text_color(t.muted)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(200).truncate().text_color(idle ? t.muted : t.foreground).child(a.title))
          // Under a space header the space goes without saying: only Priority names it.
          .when(byPriority && Boolean(a.space_name), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${a.space_name}`))))
        .when(members.length > 0, (el) => el.child(fold(a, members)))
        .child(this.status(t, a, byPriority));
      return v_flex()
        .id(`ag-${a.address}`)
        .mx(4)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(10)
        .items_center()
        .gap(0)
        .when(a.pane === focused()?.pane, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.openGroup(a))
        .child(top);
    };

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(9)
          .flex_none()
          .items_center()
          .gap(4)
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.statusButton(t, a, true, cx)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(8)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const taskName = more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      const name = taskName;
      const context = this.contextForTerminal(terminalsByAddress.get(a.address) ?? a, contextStore);
      const meter = this.contextMeter(t, context, `context-${a.address}`, pic ? 25 : 0);
      const tasks = this.taskReadings[a.address] ?? null;
      const taskBlock = this.taskRows(t, a, tasks, pic ? 25 : 0, cx);
      const top = h_flex()
        .w_full()
        .h(30)
        .flex_none()
        .items_center()
        .gap(9)
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(full && Boolean(a.space_name) ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(a.space_name), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${a.space_name}`))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .when(Boolean(tasks?.length), el => el.child(this.taskChip(t, a, tasks, cx)))
        .child(this.statusButton(t, a, byPriority && !isPinned, cx));
      return v_flex()
        .id(`ag-${a.address}`)
        .mx(4)
        .px(8)
        .h((meter ? 38 : 30) + taskBlock.height)
        .flex_none()
        .rounded(10)
        .items_center()
        .gap(0)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .child(top)
        .when(taskBlock.nodes.length > 0, (el) => el.children(taskBlock.nodes))
        .when(Boolean(meter), el => el.child(meter));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .mx(4)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .rounded(10)
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(v_flex().flex_none()
          .child(h_flex().px(14).h(34).pt(12).pb(4).flex_none().items_center().justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .child(h_flex().gap(2).items_center()
              .child(this.scopeButton(t, "all", "mods/workspace-chrome/layers.svg", "Agents in all spaces", cx))
              .child(this.scopeButton(t, "space", "mods/wb-explorer/icons/folder-open.svg", "Agents in this space only", cx))
              .child(div().id("ag-sort").size(22).flex_none().flex().items_center().justify_center().rounded(7).text_size(11)
                .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "wb-agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)))))
          .child(h_flex().id("agents-search").mx(8).mb(6).h(26).px(8).gap(6).flex_none().items_center().rounded(8).bg(t.raised)
            .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
            .child(Input.new(this.search).flex_1().min_w(0).h_full().text_size(11.5).text_color(t.foreground))
            .when(Boolean(this.query), (x) => x.child(div().id("agents-search-clear").size(16).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
              .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, e) => { e.stop_propagation(); this.search.set_value(""); this.query = ""; e.notify(); })
              .child(svg("mods/pane/close.svg").size(10)))))
          .when(otherSpaces.need > 0 || otherSpaces.done > 0, (x) => x.child(
            h_flex().id("agents-other-spaces").mx(8).mb(6).h(22).px(8).gap(8).flex_none().items_center().rounded(7).bg(t.raised).cursor_pointer()
              .hover((s) => s.bg(t.hover)).tooltip("Show agents in all spaces")
              .on_click((_e, e) => { e.stop_propagation(); this.setScope("all", e); })
              .when(otherSpaces.need > 0, (c) => c.child(div().text_size(10.5).text_color(t.blocked).child(`● ${otherSpaces.need} need you`)))
              .when(otherSpaces.done > 0, (c) => c.child(div().text_size(10.5).text_color(t.done).child(`● ${otherSpaces.done} done`)))))
        ),
      )
      .when(list.length === 0 && !collapsed, (el) => {
        const message = this.query.trim()
          ? "No agents match this filter."
          : this.scope === "space"
            ? "No agents in this space."
            : "No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.";
        return el.child(div().px(12).text_size(12).text_color(t.dim).child(message));
      })
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
