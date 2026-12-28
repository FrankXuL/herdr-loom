// What sits around the composer (visual-v2.md §1, §4): the footer row's
// controls (model and thinking chips, the context meter, extension status
// chips with their "+N" popover), the widget trays, the queue
// lanes, the plan strip, and the empty state's title.
// Extension-agnostic: statuses and widgets are shown by key, as sent.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Popover } from "gpui-base";
import { MOD, alpha, count, icon, money, providerIcon, spans, spansText, unwrapHc } from "./util.js";
import { withKey } from "./shortcuts.js";
import { planProgress, planSteps } from "./cards.js";
import { GROUP_TITLE, MEMBER_WORD, byRecentActivity } from "./group-rules.js";

const STATUS_MAX = 28;
const STATUS_W = (text) => Math.min(STATUS_MAX, [...text].length) * 6.3 + 18;

function ring(pct, t) {
  const p = Math.max(0, Math.min(100, Math.round((pct ?? 0) / 5) * 5));
  const color = pct >= 85 ? t.ansi1 : pct > 75 ? t.blocked : t.muted;
  return svg(`mods/${MOD}/icons/ring/${p}.svg`).size(14).flex_none().text_color(color);
}

function chipEl(id, t, { tip, onClick, active = false, accent = false } = {}) {
  const accentColor = t.accent ?? t.foreground;
  let el = h_flex().id(id).h(28).px(8).gap(5).items_center().rounded(9).text_size(12).flex_none();
  if (active && accent) el = el.bg(alpha(accentColor, 0.12)).text_color(accentColor);
  else if (active) el = el.bg(t.hover).text_color(t.foreground);
  else el = el.text_color(t.muted);
  if (onClick) el = el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick);
  if (tip) el = el.tooltip(tip);
  return el;
}

function surface(t) {
  return v_flex().p(4).gap(1).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_md();
}

