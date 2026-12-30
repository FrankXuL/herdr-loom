// History lists provider sessions scoped to the active space's fixed project folder.
// Selecting a row opens its short transcript; the actions reopen it as a Chat
// session or start the provider's TUI in a terminal.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { appHome, exec, nextCommand, notify, panes, readTextFile, run, shared, spaces, theme, checking } from "herdr";

const ROOTS = "ide.roots";
const PAGE_SIZE = 100;
const LEGACY_FULL_COLOR_PROVIDERS = new Set(["claude", "codex", "agy", "myflicker"]);
const CHAT_CONFIG_FIELDS = new Set(["host", "node", "hc", "version", "build", "installedAt", "env"]);

const RASTER_ICON_RE = /\.(?:png|webp)$/i;
const ICON_EXT_RE = /\.(?:svg|png|webp)$/i;

function providerIcon(provider, size, fallbackColor, providers = null) {
  const details = Array.isArray(providers) ? providers.find((item) => item.id === provider) : null;
  if (!details || !Object.hasOwn(details, "icon")) {
    const path = provider === "myflicker"
      ? "mods/chat/icons/providers/myflicker.png"
      : `mods/chat/icons/providers/${provider}.svg`;
    return (LEGACY_FULL_COLOR_PROVIDERS.has(provider) ? image(path) : svg(path).text_color(fallbackColor)).size(size).flex_none();
  }
  if (!details.icon) return svg("mods/chat/icons/terminal.svg").size(size).flex_none().text_color(fallbackColor);
  const path = details.icon.startsWith("mods/")
    ? details.icon
    : `mods/chat/icons/providers/${ICON_EXT_RE.test(details.icon) ? details.icon : `${details.icon}.svg`}`;
  return (details.tint && !RASTER_ICON_RE.test(path) ? svg(path).text_color(fallbackColor) : image(path)).size(size).flex_none();
}

// A Group Chat has no provider glyph: `mods/chat/icons/providers/group.svg` does
// not exist, so fall through to the chat bubble with the active accent.
function sessionIcon(session, size, t, providers = null) {
  if (isGroup(session)) return svg(GROUP_ICON).size(size).flex_none().text_color(t.accent);
  return providerIcon(session?.provider, size, t.muted, providers);
}