function formatCount(value) {
  const text = String(Math.round(value));
  return text.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function metricRow(label, value, t, id = null) {
  let row = h_flex().gap(12).items_center().justify_between().text_size(11.5)
    .child(div().text_color(t.dim).child(label))
    .child(div().text_color(t.foreground).child(value));
  return id ? row.id(id) : row;
}

function contextSources(v, sent = v.contextSourceSnapshot?.()) {
  if (!sent || sent.status === "queued") return sent?.status === "queued" ? [{
    key: "context-source-queued",
    label: "Current request",
    detail: "Queued · not started",
    source: null,
    expandable: false,
  }] : [];
  const sources = [{
    key: "context-source-prompt",
    label: "User input",
    detail: "Sent in this execution",
    text: String(sent.text ?? ""),
    source: sent.itemId ? { kind: "row", rowId: sent.itemId } : null,
    expandable: true,
  }];
  const quoteRowId = (quote) => {
    const id = String(quote?.id ?? "");
    return id.startsWith("reply:") ? id.slice("reply:".length)
      : id.startsWith("run:") ? `reply-${id.slice("run:".length)}` : null;
  };
  const quotes = sent.quotes ?? [];
  if (quotes.length === 1) {
    const quote = quotes[0];
    const rowId = quoteRowId(quote);
    sources.push({
      key: "context-source-quotes",
      label: "Quote Chips",
      detail: `${quote?.source ?? "Source"} · ${quote?.label ?? "quoted content"}`,
      text: `${quote?.source ?? "Source"} · ${quote?.label ?? "quoted content"}\n${quote?.text ?? ""}`,
      source: rowId ? { kind: "row", rowId } : null,
      expandable: true,
    });
  } else {
    quotes.forEach((quote, index) => {
      const rowId = quoteRowId(quote);
      sources.push({
        key: `context-source-quote-${index + 1}`,
        label: `Quote Chip ${index + 1}`,
        detail: `${quote?.source ?? "Source"} · ${quote?.label ?? "quoted content"}`,
        text: `${quote?.source ?? "Source"} · ${quote?.label ?? "quoted content"}\n${quote?.text ?? ""}`,
        source: rowId ? { kind: "row", rowId } : null,
        expandable: true,
      });
    });
  }
  const imagePaths = (sent.images ?? []).map((image) => typeof image === "string" ? image : image?.path)
    .filter((path) => typeof path === "string" && path)
    .map((path) => ({ path, file: path.split(/[\\/]/).at(-1) || path }));
  if (imagePaths.length === 1) {
    const image = imagePaths[0];
    sources.push({
      key: "context-source-files",
      label: "Explicit attachment",
      detail: image.file,
      text: image.path,
      source: { kind: "file", path: image.path },
      expandable: false,
    });
  } else {
    imagePaths.forEach((image, index) => sources.push({
      key: `context-source-file-${index + 1}`,
      label: `Attachment ${index + 1}`,
      detail: image.file,
      text: image.path,
      source: { kind: "file", path: image.path },
      expandable: false,
    }));
  }
  const tools = sent.tools ?? [];
  const toolRowId = (tool) => v.groupMode
    ? (sent.itemId ? `reply-${sent.itemId}` : null)
    : (typeof tool?.id === "string" ? tool.id : null);
  const toolName = (tool) => tool?.title ?? tool?.name ?? tool?.tool?.name ?? tool?.tool ?? "Tool";
  if (tools.length === 1) {
    const tool = tools[0];
    const rowId = toolRowId(tool);
    sources.push({
      key: "context-source-tools",
      label: "Tool result",
      detail: `1 completed · ${toolName(tool)}`,
      source: rowId ? { kind: "row", rowId } : null,
      expandable: false,
    });
  } else {
    tools.forEach((tool, index) => {
      const rowId = toolRowId(tool);
      sources.push({
        key: `context-source-tool-${index + 1}`,
        label: "Tool result",
        detail: toolName(tool),
        source: rowId ? { kind: "row", rowId } : null,
        expandable: false,
      });
    });
  }
  if (sent.pendingToolCount > 0) sources.push({
    key: "context-source-pending-tools",
    label: "Tool activity",
    detail: `${sent.pendingToolCount} running · results not available yet`,
    source: null,
    expandable: false,
  });
  else if (!tools.length) sources.push({
    key: "context-source-tools-empty",
    label: "Tool results",
    detail: "No completed tool results recorded",
    source: null,
    expandable: false,
  });
  return sources;
}

function contextSourceRow(v, t, source) {
  const expanded = source.expandable && v.contextSourceExpanded?.(source.key);
  const act = (_event, cx) => {
    if (source.source) v.openContextSource?.(source.source, cx);
    else if (source.expandable) v.toggleContextSource?.(source.key, cx);
  };
  const clickable = Boolean(source.source || source.expandable);
  let row = h_flex().id(source.key).gap(12).px(6).py(4).rounded(5).items_center().justify_between()
    .text_size(11.5).text_color(t.foreground)
    .child(div().child(source.label))
    .child(div().max_w(190).truncate().text_color(t.dim).child(source.detail));
  if (clickable) row = row.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(act);
  return v_flex().gap(2).child(row)
    .when(Boolean(expanded), (element) => element.child(div().id(`${source.key}-preview`).px(6).text_size(11).text_color(t.dim)
      .child(String(source.text ?? "").length > 400 ? `${String(source.text).slice(0, 400)}…` : String(source.text ?? ""))));
}

function contextDetails(v, t, { member = null, sourceSnapshot } = {}) {
  const state = member ? { model: member.modelInfo ?? (typeof member.model === "object" ? member.model : { name: member.model }), usage: member.usage, telemetry: member.telemetry }
    : v.groupMode ? {} : v.store.state;
  const usage = state.usage ?? {};
  const telemetry = state.telemetry ?? {};
  const contextCap = state.capabilities?.contextWindow ?? null;
  const candidates = [usage.contextWindow, state.model?.contextWindow, contextCap?.current];
  const window = candidates.find((value) => typeof value === "number" && Number.isFinite(value)) ?? null;
  const used = typeof usage.contextTokens === "number" && Number.isFinite(usage.contextTokens) ? usage.contextTokens : null;
  const percent = typeof usage.percent === "number" && Number.isFinite(usage.percent)
    ? Math.max(0, Math.min(100, usage.percent))
    : used != null && window > 0 ? Math.max(0, Math.min(100, used / window * 100)) : null;
  const remaining = used != null && window != null ? Math.max(0, window - used) : null;
  const contextSource = typeof usage.contextTokens === "number" || typeof usage.percent === "number"
    ? "Provider Runtime usage"
    : typeof usage.contextWindow === "number" ? "Provider Runtime context limit"
      : typeof state.model?.contextWindow === "number" ? "Model metadata"
        : window != null ? "Provider Runtime option" : "Not reported";
  const rate = typeof telemetry.rate === "number" && Number.isFinite(telemetry.rate) ? telemetry.rate : null;
  const cachePct = typeof telemetry.cacheHitPct === "number" && Number.isFinite(telemetry.cacheHitPct)
    ? telemetry.cacheHitPct : null;
  const cacheStatus = telemetry.cacheUsageStatus
    ?? (cachePct != null ? "available" : "unknown");
  const cacheLabel = cachePct != null ? `${Math.round(cachePct)}%`
    : cacheStatus === "no_input" ? "Unavailable · no input" : "Unknown";
  const row = (label, value, id) => metricRow(label, value, t, id);
  const sent = sourceSnapshot === undefined ? v.contextSourceSnapshot?.(member?.id) : sourceSnapshot;
  const sources = contextSources(v, sent);
  const usageLabel = `${used == null ? "Not reported" : `${formatCount(used)} tokens`}${window == null ? "" : ` / ${formatCount(window)} tokens`}${percent == null ? "" : ` · ${Math.floor(percent)}% used`}`;
  const cacheInputs = `${typeof telemetry.cacheReadTokens === "number" ? formatCount(telemetry.cacheReadTokens) : "Not reported"} / ${typeof telemetry.effectiveInputTokens === "number" ? formatCount(telemetry.effectiveInputTokens) : "Not reported"} tokens`;
  let panel = surface(t).id("context-details").p(10).gap(7).max_w(340).max_h(380).overflow_y_scroll()
    .child(h_flex().items_center().justify_between().child(div().text_size(13).font_medium().text_color(t.foreground)
      .child(member ? `${member.label} · context details` : "Context details")))
    .child(row("Model", state.model?.name ?? state.model?.id ?? "Not reported"))
    .child(row("Context used", usageLabel))
    .child(row("Remaining", remaining == null ? "Not reported" : `${formatCount(remaining)} tokens`))
    .child(row("Context scope", member ? `${member.label} · Provider Runtime session` : "Current Provider Runtime session"))
    .child(row("Context usage source", contextSource))
    .child(row("Output speed", rate == null ? "Not reported" : `${telemetry.rateEstimated === true ? "~" : ""}${Math.round(rate)} tok/s`))
    .child(div().h(1).my(2).bg(t.border))
    .child(div().text_size(12).font_medium().text_color(t.foreground).child("Cache hit rate"))
    .child(row("Rate", cacheLabel))
    .child(row("Cache read / effective input", cacheInputs))
    .child(row("Cache write", typeof telemetry.cacheWriteTokens === "number" ? `${formatCount(telemetry.cacheWriteTokens)} tokens` : "Not reported"))
    .child(row("Range / source", `${telemetry.cacheScope ?? (cachePct != null ? "This execution" : "Not reported")} · ${telemetry.cacheSource ?? "Provider Runtime telemetry"}`))
    .child(div().h(1).my(2).bg(t.border))
    .child(div().text_size(12).font_medium().text_color(t.foreground).child("Sources in this execution"));
  if (sources.length) {
    for (const source of sources) panel = panel.child(contextSourceRow(v, t, source));
  } else {
    panel = panel.child(div().text_size(11.5).text_color(t.dim).child("Confirmed input sources are not available for this execution."));
  }
  if ((contextCap?.options?.length ?? 0) > 1) {
    panel = panel.child(div().id("context-detail-switch").cursor_pointer().px(6).py(4).rounded(5).text_size(11.5)
      .text_color(t.accent ?? t.foreground).hover((s) => s.bg(t.hover))
      .on_click((_event, cx) => v.control("chip:context", cx)).child("Change context window ›"));
  }
  panel = panel.child(div().text_size(10.5).text_color(t.dim)
    .child("Source records do not describe what the model still retains."));
  return panel;
}

// The composer footer's controls, left to right. `v` is the view (main.js).
// `width`: the room left of the send button. Narrow columns get narrower
// chips, never an overlap with the button (the row also clips):
//   xs (< 200 px, a ~240 px column): icons only (labels in the tooltips), every status in "+N";
//   sm (< 300 px): the model's short name, the level, a mode icon, no chevrons, every status in "+N";
//   md (< 520 px): shorter names, no cost; statuses as they fit;  full: everything.
export function footerTier(width) {
  return width < 200 ? "xs" : width < 300 ? "sm" : width < 520 ? "md" : "full";
}

export function footerControls(v, t, { width }) {
  const s = v.store.state;
  const caps = s.capabilities ?? null; // what this agent can do (null until the host says)
  const tier = footerTier(width);
  v.footerTier = tier;
  const drawn = []; // the chips drawn, by name (the dump: footerChips)
  const tiny = tier === "xs";
  const left = [];
  const name = s.model?.name ?? s.model?.id ?? "Model";
  const provider = v.providerId();
  const small = tiny || tier === "sm";
  const chevron = () => (small ? div() : icon("chevron-down", 11).text_color(t.dim));
  const orchestratorCap = caps?.orchestrator ?? null;
  const orchestratorActive = Boolean(orchestratorCap?.active);
  const orchestratorLabel = orchestratorActive ? String(orchestratorCap?.label ?? "") : "";
  const thinkingChip = !orchestratorActive && caps?.thinkingLevels?.length > 0;
  const level = s.thinking ?? "default";
  const serviceTiers = caps?.serviceTiers ?? [];
  const selectedServiceTier = serviceTiers.find((x) => x.id === s.serviceTier && x.id !== "default") ?? null;
  const runtimeCap = caps?.providerRuntime ?? null;
  const runtimeLabel = runtimeCap?.label ?? runtimeCap?.current ?? null;
  const runtimeSelectable = (runtimeCap?.options?.length ?? 0) > 1;
  const contextCap = caps?.contextWindow ?? null;
  const u = s.usage;
  const capWin = typeof contextCap?.current === "number" && Number.isFinite(contextCap.current) ? contextCap.current : null;
  const rawWin = u?.contextWindow ?? s.model?.contextWindow ?? capWin;
  const win = typeof rawWin === "number" && Number.isFinite(rawWin) ? rawWin : null;
  // Only a provider that publishes selectable context windows (MyFlicker 2.x)
  // labels the model pill with the window size.
  const windowLabel = contextCap && win != null ? (contextCap.label ?? formatWindow(win)) : null;
  const windowSelectable = (contextCap?.options?.length ?? 0) > 1;
  const modelSwitching = ["orchestrator", "contextWindow", "providerRuntime"].includes(v.switchingControl?.kind);
  const modelLabel = small
    ? shortModel(name)
    : orchestratorActive && orchestratorLabel
      ? "Orchestrator"
      : name;
  const modelMaxW = tier === "sm" ? 110 : tier === "md" ? 200 : 280;
  const summary = [];
  if (!small) {
    if (orchestratorActive && orchestratorLabel) {
      summary.push({
        text: tier === "md" ? shortOrchestratorLabel(orchestratorLabel) : orchestratorLabel,
        maxW: tier === "md" ? 130 : 200,
      });
    } else {
      if (thinkingChip) summary.push({ text: level });
      if (selectedServiceTier) summary.push({ text: selectedServiceTier.label ?? selectedServiceTier.id, accent: true });
      if (windowLabel) summary.push({ text: windowLabel });
      if (runtimeLabel) summary.push({ text: runtimeLabel, maxW: tier === "md" ? 80 : 120 });
    }
  }
  const modelTip = modelTooltip({
    providerName: v.providerName(),
    model: s.model,
    name,
    orchestratorCap: orchestratorActive ? orchestratorCap : null,
    thinkingLevel: thinkingChip ? level : null,
    serviceTier: selectedServiceTier,
    windowLabel,
    windowSelectable,
    runtimeLabel,
    runtimeSelectable,
  });
  let modelPill = chipEl("chip-model", t, {
    tip: modelTip,
    onClick: (_e, cx) => v.control("chip:model", cx),
    active: modelSwitching,
  }).when(tiny, (e) => e.px(6))
    .child(providerIcon(provider, 14))
    .when(!tiny, (e) => e.child(div().max_w(modelMaxW).truncate().text_color(t.foreground).child(modelLabel)));
  for (const seg of summary) {
    const labelEl = div().text_size(11.5).text_color(seg.accent ? (t.accent ?? t.foreground) : t.dim);
    modelPill = modelPill
      .child(div().text_size(11.5).text_color(t.dim).child("·"))
      .child(seg.maxW ? labelEl.max_w(seg.maxW).truncate().child(seg.text) : labelEl.child(seg.text));
  }
  if (modelSwitching) modelPill = modelPill.child(icon("spinner", 12));
  else if (!small) modelPill = modelPill.child(chevron());
  left.push(modelPill);
  drawn.push("model");
  const modes = caps?.permissionModes ?? [];
  if (modes.length) {
    const m = modes.find((x) => x.id === s.permissionMode);
    const label = m?.label ?? s.permissionMode ?? "mode";
    const iconOnly = tier === "xs" || tier === "sm";
    left.push(chipEl("chip-permission", t, {
      tip: withKey(withKey(`${label}: ${m?.description ?? "Permission mode"} · click to change`, "mode"), "cycleMode"),
      onClick: (_e, cx) => v.control("chip:permission", cx),
    }).when(iconOnly, (e) => e.px(6))
      .child(icon("shield", 12.5))
      .when(!iconOnly, (e) => e.child(div().max_w(tier === "md" ? 80 : 120).truncate().child(label)))
      .when(!iconOnly, (e) => e.child(chevron())));
    drawn.push("permission");
  }
  // Autonomous delegation (ADR-0004): a top-level Chat only. The tooltip carries
  // the on/off state and the remaining per-Chat budget for the active window.
  const auto = v.autoDelegateInfo?.();
  if (auto) {
    const label = auto.enabled ? `Auto ${auto.remaining}` : "Auto";
    left.push(chipEl("chip-auto-delegate", t, {
      tip: `Autonomous delegation ${auto.enabled ? "on" : "off"} · ${auto.remaining}/${auto.max} runs left in this Chat · /auto-delegate`,
      onClick: (_e, cx) => v.control("chip:autoDelegate", cx),
      active: auto.enabled,
      accent: auto.enabled,
    }).when(tiny, (e) => e.px(6))
      .child(icon("bot", 12.5))
      .when(!tiny, (e) => e.child(label)));
    drawn.push("autoDelegate");
  }
  const cost = caps?.cost === false || tier !== "full" ? null : u?.cost ?? null;
  const used = typeof u?.contextTokens === "number" && Number.isFinite(u.contextTokens) ? u.contextTokens : null;
  const rawPercent = typeof u?.percent === "number" && Number.isFinite(u.percent)
    ? u.percent
    : used != null && win > 0 ? used / win * 100 : null;
  const contextPct = rawPercent == null ? null : Math.max(0, Math.min(100, rawPercent));
  const telemetry = s.telemetry ?? null;
  const rate = typeof telemetry?.rate === "number" && Number.isFinite(telemetry.rate) ? telemetry.rate : null;
  const rateLabel = rate == null ? "Not reported" : `${telemetry.rateEstimated === true ? "~" : ""}${Math.round(rate)} tok/s`;
  const cachePct = typeof telemetry?.cacheHitPct === "number" && Number.isFinite(telemetry.cacheHitPct) ? telemetry.cacheHitPct : null;
  const cacheStatus = telemetry?.cacheUsageStatus ?? (cachePct == null ? "unknown" : "available");
  const cacheLabel = cachePct != null ? `Cache ${Math.round(cachePct)}%`
    : cacheStatus === "no_input" ? "Cache —" : "Cache unknown";
  const compactCacheLabel = cachePct != null ? `C${Math.round(cachePct)}%`
    : cacheStatus === "no_input" ? "C—" : "C?";
  const summaryW = summary.reduce((sum, seg) => sum + 15 + Math.min(seg.text.length * 6.5, seg.maxW ?? 200), 0);
  const modelPillW = tiny ? 30 : 16 + 14 + 5 + Math.min(modelLabel.length * 6.8, modelMaxW) + summaryW + (small ? 0 : 16);
  const permW = modes.length ? (small ? 30 : tier === "md" ? 80 : 100) : 0;
  const autoW = auto ? (tiny ? 30 : 84) : 0;
  const contextText = contextPct == null ? "—" : `${Math.floor(contextPct)}%`;
  const contextLabel = `${contextText} ${small ? rate == null ? "—/s" : `${Math.round(rate)}${telemetry?.rateEstimated === true ? "~" : ""}/s` : rateLabel} ${small ? compactCacheLabel : cacheLabel}`;
  const contextW = 20 + contextLabel.length * (small ? 4.8 : 5.8) + (cost != null ? 40 : 0);
  const baseLeftW = modelPillW + permW + autoW + contextW + (left.length * 6);
  const tip = [
    contextPct != null ? `${Math.floor(contextPct)}% of the context window` : "Context usage not reported",
    used != null ? `${count(used)}${win ? ` / ${count(win)}` : ""} tokens` : win != null ? `${count(win)} token window` : null,
    windowSelectable ? "/context-window: choose another window" : null,
    `Output speed ${rateLabel}`,
    telemetry?.streaming === true ? "Streaming" : null,
    typeof telemetry?.ttftMs === "number" && Number.isFinite(telemetry.ttftMs) ? `TTFT ${Math.round(telemetry.ttftMs)} ms` : null,
    cachePct != null ? `Cache hit rate ${Math.round(cachePct)}%` : cacheStatus === "no_input" ? "Cache rate unavailable (no input)" : "Cache rate unknown",
    typeof telemetry?.outputTokens === "number" && Number.isFinite(telemetry.outputTokens) ? `Output ${count(telemetry.outputTokens)} tokens` : null,
    contextPct != null && contextPct >= 85 ? "High context (85%+): use /compact to free space" : null,
    cost != null ? `${money(cost)} this session` : null,
  ].filter(Boolean).join(" · ");
  const contextChip = chipEl("chip-context", t, { tip, active: Boolean(v.contextDetailsOpen) })
    .when(tiny, (e) => e.px(5))
    .when(contextPct != null, (e) => e.child(ring(contextPct, t)))
    .child(div().text_size(11.5).text_color(contextPct != null && contextPct >= 85 ? t.ansi1 : t.muted).child(contextText));
  const speedChip = chipEl("chip-speed", t, { tip: `Output speed ${rateLabel}` })
    .when(tiny, (e) => e.px(5))
    .child(div().text_size(10.5).text_color(t.dim).child(small
      ? (rate == null ? "—/s" : `${telemetry?.rateEstimated === true ? "~" : ""}${Math.round(rate)}/s`)
      : rateLabel));
  const cacheChip = chipEl("chip-cache", t, { tip: tip })
    .when(tiny, (e) => e.px(5))
    .child(div().text_size(10.5).text_color(t.dim).child(small ? compactCacheLabel : cacheLabel));
  const usageTrigger = h_flex().id("usage-summary").gap(2).items_center().cursor_pointer()
    .hover((element) => element.bg(t.hover)).children([contextChip, speedChip, cacheChip])
    .when(cost != null, (element) => element.child(chipEl("chip-cost", t, { tip: `${money(cost)} this session` })
      .child(div().text_size(11).text_color(t.dim).child(money(cost)))));
  left.push(Popover.new("usage-details").anchor("bottom_left").open(Boolean(v.contextDetailsOpen))
    .on_open_change((open, cx) => v.setContextDetailsOpen(open, cx))
    .trigger(usageTrigger)
    .content(v.contextDetailsOpen ? contextDetails(v, t) : div()));
  drawn.push("context", "speed", "cache", ...(cost != null ? ["cost"] : []));
  v.footerChips = drawn;
  // Statuses: as many chips as fit, then "+N".
  const leftW = baseLeftW;
  let room = tier === "xs" || tier === "sm" ? 0 : Math.max(0, width - leftW - 40);
  const list = caps?.extensionUi === false ? [] : v.visibleStatuses();
  const shown = [];
  for (const x of list) {
    const w = STATUS_W(x.text);
    if (w > room && shown.length < list.length) break;
    room -= w + 4;
    shown.push(x);
  }
  const extra = list.length - shown.length + (caps?.extensionUi === false ? 0 : v.hiddenStatuses().length);
  v.footerStatuses = { shown: shown.map((x) => x.key), extra }; // (the dump)
  const right = [];
  const chips = shown.map((x) => {
    const short = [...x.text].length > STATUS_MAX ? [...x.text].slice(0, STATUS_MAX - 1).join("") + "…" : x.text;
    return chipEl(`status-${x.key}`, t, { tip: `${x.key}: ${x.text}` }).px(6).text_size(11.5).cursor_pointer().hover((st) => st.bg(t.hover))
      .child(spans(short === x.text ? x.spans : [{ text: short }], t, t.dim));
  });
  if (extra > 0) chips.push(chipEl("status-more", t, { tip: "All extension statuses", active: v.statusesOpen }).px(6).text_size(11.5)
    .cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.foreground)).child(`+${extra}`));
  // The chips are the popover's trigger: a click on any lists them all (and hides some).
  if (chips.length) {
    right.push(Popover.new("statuses").anchor("bottom_right").open(Boolean(v.statusesOpen))
      .on_open_change((open, cx) => v.setStatusesOpen(open, cx))
      .trigger(h_flex().id("statuses").gap(2).items_center().children(chips))
      .content(statusesPopover(v, t)));
  }
  return h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap()
    .children(left)
    .when(right.length > 0, (e) => e.child(div().flex_1().min_w(tiny ? 2 : 8)).children(right));
}

function modelTooltip({
  providerName,
  model,
  name,
  orchestratorCap,
  thinkingLevel,
  serviceTier,
  windowLabel,
  windowSelectable,
  runtimeLabel,
  runtimeSelectable,
}) {
  const parts = [
    withKey(`${providerName}${model ? ` · ${name} (${model.provider}/${model.id})` : ""} · /model`, "model"),
  ];
  if (orchestratorCap) parts.push(orchestratorTooltip(orchestratorCap));
  if (thinkingLevel) parts.push(withKey(withKey(`Thinking level: ${thinkingLevel} · /thinking`, "effort"), "cycleEffort"));
  if (serviceTier) {
    const label = serviceTier.label ?? serviceTier.id;
    parts.push(`${serviceTier.description || `${label} service tier`} · /fast`);
  }
  if (windowLabel) parts.push(`Context window: ${windowLabel}${windowSelectable ? " · /context-window" : ""}`);
  if (runtimeLabel) {
    parts.push(`Provider Runtime: ${runtimeLabel} · ${providerName}'s internal execution backend, not the Chat's Primary Agent${runtimeSelectable ? " · /runtime to switch" : ""}`);
  }
  return parts.join("\n");
}

// "Claude Haiku 4.5" → "Haiku 4.5"; "Orchestrator (Neon)" → "Orch Neon".
function shortModel(name) {
  const value = String(name);
  const orchestrator = /^Orchestrator\s*\(([^)]+)\)$/i.exec(value.trim());
  if (orchestrator) return `Orch ${orchestrator[1].trim()}`;
  return value.replace(/^(Claude|Anthropic|OpenAI|Google)\s+/i, "");
}