const activeSpace = () => spaces().find((space) => space.active) ?? null;
const workspaceFolder = (space) => space ? shared(ROOTS)?.[space.id]?.path ?? space.folder ?? null : null;
const cliPath = () => `${appHome().replace(/\/+$/, "")}/mods/wb-history/history-cli.mjs`;
const GROUP_FILTER = "groups";
const GROUP_ICON = "mods/chat/icons/providers/group.svg";
const isGroup = (session) => session?.kind === "group";
const sessionKey = (session) => `${session.provider}:${session.id ?? session.sessionRef}`;
const oneLine = (value, max = 120) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};
const relativeTime = (at, now = Date.now()) => {
  if (at == null || at === "") return "";
  const date = new Date(Number(at));
  if (Number.isNaN(date.getTime())) return "";
  const elapsed = Math.max(0, now - date.getTime());
  if (elapsed < 60_000) return "刚刚";
  if (elapsed < 60 * 60_000) return `${Math.floor(elapsed / 60_000)}m 前`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.getFullYear() === yesterday.getFullYear() && date.getMonth() === yesterday.getMonth()
    && date.getDate() === yesterday.getDate()) return "昨天";
  if (elapsed < 24 * 60 * 60_000) return `${Math.floor(elapsed / (60 * 60_000))}h 前`;
  return `${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};
const previewText = (value, max = 800) => {
  const text = String(value ?? "").replace(/\r\n?/g, "\n");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const argvList = (value) => Array.isArray(value) ? value.map(String) : typeof value === "string" && value ? [value] : [];

async function chatConfig() {
  const home = appHome().replace(/\/+$/, "");
  const [installed, settings] = await Promise.all([
    readTextFile(`${home}/mods/chat/config.json`),
    readTextFile(`${home}/data/herdr-chat/settings.json`),
  ]);
  return { installed: JSON.parse(installed || "{}"), settings: JSON.parse(settings || "{}") };
}

async function terminalRestoreOptions(provider, registryProviderMetadata) {
  const { installed, settings } = await chatConfig();
  const prefs = settings?.[provider] && typeof settings[provider] === "object" ? settings[provider] : {};
  return {
    ...((prefs.command || !registryProviderMetadata) ? { command: prefs.command || installed?.[provider] || provider } : {}),
    args: argvList(prefs.args),
    tui: argvList(prefs.tui),
  };
}

async function legacyProviderChoices(sessions, existing = []) {
  const choices = new Map(existing.map((item) => [item.id, item]));
  const add = (id, details = null) => {
    if (typeof id !== "string" || !id || id === "all" || choices.has(id)) return;
    choices.set(id, { id, label: details?.label || id });
  };
  for (const session of sessions) add(session?.provider);
  try {
    const { installed, settings } = await chatConfig();
    for (const [id, command] of Object.entries(installed ?? {})) {
      if (!CHAT_CONFIG_FIELDS.has(id) && typeof command === "string" && command) add(id, settings?.[id]);
    }
    for (const [id, details] of Object.entries(settings ?? {})) {
      if (!CHAT_CONFIG_FIELDS.has(id) && details && typeof details === "object" && !Array.isArray(details)) add(id, details);
    }
  } catch {}
  return [...choices.values()];
}

async function runtimeNode() {
  const home = appHome().replace(/\/+$/, "");
  let node = "node";
  try { node = JSON.parse((await readTextFile(`${home}/mods/chat/config.json`)) ?? "{}").node || node; } catch {}
  return node;
}

async function historyCliArgs(subcommand, args) {
  return { command: await runtimeNode(), args: [cliPath(), subcommand, ...args.map(String)] };
}

// Share the provider/session argv with workspace recovery. JSON argv and tab.new's
// structured command fields keep session refs out of shell interpolation.
async function stateCommand(pane, options) {
  const script = `${appHome().replace(/\/+$/, "")}/mods/wb-session-restore/state-cli.mjs`;
  const result = await exec(await runtimeNode(), [script, "command", JSON.stringify(pane), JSON.stringify({ ...options, appHome: options.appHome || appHome() })]);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "恢复命令生成失败").trim());
  const action = JSON.parse(result.stdout || "null");
  if (action?.kind !== "tab.new" || !action.args) throw new Error("恢复命令生成了无效的操作");
  if (options.spaceId && action.args.space !== options.spaceId) throw new Error("恢复命令没有指向当前空间");
  if (pane.kind === "chat") {
    const props = action.args.props;
    const providerId = pane.agent ?? pane.provider ?? null;
    const sourceRef = pane.sessionFile ?? pane.sessionId ?? null;
    if (action.providerId !== providerId || action.sourceRef !== sourceRef
      || (sourceRef && (typeof action.resolvedRef !== "string" || !action.resolvedRef))) {
      throw new Error("Chat 恢复会话引用与请求不匹配");
    }
    const expectedSession = action.resolvedRef ?? undefined;
    const chatProps = { mod: action.args.mod === "chat", chat: props?.chat === pane.chat, cwd: props?.cwd === pane.cwd };
    // A Group Chat has no Primary Agent, provider or session file: its restore
    // props are `{ chat, mode: "group", cwd }` and nothing else is required.
    const matched = pane.mode === "group"
      ? chatProps.mod && chatProps.chat && chatProps.cwd && props?.mode === "group"
      : chatProps.mod && chatProps.chat && chatProps.cwd && props?.provider === pane.provider && props?.session === expectedSession;
    if (!matched) throw new Error("Chat 恢复参数不完整");
  }
  if (pane.kind === "agent") {
    const providerId = pane.agent ?? pane.provider ?? null;
    const sourceRef = pane.sessionFile ?? pane.sessionId ?? null;
    if (action.providerId !== providerId || action.sourceRef !== sourceRef
      || (sourceRef && (typeof action.resolvedRef !== "string" || !action.resolvedRef))) {
      throw new Error("终端恢复会话引用与请求不匹配");
    }
    if (!Array.isArray(action.args.argv) || !action.args.argv.length) throw new Error("终端恢复命令缺少启动参数");
  }
  const sourceRef = pane.sessionFile ?? pane.sessionId;
  if (sourceRef && action.resolvedRef !== sourceRef) action.args.name = oneLine(pane.provider ?? pane.agent, 48);
  return action;
}

export default class History extends View {
  init(_props, cx) {
    this.provider = "all";
    this.menuOpen = false;
    this.confirmDelete = null;
    this.confirmDeleteAt = 0;
    this.deleting = null;
    this.providers = [];
    this.registryProviderMetadata = false;
    this.query = "";
    this.sessions = [];
    this.selected = null;
    this.hovered = null;
    this.preview = null;
    this.status = "正在加载历史…";
    this.previewStatus = null;
    this.error = null;
    this.listToken = 0;
    this.previewToken = 0;
    this.scopeKey = null;
    this.wantedListKey = null;
    this.loadingKey = null;
    this.loading = false;
    this.limit = PAGE_SIZE;
    this.listScroll = ScrollHandle.new();
    this.previewScroll = ScrollHandle.new();
    this.search = InputState.new({ placeholder: "筛选历史会话…" });
    this.search.on("change", (_e, cx) => {
      this.query = this.search.value();
      this.confirmDelete = null;
      if (!this.filteredSessions().some((session) => sessionKey(session) === this.selected)) {
        this.selected = null;
        this.preview = null;
        this.previewStatus = null;
        this.previewToken++;
      }
      cx.notify();
    });
    this.search.on("submit", (_e, cx) => { cx.notify(); });
    if (checking()) return;
    this.requestLoad(cx);
    cx.timer.every(500, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "refresh") this.requestLoad(cx);
        cx.notify();
      }
    });
  }

  tick(cx) {
    const space = activeSpace();
    const folder = workspaceFolder(space);
    const scope = JSON.stringify([space?.id ?? null, folder, this.provider]);
    if (scope !== this.scopeKey) {
      this.scopeKey = scope;
      this.limit = PAGE_SIZE;
      this.requestLoad(cx);
    }
  }

  listKey(space, folder) {
    return JSON.stringify([space?.id ?? null, folder, this.provider, this.limit]);
  }

  requestLoad(cx) {
    const space = activeSpace();
    const folder = workspaceFolder(space);
    this.scopeKey = JSON.stringify([space?.id ?? null, folder, this.provider]);
    const key = this.listKey(space, folder);
    this.wantedListKey = key;
    this.previewToken++;
    this.selected = null;
    this.hovered = null;
    this.preview = null;
    this.previewStatus = null;
    this.menuOpen = false;
    this.confirmDelete = null;
    this.confirmDeleteAt = 0;
    if (!folder) {
      this.sessions = [];
      this.status = "当前空间没有项目文件夹";
      cx.notify();
      return;
    }
    if (this.loading && this.loadingKey === key) return;
    this.sessions = [];
    this.status = "正在加载历史…";
    this.error = null;
    if (this.loading) { cx.notify(); return; }
    const token = ++this.listToken;
    const limit = this.limit;
    const provider = this.provider;
    const requestedKey = key;
    this.loading = true;
    this.loadingKey = requestedKey;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = await historyCliArgs("list", ["--cwd", folder, "--provider", provider, "--limit", String(limit), "--app-home", appHome(), "--include-providers"]);
        const result = await exec(args.command, args.args);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "History command failed").trim());
        const payload = JSON.parse(result.stdout || "[]");
        const sessions = Array.isArray(payload) ? payload : payload?.sessions;
        if (!Array.isArray(sessions)) throw new Error("History command returned an invalid session list");
        const providers = Array.isArray(payload?.providers)
          ? payload.providers.filter((item) => item && typeof item.id === "string" && item.id && item.id !== "all")
          : await legacyProviderChoices(sessions, this.providers);
        const current = activeSpace();
        if (this.listToken !== token || this.wantedListKey !== requestedKey || this.listKey(current, workspaceFolder(current)) !== requestedKey) return;
        this.sessions = sessions;
        this.providers = providers;
        this.registryProviderMetadata = Array.isArray(payload?.providers);
        this.status = null;
      } catch (error) {
        if (this.listToken === token && this.wantedListKey === requestedKey) {
          this.error = String(error?.message ?? error);
          this.status = "无法加载历史";
        }
      } finally {
        if (this.listToken === token) {
          this.loading = false;
          this.loadingKey = null;
          const current = activeSpace();
          if (this.wantedListKey !== requestedKey || this.listKey(current, workspaceFolder(current)) !== requestedKey) this.requestLoad(cx);
          cx.notify();
        }
      }
    });
  }

  loadMore(cx) {
    if (this.loading || this.sessions.length < this.limit) return;
    this.limit += PAGE_SIZE;
    this.requestLoad(cx);
  }

  filteredSessions() {
    const query = this.query.toLocaleLowerCase().trim();
    if (!query) return this.sessions;
    return this.sessions.filter((session) => [session.title, session.firstMessage, session.cwd, session.provider, session.sessionRef, session.body,
      ...(session.members ?? []).map((member) => member.label)]
      .some((value) => String(value ?? "").toLocaleLowerCase().includes(query)));
  }

  select(session, cx) {
    this.selected = sessionKey(session);
    this.hovered = null;
    this.confirmDelete = null;
    this.preview = null;
    this.previewStatus = "正在读取预览…";
    this.previewScroll = ScrollHandle.new();
    const token = ++this.previewToken;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const group = isGroup(session);
        const args = await historyCliArgs("preview", ["--provider", group ? GROUP_FILTER : session.provider, "--ref", group ? session.chat : session.sessionRef, "--turns", "8", "--app-home", appHome()]);
        const result = await exec(args.command, args.args);
        if (this.previewToken !== token) return;
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Preview command failed").trim());
        const preview = JSON.parse(result.stdout || "{}");
        if (!Array.isArray(preview.turns)) throw new Error("History command returned an invalid preview");
        this.preview = preview;
        this.previewStatus = preview.turns.length ? null : "没有可预览的文本";
      } catch (error) {
        if (this.previewToken !== token) return;
        this.previewStatus = `无法加载预览：${String(error?.message ?? error)}`;
      }
      cx.notify();
    });
  }

  selectedSession() {
    return this.sessions.find((session) => sessionKey(session) === this.selected) ?? null;
  }

  back(cx) {
    this.selected = null;
    this.hovered = null;
    this.confirmDelete = null;
    this.menuOpen = false;
    this.preview = null;
    this.previewStatus = null;
    this.previewToken++;
    cx.notify();
  }

  setProvider(providerId, cx) {
    this.menuOpen = false;
    this.confirmDelete = null;
    if (this.provider === providerId) { cx?.notify?.(); return; }
    this.provider = providerId;
    this.limit = PAGE_SIZE;
    this.scopeKey = JSON.stringify([activeSpace()?.id ?? null, workspaceFolder(activeSpace()), this.provider]);
    this.requestLoad(cx);
  }

  filterIcon(item, size, t) {
    if (item.id === "all") return svg("mods/workspace-chrome/layers.svg").size(size).flex_none().text_color(t.muted);
    if (item.id === GROUP_FILTER) return svg(GROUP_ICON).size(size).flex_none().text_color(t.accent);
    return providerIcon(item.id, size, t.muted, this.providers);
  }

  requestDelete(session, cx) {
    if (!session || this.deleting) return;
    const key = sessionKey(session);
    const now = Date.now();
    if (this.confirmDelete !== key || now - this.confirmDeleteAt > 5000) {
      this.confirmDelete = key;
      this.confirmDeleteAt = now;
      cx.notify();
      return;
    }
    this.confirmDelete = null;
    this.confirmDeleteAt = 0;
    this.deleting = key;
    cx.notify();
    const group = isGroup(session);
    const provider = group ? GROUP_FILTER : session.provider;
    const ref = group ? session.chat ?? session.id : session.sessionRef;
    const cwd = session.cwd || workspaceFolder(activeSpace()) || "";
    const title = oneLine(session.title || session.firstMessage || (group ? "Group Chat" : session.provider), 60);
    cx.spawn(async (cx) => {
      try {
        const args = await historyCliArgs("delete", ["--provider", provider, "--ref", ref, ...(cwd ? ["--cwd", cwd] : []), "--app-home", appHome()]);
        const result = await exec(args.command, args.args);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Delete failed").trim());
        this.sessions = this.sessions.filter((item) => sessionKey(item) !== key);
        if (this.hovered === key) this.hovered = null;
        this.deleting = null;
        this.requestLoad(cx);
        notify({ title: "已删除历史会话", body: title, level: "info" });
      } catch (error) {
        this.deleting = null;
        notify({ title: "无法删除历史会话", body: String(error?.message ?? error), level: "error" });
        cx.notify();
      }
    });
  }

  openChat(session) {
    if (!session) return;
    const space = activeSpace();
    if (space?.machine) {
      notify({ title: "历史会话位于本机", body: `当前空间位于 ${space.machine}，请切换到本机空间后恢复会话。`, level: "warning" });
      return;
    }
    if (!space?.id) return;
    if (isGroup(session)) {
      // One writer per group: focus the open pane if it is still live, else cold-open
      // the original groupId. Group panes publish themselves on `quartz.chat.groups`.
      const open = shared("quartz.chat.groups")?.[session.chat];
      if (open?.tab && open?.pane && panes().some((pane) => pane.pane === open.pane)) {
        run("tab.select", { id: open.tab });
        run("pane.focus", { pane: open.pane });
        return;
      }
      const folder = session.cwd || workspaceFolder(space);
      if (!folder) {
        notify({ title: "无法打开群聊", body: "当前空间没有项目文件夹。", level: "warning" });
        return;
      }
      const name = oneLine(session.title || "群聊", 48);
      (async () => {
        try {
          const action = await stateCommand({
            key: `history:${sessionKey(session)}`,
            kind: "chat",
            chat: session.chat,
            mode: "group",
            cwd: folder,
            title: name,
          }, { spaceId: space.id, name });
          run(action.kind, action.args);
        } catch (error) {
          notify({ title: "无法打开群聊", body: String(error?.message ?? error), level: "error" });
        }
      })();
      return;
    }
    const folder = session.cwd || workspaceFolder(space);
    const chat = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    (async () => {
      try {
        const name = oneLine(session.title || session.provider, 48);
        const action = await stateCommand({
          key: `history:${sessionKey(session)}`,
          kind: "chat",
          chat,
          provider: session.provider,
          cwd: folder,
          sessionFile: session.sessionRef,
          title: name,
        }, { spaceId: space.id, name });
        run(action.kind, action.args);
      } catch (error) {
        notify({ title: "无法打开历史会话", body: String(error?.message ?? error), level: "error" });
      }
    })();
  }

  openTerminal(session) {
    if (!session || isGroup(session)) return;
    const space = activeSpace();
    if (space?.machine) {
      notify({ title: "历史会话位于本机", body: `当前空间位于 ${space.machine}，请切换到本机空间后恢复会话。`, level: "warning" });
      return;
    }
    if (!space?.id) return;
    const folder = session.cwd || workspaceFolder(space);
    const capturedSpace = space?.id;
    const registryProviderMetadata = this.registryProviderMetadata;
    const title = oneLine(session.title || `${session.provider} resume`, 48);
    (async () => {
      try {
        const action = await stateCommand({
          key: `history:${sessionKey(session)}`,
          kind: "agent",
          provider: session.provider,
          cwd: folder,
          sessionId: session.id,
          sessionFile: session.sessionRef,
          title,
        }, {
          spaceId: capturedSpace,
          name: title,
          appHome: appHome(),
          ...await terminalRestoreOptions(session.provider, registryProviderMetadata),
        });
        run(action.kind, action.args);
      } catch (error) {
        notify({ title: "无法恢复终端会话", body: String(error?.message ?? error), level: "error" });
      }
    })();
  }

  render() {
    const t = theme();
    const selected = this.selectedSession();
    const filtered = this.filteredSessions();
    const activeSpaceId = activeSpace()?.id ?? "none";
    const filters = [{ id: "all", label: "全部" }, { id: GROUP_FILTER, label: "群聊" },
      ...this.providers.map((provider) => ({ ...provider, label: provider.label || provider.id }))];
    const currentFilter = filters.find((item) => item.id === this.provider) ?? filters[0];
    const stop = (_e, cx) => cx.stop_propagation();
    const restoreAction = (id, session, icon, label, fn, primary = false) => h_flex().id(id).h(28).min_w(0).flex_1().px(8).gap(6).items_center().justify_center().rounded(9)
      .cursor_pointer().bg(primary ? t.selected : t.raised).text_size(11.5).text_color(t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); fn(session); })
      .child(svg(icon).size(13).flex_none().text_color(primary ? t.foreground : t.muted))
      .child(div().min_w(0).truncate().child(label));
    const quickRestore = (id, session, icon, label, fn) => h_flex().id(id).size(20).flex_none().items_center().justify_center().rounded(7)
      .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip(label)
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); fn(session); })
      .child(svg(icon).size(12));
    const row = (session) => {
      const key = sessionKey(session), hovered = key === this.hovered;
      const confirmingDelete = this.confirmDelete === key, deletingRow = this.deleting === key;
      const title = session.title || session.firstMessage || (isGroup(session) ? "群聊" : "未命名会话");
      const count = session.messageCount != null && Number.isFinite(Number(session.messageCount)) ? `${Number(session.messageCount)} 条` : "";
      return h_flex().id(`history-${session.id ?? key}`).w_full().flex_none().min_w(0).px(8).py(7).gap(8).items_center().rounded(10).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          const next = on ? key : this.hovered === key ? null : this.hovered;
          if (next !== this.hovered) { this.hovered = next; cx.notify(); }
        })
        .on_click((_e, cx) => this.select(session, cx))
        .child(sessionIcon(session, 15, t, this.providers))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().w_full().min_w(0).truncate().text_size(12.3).text_color(t.foreground).child(oneLine(title, 120)))
          .child(h_flex().min_w(0).gap(4).items_center().text_size(10.5).text_color(t.muted)
            .child(div().flex_none().child(relativeTime(session.updatedAt)))
            .when(Boolean(count), (e) => e.child(div().flex_none().child(count)))))
        .when(hovered, (e) => e
          .child(quickRestore(`history-row-chat-${key}`, session, "mods/chat/icons/message.svg", "在聊天中继续", (item) => this.openChat(item)))
          .when(!isGroup(session), (e2) => e2
            .child(quickRestore(`history-row-terminal-${key}`, session, "mods/chat/icons/terminal.svg", "在终端恢复", (item) => this.openTerminal(item))))
          .child(h_flex().id(`history-row-delete-${key}`).size(20).flex_none().items_center().justify_center().rounded(7).cursor_pointer()
            .when(confirmingDelete, (x) => x.bg(t.ansi1 ?? t.blocked).text_color(t.background))
            .when(!confirmingDelete, (x) => x.text_color(deletingRow ? t.dim : t.muted).hover((s) => s.bg(t.raised).text_color(t.ansi1 ?? t.blocked)))
            .tooltip(deletingRow ? "正在删除…" : confirmingDelete ? "再次点击确认删除" : "删除历史会话")
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); if (!deletingRow) this.requestDelete(session, cx); })
            .child(svg("mods/wb-history/icons/trash.svg").size(12))));
    };
    const shell = v_flex().id(`wb-history-${activeSpaceId}`).size_full().min_w(0).min_h(0).p(8).gap(7).bg(t.chrome).text_color(t.foreground).text_size(12);
    if (selected) {
      const turns = this.preview?.turns ?? [];
      const selectedKey = sessionKey(selected);
      const confirmingDelete = this.confirmDelete === selectedKey, deletingSelected = this.deleting === selectedKey;
      return shell
        .child(h_flex().id("history-detail-top").h(24).flex_none().items_center().gap(7)
          .child(h_flex().id("history-back").h(24).flex_none().px(5).gap(4).items_center().rounded(8).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.back(cx))
            .child(svg("mods/workspace-chrome/chevron-left.svg").size(13))
            .child(div().text_size(11.5).child("返回")))
          .child(div().flex_1())
          .child(sessionIcon(selected, 14, t, this.providers))
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(relativeTime(selected.updatedAt)))
          .child(h_flex().id("history-detail-delete").h(24).flex_none().px(confirmingDelete ? 7 : 5).gap(4).items_center().justify_center().rounded(8).cursor_pointer()
            .when(confirmingDelete, (x) => x.bg(t.ansi1 ?? t.blocked).text_color(t.background))
            .when(!confirmingDelete, (x) => x.text_color(deletingSelected ? t.dim : t.muted).hover((s) => s.bg(t.hover).text_color(t.ansi1 ?? t.blocked)))
            .tooltip(deletingSelected ? "正在删除…" : confirmingDelete ? "再次点击确认删除" : "删除历史会话（需确认）")
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); if (!deletingSelected) this.requestDelete(selected, cx); })
            .child(svg("mods/wb-history/icons/trash.svg").size(12).flex_none())
            .when(confirmingDelete || deletingSelected, (x) => x.child(div().text_size(10.5).child(deletingSelected ? "删除中…" : "确认删除")))))
        .child(div().id("history-detail-title").w_full().min_w(0).whitespace_normal().font_semibold().text_size(15).text_color(t.foreground)
          .child(oneLine(selected.title || selected.firstMessage || (isGroup(selected) ? "群聊" : "未命名会话"), 160)))
        .child(h_flex().id("history-detail-actions").w_full().flex_none().gap(7)
          .child(restoreAction("history-open-chat", selected, "mods/chat/icons/message.svg", "在聊天中继续", (item) => this.openChat(item), true))
          .when(!isGroup(selected), (e) => e
            .child(restoreAction("history-open-terminal", selected, "mods/chat/icons/terminal.svg", "在终端恢复", (item) => this.openTerminal(item)))))
        .child(v_flex().id("history-turns").flex_1().min_h(0).gap(7).overflow_y_scrollbar().track_scroll(this.previewScroll)
          .when(this.previewStatus, (e) => e.child(div().p(7).text_size(11).text_color(t.dim).child(this.previewStatus)))
          .children(turns.map((turn, i) => {
            const role = turn.role === "user" ? "我" : turn.role === "assistant" ? "AI" : turn.role || "turn";
            const body = previewText(turn.text);
            const lines = body.split("\n").map((line) => div().w_full().min_w(0).whitespace_normal().child(line || "\u00a0"));
            return v_flex().id(`history-turn-${i}`).w_full().min_w(0).flex_none().gap(3).px(9).py(7).rounded(10)
              .when(turn.role === "user", (e) => e.bg(t.raised))
              .child(div().text_size(10).text_color(turn.role === "assistant" ? t.accent : t.muted).child(role))
              .child(v_flex().w_full().min_w(0).text_size(11.5).text_color(t.foreground).children(lines));
          })));
    }
    return shell
      .child(h_flex().id("history-search-row").h(28).flex_none().gap(6).items_center()
        .child(h_flex().id("history-search").h(28).flex_1().min_w(0).px(8).gap(6).items_center().rounded(9).bg(t.raised)
          .child(svg("mods/chat/icons/search.svg").size(12).text_color(t.dim))
          .child(Input.new(this.search).flex_1().h_full().text_size(11.5).text_color(t.foreground)))
        .child(h_flex().id("history-refresh").size(24).flex_none().items_center().justify_center().rounded_full().cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("刷新历史").on_click((_e, cx) => this.requestLoad(cx)).child(svg("mods/wb-explorer/icons/refresh.svg").size(12))))
      .child(h_flex().id("history-filter-row").h(28).flex_none().gap(6).items_center()
        .child(h_flex().id("history-provider-select").h(28).flex_1().min_w(0).px(8).gap(6).items_center().rounded(9).bg(t.raised).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .tooltip("筛选 Harness")
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); this.menuOpen = !this.menuOpen; this.confirmDelete = null; cx.notify(); })
          .child(this.filterIcon(currentFilter, 14, t))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(currentFilter.label))
          .child(svg("mods/workspace-chrome/chevron-down.svg").size(11).flex_none().text_color(t.dim)))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`${filtered.length} 个会话`)))
      .when(this.menuOpen, (e) => e.child(v_flex().id("history-provider-menu").w_full().flex_none().rounded(10).border_1().border_color(t.border).bg(t.popover).p(4).gap(2).shadow_md()
        .children(filters.map((item) => h_flex().id(`history-provider-${item.id}`).h(28).px(8).gap(8).items_center().rounded(8).cursor_pointer()
          .when(this.provider === item.id, (x) => x.bg(t.selected))
          .when(this.provider !== item.id, (x) => x.hover((s) => s.bg(t.hover)))
          .text_size(11.5).text_color(this.provider === item.id ? t.foreground : t.muted)
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); this.setProvider(item.id, cx); })
          .child(this.filterIcon(item, 14, t))
          .child(div().flex_1().min_w(0).truncate().child(item.label))
          .when(this.provider === item.id, (x) => x.child(svg("mods/workspace-chrome/check.svg").size(12).flex_none().text_color(t.foreground)))))))
      .child(v_flex().id("history-list").flex_1().min_h(0).gap(3).overflow_y_scrollbar().track_scroll(this.listScroll)
        .children(filtered.map(row))
        .when(!filtered.length, (e) => e.child(div().p(8).text_size(11).text_color(this.error ? t.ansi1 : t.dim)
          .child(this.status ?? (this.sessions.length ? "没有匹配的会话" : "没有会话"))))
        .when(this.sessions.length >= this.limit, (e) => e.child(h_flex().id("history-load-more").w_full().h(28).flex_none().items_center().justify_center().rounded(8)
          .cursor_pointer().text_size(11).text_color(this.loading ? t.dim : t.accent).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.loadMore(cx)).child(this.loading ? "正在加载…" : "加载更多历史"))));
  }
}