// "Neon High → Helium High" → "Neon → Helium"; "4 Neon High → 4 Hydrogen High" → "Neon → Hydrogen" on the medium tier.
function shortOrchestratorLabel(label) {
  const value = String(label ?? "");
  const parts = value.split("→").map((part) => part.trim());
  if (parts.length !== 2) return value;
  const family = (part) => {
    const match = /\b(Neon|Carbon|Helium|Hydrogen|Opus|Sonnet)\b/i.exec(part);
    if (match) return match[1][0].toUpperCase() + match[1].slice(1).toLowerCase();
    const tokens = part.split(/\s+/).filter(Boolean);
    return tokens.find((tok) => !/^(?:v?\d+(?:\.\d+)*|pro|flash|max|mini|high|medium|low|xhigh)$/i.test(tok)) ?? tokens[0] ?? part;
  };
  return `${family(parts[0])} → ${family(parts[1])}`;
}

function orchestratorTooltip(cap) {
  const labelOf = (options, value, fallback) => (Array.isArray(options)
    ? options.find((option) => option?.value === value)?.label
    : null) ?? value ?? fallback;
  const planner = labelOf(cap?.planners, cap?.planner, "Planner");
  const executor = labelOf(cap?.executors, cap?.executor, "Executor");
  return `Orchestrator · Planner: ${planner} → Executor: ${executor} · /orchestrator`;
}

// A context window size as the chip shows it: 1_000_000 → "1M", 400_000 → "400K".
function formatWindow(value) {
  const size = typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  if (size == null) return "";
  if (size >= 1_000_000) return `${Number((size / 1_000_000).toFixed(1))}M`;
  if (size >= 1000) return `${Number((size / 1000).toFixed(1))}K`;
  return String(size);
}

function statusesPopover(v, t) {
  const all = v.store.state.statuses.filter((x) => spansText(x.spans).trim());
  const hidden = new Set(v.hiddenStatuses().map((x) => x.key));
  const rows = all.filter((x) => v.showHidden || !hidden.has(x.key)).map((x) => {
    const off = hidden.has(x.key);
    return h_flex().id(`st-row-${x.key}`).min_h(30).px(8).py(4).gap(10).items_start().rounded(7).hover((s) => s.bg(t.hover))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().text_size(11).text_color(t.dim).child(x.key))
        .child(div().text_size(12).opacity(off ? 0.5 : 1).child(spans(x.spans, t, t.foreground))))
      .child(div().id(`st-hide-${x.key}`).mt(2).p(3).rounded(5).cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground).bg(t.raised))
        .tooltip(off ? "Show in the footer" : "Hide from the footer")
        .on_click((_e, cx) => v.control(`status:${off ? "show" : "hide"}:${x.key}`, cx)).child(icon(off ? "eye" : "eye-off", 12)));
  });
  return surface(t).w(340).max_h(360)
    .child(div().px(8).pt(4).pb(2).text_size(11).text_color(t.dim).child("Extension status"))
    .children(rows)
    .when(hidden.size > 0, (e) => e.child(h_flex().id("st-show-hidden").h(28).px(8).items_center().rounded(7).cursor_pointer().text_size(11.5).text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => v.control("status:toggle-hidden", cx))
      .child(v.showHidden ? "Hide the hidden ones" : `Show hidden (${hidden.size})`)));
}

// A widget's summary: its first line that says something (not only
// box-drawing, dashes or blanks).
const DECOR = /^[\s\u2500-\u259f\-=_~*·•.:|+#]*$/;
const RULED = /^[\u2500-\u259f\-=_~]{2,}.*[\u2500-\u259f\-=_~]{2,}$/; // "── queue ──": a heading rule
export function widgetSummary(w) {
  const line = w.lines.map((l) => spansText(l).trim()).find((x) => x && !DECOR.test(x) && !RULED.test(x));
  return line ?? w.key;
}

// Widgets (setWidget). All closed: one quiet line of their summaries.
// One open: a tray, each widget a row (summary, key dim) that opens to its lines.
export function widgetTray(v, list, t) {
  if (!list.length) return null;
  if (!list.some((w) => v.widgetOpen(w.key))) {
    return h_flex().w_full().h(22).px(6).gap(6).items_center().text_size(11.5).text_color(t.dim)
      .children(list.map((w, i) => h_flex().id(`widget-${w.key}`).min_w(0).gap(5).items_center().px(4).rounded(5).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.muted)).tooltip(`${w.key} · click to open`)
        .on_click((_e, cx) => v.control(`widget:${w.key}`, cx))
        .child(icon("chevron-right", 10)).child(div().min_w(0).truncate().child(widgetSummary(w)))));
  }
  return v_flex().w_full().rounded(10).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
    .children(list.map((w, i) => {
      const open = v.widgetOpen(w.key);
      return v_flex().when(i > 0, (e) => e.border_t_1().border_color(alpha(t.border, 0.6)))
        .child(h_flex().id(`widget-${w.key}`).h(28).px(10).gap(8).items_center().cursor_pointer().text_size(12)
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => v.control(`widget:${w.key}`, cx))
          .child(icon(open ? "chevron-down" : "chevron-right", 11).text_color(t.dim))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(open ? "" : widgetSummary(w)))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(w.key)))
        .when(open, (e) => e.child(v_flex().px(10).pb(8).pl(29).gap(1).text_size(12).children(w.lines.map((l) => spans(l, t, t.muted)))));
    }));
}

// Queued steers and follow-ups: [label, text]. A subagent's report (an
// `hc send`, queue.steeringFrom / followUpFrom in protocol v3.1, else the
// text's `<hc from=…>` envelope) says so: "Report from t7 review".
export function queueLabels(s) {
  const label = (k, x, from) => {
    const env = unwrapHc(x);
    const who = from ?? env.from;
    return who ? [`Report from ${who}`, (env.from ? env.text : x).trim()] : [k, x];
  };
  return [...s.queue.steering.map((x, i) => label("Steer", x, s.queue.steeringFrom?.[i])),
    ...s.queue.followUp.map((x, i) => label("Follow-up", x, s.queue.followUpFrom?.[i]))];
}

// The two lanes just above the composer (protocol v3.2), each first in,
// first out: steering (blue, the agent's next turn), then the follow-ups
// (yellow, after this run). A row the host can take back (queue.*Removable)
// opens for editing on a click, and has ⇄ (to the other lane) and ×.
// A report's row says who sent it.
export function queueChips(v, s, t) {
  const pending = v.pendingQueueRows?.() ?? [];
  const groups = [];
  for (const row of pending) {
    let group = groups.find((entry) => entry.recipientId === row.recipientId);
    if (!group) {
      group = { recipientId: row.recipientId, label: row.label ?? "Recipient", paused: row.paused, waiting: false, rows: [] };
      groups.push(group);
    }
    group.rows.push(row);
    group.paused ??= row.paused;
    group.waiting ||= row.waiting === true;
  }
  const queueRows = groups.map((group) => {
    const paused = group.paused;
    const uncertain = group.rows.find((row) => row.active?.phase === "uncertain" && row.active?.itemId === row.item?.id);
    const canContinue = Boolean(paused && paused.status !== "uncertain" && !group.waiting);
    const statuses = [uncertain ? "Delivery status unknown" : paused ? `Paused · ${paused.status ?? "Stopped"}` : null,
      group.waiting ? "Waiting for confirmation" : null].filter(Boolean);
    const firstId = group.rows.find((row) => !row.locked)?.item?.id ?? group.rows[0]?.item?.id;
    const header = h_flex().id(`pending-queue-header-${group.recipientId}`).min_h(28).px(10).py(5).gap(7).items_center().flex_wrap().text_size(11.5)
      .child(icon(paused ? "clock" : "list-checks", 12).text_color(paused ? t.blocked : t.accent))
      .child(div().flex_none().font_medium().text_color(t.foreground).child(group.label))
      .child(div().flex_none().text_color(group.waiting || paused ? t.blocked : t.dim).child(statuses.join(" · ") || "Pending"))
      .child(div().flex_none().text_color(t.dim).child(`${group.rows.length} ${group.rows.length === 1 ? "message" : "messages"}`));
    if (canContinue && firstId) header.child(div().id(`pending-continue-${firstId}`).flex_none().cursor_pointer().rounded(5).px(6).py(3).text_color(t.accent)
      .hover((st) => st.bg(t.hover)).tooltip("Continue this recipient’s queue")
      .on_click((_e, cx) => { cx.stop_propagation(); v.control(`pending:continue:${firstId}`, cx); })
      .child("Continue queue"));
    const rows = group.rows.map(({ item, locked, active, waiting, canSteer, busy }, index) => {
      const attachments = (item.images ?? []).map((image) => typeof image === "string" ? image : image?.path).filter(Boolean);
      const quotes = item.quotes ?? [];
      const uncertainDelivery = active?.phase === "uncertain" && active?.itemId === item.id;
      const sendState = locked ? (uncertainDelivery ? null : active?.phase === "waiting" || waiting ? "Waiting" : "Sending") : null;
      const body = String(item.rawText ?? item.text ?? "");
      const canSendNow = busy && canSteer && !waiting && !paused && !locked
        && (!active || active.phase === "running");
      const canMoveToFront = index > 0;
      const action = (name, label, tip, runId = null) => h_flex().id(`pending-${name}-${item.id}`).flex_none().px(6).py(4).rounded(5).cursor_pointer().text_size(11)
        .text_color(name === "remove" || name === "markSent" ? t.dim : t.accent).hover((st) => st.bg(t.hover).text_color(t.foreground)).tooltip(tip)
        .on_click((_e, cx) => { cx.stop_propagation(); v.control(`pending:${name}:${item.id}${runId ? `:${runId}` : ""}`, cx); })
        .child(label);
      const meta = [];
      if (attachments.length) meta.push(`${attachments.length} ${attachments.length === 1 ? "attachment" : "attachments"}`);
      if (quotes.length) meta.push(`${quotes.length} ${quotes.length === 1 ? "reference" : "references"}`);
      return v_flex().id(`pending-queue-item-${item.id}`).w_full().min_w(0).px(10).py(7).gap(4)
        .when(locked, (e) => e.bg(alpha(t.accent, 0.08)))
        .when(index > 0, (e) => e.border_t_1().border_color(alpha(t.border, 0.5)))
        .child(h_flex().w_full().min_w(0).gap(7).items_start().flex_wrap()
          .child(div().flex_none().min_w(28).text_size(11).text_color(t.dim).child(`#${index + 1}`))
          .child(div().flex_1().min_w(100).truncate().text_size(12).line_height("17px").text_color(t.foreground).tooltip(body).child(body))
          .when(Boolean(sendState), (e) => e.child(div().flex_none().rounded(4).px(5).py(2).text_size(10.5).text_color(t.blocked).child(sendState)))
          .when(uncertainDelivery, (e) => e.child(v_flex().flex_none().min_w(0).gap(2)
            .child(div().text_size(10.5).text_color(t.blocked).child("Check the conversation before retrying."))
            .when(!busy && !waiting, (controls) => controls.child(h_flex().id(`pending-actions-${item.id}`).flex_wrap().gap(3).items_center().children([
              action("retry", "Retry", "Retry may send a duplicate.", active.runId),
              action("markSent", "Mark sent", "Confirm delivery without resending this message.", active.runId),
            ])))))
          .when(!locked && !uncertainDelivery, (e) => e.child(h_flex().id(`pending-actions-${item.id}`).flex_none().flex_wrap().gap(3).items_center().children([
            action("edit", "Edit", "Edit this pending message"),
            ...(canSendNow ? [action("now", "Send now", "Attempt to send this message during the current turn")]
              : canMoveToFront ? [action("front", "Move to front", "Move this message to the front of this recipient’s queue")] : []),
            action("remove", "Remove", "Remove this pending message"),
          ]))))
        .when(meta.length > 0, (e) => e.child(div().pl(35).text_size(10.5).text_color(t.dim).child(meta.join(" · "))))
        .when(attachments.length > 0, (e) => e.child(h_flex().pl(35).gap(4).flex_wrap().children(attachments.map((path, i) => div().id(`pending-image-${item.id}-${i}`).flex_none().max_w(180).truncate().rounded(4).px(5).py(2).bg(t.raised).text_size(10.5).text_color(t.muted).child(path.split(/[\\/]/).pop())))))
        .when(quotes.length > 0, (e) => e.child(h_flex().pl(35).gap(4).flex_wrap().children(quotes.map((quote, i) => div().id(`pending-quote-${item.id}-${i}`).flex_none().max_w(220).truncate().rounded(4).px(5).py(2).bg(alpha(t.accent, 0.1)).text_size(10.5).text_color(t.accent).child(quote.label ?? quote.source ?? "Quote")))));
    });
    return v_flex().id(`pending-queue-${group.recipientId}`).w_full().rounded(10).border_1().border_color(alpha(paused ? t.blocked : t.accent, 0.3)).bg(alpha(paused ? t.blocked : t.accent, 0.045)).overflow_hidden()
      .child(header).children(rows);
  });
  const q = s.queue ?? {};
  const lane = (kind, texts, ids, removable, from, color, iconName, title) => {
    if (!texts?.length) return null;
    const rows = texts.map((x, i) => {
      const id = ids?.[i] ?? null;
      const can = Boolean(id && removable?.[i]);
      // ⇄ to the steering lane only for an agent that takes steers.
      const movable = can && (kind === "steer" || s.capabilities?.steer !== false);
      const env = unwrapHc(x);
      const who = from?.[i] ?? env.from;
      const text = (env.from ? env.text : x).trim();
      const btn = (name, tip, what) => div().id(`queued-${name}-${kind}-${i}`).flex_none().p(3).rounded(5).cursor_pointer().text_color(t.dim)
        .hover((st) => st.text_color(t.foreground).bg(t.hover)).tooltip(tip)
        .on_click((_e, cx) => { cx.stop_propagation(); v.control(`queue:${what}:${id}`, cx); })
        .child(icon(name === "move" ? "arrow-left-right" : "x", 11.5));
      return h_flex().id(`queued-${kind}-${i}`).min_h(26).pl(10).pr(4).gap(6).items_center().text_size(12)
        .when(i > 0, (e) => e.border_t_1().border_color(alpha(color, 0.18)))
        .when(can, (e) => e.cursor_pointer().hover((st) => st.bg(alpha(color, 0.1))).tooltip("Click to edit it in the composer")
          .on_click((_e, cx) => v.control(`queue:edit:${id}`, cx)))
        .when(Boolean(who), (e) => e.child(div().flex_none().text_color(t.dim).child(`Report from ${who}`)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(text))
        .when(movable, (e) => e.child(btn("move",
          kind === "steer" ? "Move to the follow-ups (after this run)" : "Steer with it now (next turn)", "move")))
        .when(can, (e) => e.child(btn("remove", "Remove from the queue", "remove")));
    });
    return v_flex().w_full().rounded(10).border_1().border_color(alpha(color, 0.35)).bg(alpha(color, 0.07)).overflow_hidden()
      .child(h_flex().h(22).px(10).gap(6).items_center().text_size(11).text_color(color)
        .child(icon(iconName, 11)).child(div().child(title)).child(div().text_color(t.dim).child(texts.length > 1 ? `· ${texts.length}` : "")))
      .children(rows);
  };
  const steer = lane("steer", q.steering, q.steeringIds, q.steeringRemovable, q.steeringFrom, t.ansi4, "corner-up-right", "Steer: next turn");
  const follow = lane("followUp", q.followUp, q.followUpIds, q.followUpRemovable, q.followUpFrom, t.ansi3, "clock", "Follow-up: after this run");
  const host = steer || follow ? v_flex().w_full().gap(6).children([steer, follow].filter(Boolean)) : null;
  if (!queueRows.length && !host) return null;
  const pendingList = queueRows.length ? div().id("pending-queue-list").w_full().max_h(220).overflow_y_scroll().flex_none().children(queueRows) : null;
  return v_flex().w_full().gap(6).children([pendingList, host].filter(Boolean));
}

// The plan strip, right above the composer: "2/5", a progress bar and the
// current step. A click opens the full list above it; another closes it.
export function planStrip(v, s, t) {
  const plan = s.plan;
  if (!plan?.steps?.length) return null;
  const { done, total, current } = planProgress(plan);
  const finished = done === total;
  const open = v.planOpen;
  const BAR = 56;
  const head = h_flex().id("plan-strip").h(28).px(10).gap(8).items_center().text_size(12).cursor_pointer()
    .hover((st) => st.bg(t.hover)).tooltip(open ? "Hide the steps" : "Show every step")
    .on_click((_e, cx) => v.control("plan", cx))
    .child(icon(finished ? "circle-check" : "list-checks", 12).text_color(finished ? t.ansi2 : t.dim))
    .child(div().flex_none().text_color(t.muted).child(finished ? `${total}/${total} done` : `${done}/${total}`))
    .child(div().flex_none().w(BAR).h(4).rounded(2).bg(alpha(t.muted, 0.2))
      .child(div().h_full().rounded(2).w(Math.round((BAR * done) / total)).bg(finished ? t.ansi2 : t.accent)))
    .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(finished ? "" : current ?? ""))
    .child(icon(open ? "chevron-down" : "chevron-up", 11).text_color(t.dim));
  return v_flex().w_full().rounded(10).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
    .when(open, (e) => e.child(div().id("plan-steps").max_h(240).overflow_y_scroll().px(12).py(10).border_b_1().border_color(alpha(t.border, 0.6))
      .child(planSteps(plan, t))))
    .child(head);
}

// The branch of the chat's folder, right of the hint line under the composer; a
// detached HEAD shows its commit. A Chat reads what its host reported; a Group
// Chat has no host of its own, so its view derives the branch from the folder
// (spec #34 story 30). A click copies it.
export function branchChip(v, t, { width }) {
  const g = v.branchInfo?.() ?? v.store.state.git ?? null;
  const name = g?.name ?? null;
  v.branchShown = name;
  if (!name) return null;
  return h_flex().id("branch").flex_none().max_w(Math.max(60, Math.round(width * 0.45))).min_w(0).h(16).px(4).gap(4).items_center()
    .rounded(4).text_size(11).text_color(t.dim).cursor_pointer().hover((st) => st.bg(t.hover).text_color(t.muted))
    .on_click((_e, cx) => v.control("branch", cx))
    .child(icon(g?.detached ? "git-commit" : "git-branch", 11))
    .child(div().min_w(0).truncate().child(name));
}

// ---- a Group Chat's footer: the roster, not the Primary Agent's settings ----

const providerLabel = (provider) => String(provider ?? "").replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const CHIP_W = (label) => 34 + [...String(label ?? "")].length * 6.4;

// The MRU bar: as many active members as the room left of Send allows, with the
// rest folded into the popover's `+N`. No Primary Agent chips exist here, so the
// whole width is the roster's.
export function footerMembers(members = [], { width = 600 } = {}) {
  const list = (members ?? []).filter((entry) => entry.status === "open" && !entry.promoted)
    .slice().sort(byRecentActivity);
  const room = Math.max(0, width - 116); // the context detail and Members triggers with gaps
  const chips = [];
  let used = 0;
  for (const entry of list) {
    const w = CHIP_W(entry.label);
    if (chips.length && used + w > room) break;
    used += w + 6;
    chips.push({ id: entry.id, label: entry.label, state: entry.state ?? "cold", model: entry.model ?? null, usage: entry.usage ?? null });
  }
  return { chips, overflow: list.length - chips.length };
}

// The Members popover: who is active (Peek / ↗ Tab / Stop / Close), who could be
// added (a Provider row inserts its pill, spawning nothing), and the closed or
// promoted members (Reopen / Open tab).
export function memberSections({ members = [], providers = [] } = {}) {
  const roster = members ?? [];
  const active = roster.filter((entry) => entry.status === "open" && !entry.promoted).slice().sort(byRecentActivity);
  const history = roster.filter((entry) => entry.status !== "open" || entry.promoted).slice().sort(byRecentActivity);
  return [
    {
      kind: "active", title: "Active members",
      rows: active.map((entry) => ({
        id: entry.id, kind: "member", label: entry.label, state: entry.state ?? "cold",
        actions: ["peek", "tab", ...(entry.state === "working" || entry.state === "blocked" ? ["stop"] : []), "close"],
      })),
    },
    {
      kind: "new", title: "New member",
      rows: (providers ?? []).map((provider) => ({
        id: `provider:${provider}`, kind: "provider", label: providerLabel(provider), state: "new", actions: [],
      })),
    },
    {
      kind: "history", title: "History",
      rows: history.map((entry) => ({
        id: entry.id, kind: "member", label: entry.label, state: entry.promoted ? "tab" : "closed",
        // Only a promoted member has a tab of its own to open: a closed one has
        // no host, so Reopen (cold) is its one way back, and only with a saved
        // conversation to reopen (spec #34 2C).
        actions: entry.promoted ? ["tab"] : (entry.sessionFile ? ["reopen"] : []),
      })),
    },
  ].filter((section) => section.rows.length);
}

// The empty Group Chat: what it is, who is already here, where it runs.
export function groupEmptyStateText({ cwd = "", members = [] } = {}) {
  const names = (members ?? []).filter((entry) => entry.status === "open" && !entry.promoted)
    .slice().sort(byRecentActivity)
    .map((entry) => `@${entry.label}`).join(", ");
  const where = String(cwd ?? "");
  return [GROUP_TITLE, names, where].filter(Boolean).join(" · ");
}

// The Group Chat's footer row: the member bar, the selected member's context,
// and the Members popover. Member chips still only address; nothing here sends.
export function groupFooter(v, t, { width }) {
  const roster = v.group?.roster?.() ?? [];
  const active = roster.filter((entry) => entry.status === "open" && !entry.promoted).slice().sort(byRecentActivity);
  const targetId = v.composer?.delegationTarget?.()?.sessionId ?? null;
  const selected = active.find((entry) => entry.id === targetId) ?? active[0] ?? null;
  const sourceSnapshot = selected && v.contextDetailsOpen ? v.contextSourceSnapshot?.(selected.id) : null;
  const { chips, overflow } = footerMembers(roster, { width });
  const shown = chips.map((chip) => chipEl(`member-chip-${chip.id}`, t, {
    tip: `${chip.label} · ${MEMBER_WORD[chip.state] ?? "Cold"}${chip.model ? ` · ${chip.model}` : ""}${chip.usage?.percent != null ? ` · ${Math.round(chip.usage.percent)}% context` : ""} · click to address`,
    onClick: (_e, cx) => v.groupControl(`member:pill:${chip.id}`, cx),
  }).when(width < 260, (e) => e.px(6)).hover((s) => s.bg(t.hover))
    .child(icon("bot", 12)).child(div().max_w(width < 260 ? 64 : 120).truncate().child(chip.label)));
  v.footerChips = chips.map((chip) => chip.id);
  const open = Boolean(v.membersOpen);
  v.footerStatuses = { shown: [], extra: overflow };
  const contextPct = typeof selected?.usage?.percent === "number" && Number.isFinite(selected.usage.percent)
    ? Math.max(0, Math.min(100, selected.usage.percent)) : null;
  const cachePct = typeof selected?.telemetry?.cacheHitPct === "number" && Number.isFinite(selected.telemetry.cacheHitPct)
    ? selected.telemetry.cacheHitPct : null;
  const contextMarker = contextPct == null
    ? width < 260 ? icon("circle-half", 12) : div().text_size(11).text_color(t.dim).child("—")
    : ring(contextPct, t);
  const contextTrigger = selected ? chipEl("group-context", t, {
    tip: `${selected.label} context and cache details`,
    active: Boolean(v.contextDetailsOpen),
  }).child(contextMarker)
    .when(width >= 260, (element) => element.child(div().text_size(11).child(contextPct == null ? "Context" : `${Math.floor(contextPct)}%`)))
    .when(width >= 360, (element) => element.child(div().text_size(10.5).text_color(t.dim)
      .child(cachePct == null ? "Cache ?" : `Cache ${Math.round(cachePct)}%`))) : null;
  const contextPopover = selected ? Popover.new("group-context-details").anchor("bottom_left").open(Boolean(v.contextDetailsOpen))
    .on_open_change((next, cx) => v.setContextDetailsOpen(next, cx))
    .trigger(contextTrigger)
    .content(v.contextDetailsOpen ? contextDetails(v, t, { member: selected, sourceSnapshot }) : div()) : null;
  const trigger = chipEl("members", t, { tip: "Group Members: Peek, ↗ Tab, Close, Stop, or add one", active: open })
    .child(icon("bot", 12)).when(width >= 260, (element) => element.child(open ? "Members" : overflow > 0 ? `+${overflow}` : "+"));
  return h_flex().flex_1().min_w(0).gap(2).items_center().overflow_hidden()
    .children(shown)
    .children([contextPopover].filter(Boolean))
    .child(Popover.new("members").anchor("bottom_left").open(open)
      .on_open_change((next, cx) => v.groupControl(`members:${next ? "open" : "close"}`, cx))
      .trigger(trigger)
      .content(membersPopover(v, t, roster)))
    .child(div().flex_1().min_w(0));
}

function membersPopover(v, t, roster) {
  const sections = memberSections({ members: roster, providers: v.groupProviders ?? [] });
  const button = (entry, action) => {
    const { word, tip } = memberAction(entry, action);
    return h_flex().id(`member-${action}-${entry.id}`).flex_none().h(24).px(8).items_center().rounded(6)
      .cursor_pointer().text_size(11.5).text_color(action === "close" || action === "stop" ? t.ansi1 : action === "reopen" || action === "tab" ? t.accent : t.muted)
      .hover((s) => s.bg(t.hover)).tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); v.groupControl(`member:${action}:${entry.id}`, cx); })
      .child(word);
  };
  const row = (entry) => {
    let el = h_flex().id(`member-row-${entry.id}`).min_h(30).px(8).py(3).gap(8).items_center().rounded(7);
    if (entry.kind === "provider") {
      el = el.cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => v.groupControl(`member:add:${entry.id.slice("provider:".length)}`, cx));
    }
    el = el.child(icon(entry.kind === "provider" ? "plus" : "bot", 12).text_color(entry.kind === "provider" ? t.dim : t.accent))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(entry.label));
    el = entry.kind === "provider"
      ? el.child(div().flex_none().text_size(10.5).text_color(t.dim).child("New member"))
      : el.child(div().flex_none().text_size(10.5).text_color(memberStateColor(entry.state, t)).child(entry.state === "tab" ? "in a tab" : MEMBER_WORD[entry.state] ?? "Cold"));
    for (const action of entry.actions) el = el.child(button(entry, action));
    return el;
  };
  const section = (part) => v_flex().gap(1)
    .child(div().px(8).pt(4).pb(2).text_size(11).text_color(t.dim).child(part.title))
    .children(part.rows.map(row));
  return surface(t).w(340).max_h(420)
    .children(sections.map(section));
}

const MEMBER_ACTION_WORD = { peek: "Peek", tab: "↗ Tab", stop: "Stop", close: "Close", reopen: "Reopen" };
const MEMBER_ACTION_TIP = {
  peek: "Open this Group Member's conversation in Peek",
  tab: "Promote this Group Member into a Primary Chat tab of its own",
  stop: "Stop its running Member Turn",
  close: "Close this Group Member (its turns stay on the timeline)",
  reopen: "Reopen this Group Member cold; its next @ wakes it",
};
const memberStateColor = (state, t) => state === "blocked" ? t.blocked : state === "working" ? t.working
  : state === "idle" ? t.ansi2 : t.dim;

// A promoted member's action focuses the Chat tab it already owns, so its word
// and tooltip match what that tab is, not the promote that made it.
export function memberAction(entry, action) {
  if (action === "tab" && entry?.state === "tab") {
    return { word: "Open tab", tip: "Focus the Chat tab that owns this Group Member" };
  }
  return { word: MEMBER_ACTION_WORD[action] ?? action, tip: MEMBER_ACTION_TIP[action] ?? action };
}

// A new chat: the agent's name and the folder it runs in.
export function emptyState(v, t) {
  const s = v.store.state;
  const cwd = (s.cwd || v.cwd || "").replace(v.homeDir, "~");
  return v_flex().items_center().gap(6).pb(20)
    .child(h_flex().gap(10).items_center().text_color(t.foreground)
      .child(providerIcon(v.providerId(), 26))
      .child(div().text_size(28).font_semibold().child(v.providerName())))
    .child(div().text_size(12.5).text_color(t.dim).child(cwd));
}
