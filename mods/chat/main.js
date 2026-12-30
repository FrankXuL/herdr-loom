// chat (the herdr-chat mod): an agent (Pi, Claude Code, Codex) as a native chat in a Herdr tab. A `tab.new {mod: "chat",
// props: {chat, cwd}}` pane. It finds (or starts) the chat's herdr-chat-host in
// a herdr-core terminal whose pane sits in this tab, hidden (hostpane.js: the
// tab and the agents list show the agent's status, nothing draws the host),
// connects over TCP and renders the host's timeline. It never talks to Pi directly.
//
// Modules: connection (host life + socket), hostpane (the host's hidden pane), store (state + items), rows
// (items → timeline rows: work groups, footers, activity), timeline (own
// measured scroller), cards (rows), rich (blocks, code, diffs, output),
// composer (text, keys, the card), chrome (footer controls, statuses,
// widgets, queue, the plan strip, empty state), menus (slash/@ menus, pickers), dialogs,
// files (open in an editor), keymap (its key bindings, kept when Herdr rebuilds
// the app's keymap), debug (E2E dump).
//
// Commands (`chat.<c>`, also how E2E drives what a click does):
//   focus · toggle:<id> (an item, a group `g-…`, `code:…`) · click:<control>
//   · scroll:up|down · scroll:by:<dy> (the timeline by dy layout px: a wheel event of dy × the UI zoom pt) · hover:<itemId> · svghover:<itemId>:<k> (a diagram's ⤢ hint) · key:<k> · drop:<paths> · clear · type:<text>
//   · wheel:<dy> (the open menu or picker, as the mouse wheel does) · outside (a press outside it)
//   · shortcut:<action> (keys.default.json's actions, as their keys do)
//   controls: chip:model|thinking|serviceTier|permission|context|runtime, latest, send, stop, restart,
//   dialog:submit|cancel|choice:<id>|reason:<text>|other:<q>:<text>,
//   picker:<n>, picker:scope:<n> (its scope tabs: /resume's folder/all, /model's accounts), copy:<itemId>, edit:<itemId>, open:<itemId>, enlarge:<itemId>:<k> (the viewer: viewer.js, its own viewer:… commands),
//   enlarge:chip:<i>, chip-x:<i> (a composer image chip's thumbnail and ✕),
//   widget:<key>, status:hide|show:<key>, queue:edit|move|remove:<message id> (a queued row),
//   status:toggle-hidden, statuses (the +N popover), plan (opens or closes the plan strip's steps), find
//   handoff:return|show|close|cancel (the hand-off banner), conflict:go|take
//   · members:open|close (the Group Chat roster), member:pill|add|peek|tab|stop|close|reopen:<id>

import { View, div, Background, PathBuilder } from "gpui-kit";
import { fps_monitor } from "gpui-fps";
import { v_flex, h_flex, Popup, InputState, Input } from "gpui-base";
import { agents, appHome, closeOverlay, focused, hc, home, nextCommand, notify, openOverlay, panes, props, readTextFile, run, settings, setShared, shared, spaces, terminals, theme, updates, watchFolder, window as appWindow, writeTextFile } from "herdr";
import * as fs from "fs/promises";
import { modPanes, readDoc } from "./place.js";
import { getDoc, hideHost, locate } from "./hostpane.js";
import { SHORTCUTS, actionName, chordOf, errors as keyErrors, keyHint, loadShortcuts, shortcuts, withKey } from "./shortcuts.js";
import { keepKeys } from "./keymap.js";
import { Connection, NotTaken, delegationAdapter, groupAdapter, readConfig, readRegistry, registeredHost, runsHost, stateDir } from "./connection.js";
import { DelegationController, QUOTE_HEADER, composeOutgoingMessage, markDelegationPromoted, parseQuotedMessage, quoteChipFromReply, quoteChipFromDelegationRun } from "./delegation.js";
import { DelegationSidecar } from "./sidecar.js";
import { AutonomousDelegation, AUTONOMOUS_SKILL_RELATIVE, stripClientEnvelopes } from "./autonomous-delegation.js";
import { stripGroupContext } from "./group-context.js";
import { GROUP_TITLE, groupTitleText as clampGroupTitle } from "./group-rules.js";
import { GroupStore } from "./groups.js";
import { createGroupIo } from "./group-io.js";
import { GroupController, groupMemberOwner, memberOrphanReason, planMemberSend, promotedTabProps, registerGroupMember, unregisterGroupMember } from "./group-controller.js";
import { Store } from "./store.js";
import { Timeline } from "./timeline.js";
import { findMatches, stepMatch } from "./find.js";
import { GROUP_PAGE_SIZE, lineOf, planProgress, row, samePlan } from "./cards.js";
import { buildRows, cardLive, defaultOpen, groupCards, visibleItem } from "./rows.js";
import { space } from "./space.js";
import { branchChip, emptyState, footerControls, groupEmptyStateText, groupFooter, planStrip, queueChips, queueLabels, widgetTray } from "./chrome.js";
import { Toasts, toastStack } from "./toast.js";
import { openFile as openInExternalEditor } from "./files.js";
import { isLoomLayout, openChatMarkdownLink, quartzOpenRequest } from "./file-links.js";
import { Composer } from "./composer.js";
import { SendQueueCoordinator, SEND_QUEUES_SHARED_KEY, delegatedRecipientId, groupRecipientId, planSendAdmission, primaryRecipientId } from "./send-queue.js";
import * as turnEvents from "./turn-events.js";
import { Picker, groupMentionItems, menuView, mentionItems, slashItems, wheel as wheelMenu } from "./menus.js";
import { favoriteSetFor, filterModels, groupModelRows, normalizeFavorites, providerScopesOf, resolveRetainedThinking, shouldShowSearch, toggleFavorite } from "./model-picker.js";
import { DialogCard } from "./dialogs.js";
import { AsyncQuestions } from "./async-questions.js";
import { registerChatView, unregisterChatView, closeKeepsHosts } from "./close-coordinator.js";
import { Debug } from "./debug.js";
import {
  REWIND_SESSION_ALIASES_FILE,
  RewindSessionAliases,
  codexRewindTurnId,
  rewindImageDetails,
  rewindPointTimestampMs,
  rewindDraftScopeKey,
  rewindPointRows,
  rewindKeptAnchorIds,
  rewindContextPreview,
  rewindPreview,
} from "./rewind.js";
import { Updater, quiet } from "./update.js";
import { CodeView, owners } from "./codeview.js";
import { Viewer, readSvgSize } from "./viewer.js";
import { TermBar } from "./termbar.js";
import { ContextPublisher, GroupCatalog, MemberContextPublisher } from "./context-publish.js";
import { DEFAULT_PROVIDER, MOD, PROVIDERS, PROVIDER_NAMES, alpha, baseName, hexId, homeRel, icon, message, monoFont, plural, relTime, spansText, skillsOf, uiScale, spinner, tildePath, typedText, unwrapHc } from "./util.js";

const COL_MAX = 960;
const COL_WIDTH_KEY = "herdr-chat.column-width";
const COL_WIDTH_MIN = 320;
const COL_WIDTH_HANDLE = 8;
const FAST_MS = 10_000; // how long a new chat or host is polled fast (100 ms) for its place and its host's hiding
const APP_READ_AFTER_ECHO = 380; // ms from seeing a label echo to just before the app's next read (beforeAppRead)
// Promoted Delegated Session chat id → the tab that already shows it (written by
// that tab's own Chat view, read by the sidebar). A click focuses the tab
// instead of opening a second Peek view onto the same host.
const PROMOTED_TABS_KEY = "quartz.chat.promotedTabs";
let VIEWS = 0;

// The delegation sidecar's file access (ADR-0001). Reads tolerate a missing
// manifest; a write is a same-directory temp file renamed into place, so a
// crash or a second Herdr window never leaves a half-written manifest. Where a
// rename isn't available, the app's writeTextFile replaces the whole file
// atomically once its current content is known.
function delegationSidecarIo(dir) {
  return {
    read: async (path) => {
      try { return await readTextFile(path); } catch { return null; }
    },
    write: async (path, text) => {
      try { await fs.mkdir(dir, { recursive: true }); } catch {}
      const tmp = `${path}.${hexId(12)}.tmp`;
      let staged = false;
      try {
        await writeTextFile(tmp, text, null);
        staged = true;
      } catch {}
      if (staged) {
        try {
          await fs.rename(tmp, path);
          return;
        } catch {}
      }
      const current = await readTextFile(path).catch(() => null);
      try { await writeTextFile(path, text, current); } catch {}
      if (staged) await fs.unlink(tmp).catch(() => {});
    },
  };
}

// The opt-in delegation coordinator's file primitives (ADR-0004): the same
// atomic-write discipline as the sidecar, plus the mailbox directories.
function autonomousIo() {
  return {
    read: async (path) => {
      try { return await readTextFile(path); } catch { return null; }
    },
    write: async (path, text) => {
      let last = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await readTextFile(path).catch(() => null);
        try {
          await writeTextFile(path, text, current);
          return;
        } catch (error) {
          last = error;
        }
      }
      throw last ?? new Error(`could not write ${path}`);
    },
    list: async (dir) => {
      try { return await fs.readdir(dir); } catch { return []; }
    },
    unlink: async (path) => { try { await fs.unlink(path); } catch {} },
    mkdir: async (dir) => { try { await fs.mkdir(dir, { recursive: true }); } catch {} },
  };
}

// The Group snapshot's file access (spec #34 2C): the same atomic discipline as
// the sidecar, but reads are uncapped (`fs.readFile`) because a long Group Chat
// outgrows the app's 1 MiB `readTextFile`, and a write is a compare-and-swap on
// the exact contents the store last saw (group-io.js).
const groupIo = () => createGroupIo({ fs, writeTextFile });

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

// A unit rectangle (percentage coordinates stretch to the parent box), filled
// with a Background gradient: the live windows' fading edges.
const FULL_RECT = PathBuilder.fill()
  .move_to(0, 0)
  .line_to("100%", 0)
  .line_to("100%", "100%")
  .line_to(0, "100%")
  .close()
  .build();

// A model provider's name for the model picker's scope tabs: its id with the dashes
// out. The agent names its providers (two Claude Code logins are two providers, so an
// account is a tab); the mod names none of them.
const modelTab = (p) => p.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

function hasFindItem(root, itemId, children) {
  if (root.id === itemId) return true;
  return (children.get(root.id) ?? []).some((child) => hasFindItem(child, itemId, children));
}

function groupPageForItem(group, itemId, children) {
  const index = group.items.findIndex((item) => hasFindItem(item, itemId, children));
  return index < 0 ? null : Math.floor(index / GROUP_PAGE_SIZE);
}

function projectItemRows(item, children, openAgents, depth = 0) {
  const rows = [{ id: item.id, kind: "item", item, findDepth: depth }];
  if (!openAgents.has(item.id)) return rows;
  const kids = (children.get(item.id) ?? []).filter((kid) => kid.kind !== "assistant" || kid.text?.trim());
  for (const kid of kids) rows.push(...projectItemRows(kid, children, openAgents, depth + 1));
  return rows;
}

// The custom Timeline can only measure its own rows. While a search hit lives
// inside a group or agent card, show that container's opened cards as individual
// rows so the hit has a real, scrollable row of its own.
function projectFindRows(rows, children, match) {
  if (!match) return rows;
  const at = rows.findIndex((row) => row.id === match.rowId);
  if (at < 0) return rows;
  const container = rows[at];
  const openAgents = new Set((match.expandKeys ?? []).filter((key) => key.startsWith("kids:")).map((key) => key.slice(5)));
  let projected = null;
  if (container.kind === "group" && (match.expandKeys ?? []).includes(container.id)
    && container.items.some((item) => hasFindItem(item, match.itemId, children))) {
    projected = container.items.flatMap((item) => projectItemRows(item, children, openAgents));
  } else if (container.kind === "item" && openAgents.has(container.item.id)
    && hasFindItem(container.item, match.itemId, children)) {
    projected = projectItemRows(container.item, children, openAgents);
  }
  if (!projected) return rows;
  // Keep the rail aligned while the hit is shown in place: the container's
  // identity head moves onto its first card, the rest indent beneath it.
  projected.forEach((row, i) => {
    row.turnHead = i === 0 ? Boolean(container.turnHead) : false;
    if (row.turnHead && container.speaker) row.speaker = true;
  });
  return [...rows.slice(0, at), ...projected, ...rows.slice(at + 1)];
}

function findRowTop(rows, id, timeline) {
  const at = rows.findIndex((row) => row.id === id);
  if (at < 0) return null;
  let top = 0;
  for (let i = 0; i < at; i++) top += timeline.h(rows[i]);
  return top;
}

// A Delegation Run's prompt as the person wrote it: the Chat's own directive
// envelopes (autonomous delegation guidance, Group Chat context) are plumbing,
// never part of the turn a card, a search hit or Edit and resend sees.
function envelopeText(text) {
  return stripGroupContext(stripClientEnvelopes(text));
}

function readableRunText(text) {
  const plain = envelopeText(text);
  if (!plain.includes(QUOTE_HEADER)) return plain;
  // A search hit must not match the serialized Quote protocol header.
  return parseQuotedMessage(plain)?.instruction ?? plain;
}

// What a Delegation Run can ask the person to look at, in the order the jump
// pill prefers it: a pending approval or question, a failure, a finished reply.
const JUMP_ORDER = { blocked: 0, error: 1, done: 2 };

function jumpKind(run) {
  if (!run) return null;
  if (run.dialog || run.waiting) return "blocked";
  if (run.status === "failed" || run.error) return "error";
  if (run.status === "completed") return "done";
  return null;
}

// The pill above the Composer: the highest-priority turn that asked for
// attention while the person was reading further up. `state.seen` is the kind
// this view last drew for a run (a turn is announced once); `state.arrived`
// holds the turns still waiting off screen. Nothing here moves the timeline —
// only the pill's click does — so reading up is never hijacked. `visible(rowId)`
// answers whether that row is inside the viewport now.
function jumpNotice(runs, state, { sticky, visible }) {
  const { seen, arrived } = state;
  const live = new Set();
  for (const run of runs ?? []) {
    live.add(run.id);
    const kind = jumpKind(run);
    if (kind === (seen.get(run.id) ?? null)) continue;
    if (kind) seen.set(run.id, kind);
    else seen.delete(run.id);
    if (!kind) arrived.delete(run.id);
    else if (!sticky && !visible(`reply-${run.id}`)) arrived.add(run.id);
  }
  for (const id of [...seen.keys()]) {
    if (live.has(id)) continue;
    seen.delete(id);
    arrived.delete(id);
  }
  if (sticky) {
    arrived.clear();
    return null;
  }
  let best = null;
  for (const run of runs ?? []) {
    if (!arrived.has(run.id)) continue;
    const kind = jumpKind(run);
    if (!kind || visible(`reply-${run.id}`)) {
      arrived.delete(run.id);
      continue;
    }
    if (!best || JUMP_ORDER[kind] < JUMP_ORDER[best.kind]) {
      best = { runId: run.id, rowId: `reply-${run.id}`, kind, label: run.label ?? run.provider ?? "" };
    }
  }
  return best ? { ...best, count: arrived.size } : null;
}

// What the jump pill says: the member waiting, or how many turns are.
function jumpLabel(jump) {
  const what = jump.kind === "blocked" ? "needs you" : jump.kind === "error" ? "failed" : "finished";
  return jump.count > 1 ? `${jump.count} turns waiting off screen · Jump` : `${jump.label} ${what} · Jump`;
}

// One Delegation Run as the debug dump and the E2E see it: its own state, the
// streaming and metadata fields its turn renders, and whether it is its
// Delegated Session's newest turn.
function delegationRunDump(run, session = null, latest = false) {
  const { id, ts, provider, label, status, progress, result, error, sessionId, anchorItemId, terminal, dialog, waiting, sessionClosed } = run;
  return {
    id, ts, provider, label, status, progress, result, error, sessionId, anchorItemId, terminal, dialog, waiting, sessionClosed,
    latest: Boolean(latest),
    steered: Boolean(run.steered), external: Boolean(run.external),
    streamText: run.streamText ?? null, model: run.model ?? null, durationMs: run.durationMs ?? null, imageCount: run.imageCount ?? 0,
    session,
  };
}

// A chat in a tab of `space`, or the tab already showing it. `subagent` is the chat's host terminal: it stays
// paneless under its parent, so closing that tab (which ends its panes' terminals) leaves the host running.
async function openChatTab({ chat, subagent, provider, cwd, name, space, session = null, match = "subagent" }) {
  let open = null;
  try {
    const mine = modPanes(await readDoc(), MOD).filter((x) => x.props?.chat === chat && panes().some((p) => p.pane === x.pane));
    open = (match === "chat" ? mine[0] : mine.find((x) => x.props?.subagent)) ?? null;
  } catch {}
  if (open) {
    run("tab.select", { id: open.tab });
    run("pane.focus", { pane: open.pane });
    return `tab ${open.tab} already has it`;
  }
  const title = name || chat;
  run("tab.new", { name: clampGroupTitle(title), ...(space ? { space } : {}), mod: MOD,
    props: { chat, ...(subagent ? { subagent } : {}), ...(provider ? { provider } : {}), ...(cwd ? { cwd } : {}), ...(session ? { session } : {}) } });
  return `new tab in ${space ?? "the focused space"}`;
}

export default class HerdrChat extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.viewer) {
      // An enlarged image or diagram, opened by a chat as an overlay (viewer.js: zoom and pan).
      this.viewer = new Viewer(p.viewer, cx);
      return;
    }
    if (p.termbar) {
      // The bar over an agent's terminal a chat opened in a dialog (termbar.js).
      this.termbar = new TermBar(p.termbar, cx);
      return;
    }
    this.chat = p.chat ?? "c-unknown";
    this.sendQueue = new SendQueueCoordinator({ read: () => shared(SEND_QUEUES_SHARED_KEY), write: (value) => setShared(SEND_QUEUES_SHARED_KEY, value) });
    this.contextPublisher = new ContextPublisher({
      chatId: this.chat,
      readShared: (key) => shared(key),
      setShared: (key, value) => setShared(key, value),
    });
    // A sub-agent's chat (docs/dev/research/subagent-chat.md): its host is another agent's child, started
    // with `hc run` (bin/herdr-chat-subagent), and is the parent's to end. This view never starts, kills,
    // restarts, hides or moves it. `peek`: the chat as the agents list's peek dialog (no place, no
    // layout writes); `subagent`: the chat in a tab of its own (Open as tab), the host left paneless.
    this.sub = p.peek || p.subagent || null;
    this.peekMode = Boolean(p.peek);
    this.peekRecipientId = p.queueRecipientId ?? (p.subagent || p.peek ? delegatedRecipientId(this.chat) : null);
    this.peekRecipientTarget = p.queueRecipientTarget ?? (p.subagent || p.peek
      ? { kind: "session", sessionId: this.chat, provider: p.provider ?? this.provider, label: p.label ?? p.provider ?? this.provider }
      : null);
    this.peekGroupId = p.queueGroupId ?? null;
    this.queueOwnerChatId = p.queueOwnerChatId ?? this.chat;
    this.primaryQueueAttempt = null;
    this.primaryStopRequested = false;
    this.primaryQueueRecipientId = primaryRecipientId(this.chat);
    this.primaryQueueSessionFile = null;
    this.primaryQueueBindingInitialized = false;
    this.provider = p.provider ?? null; // an id of PROVIDERS; null: the registry's, else DEFAULT_PROVIDER
    this.cwd = p.cwd || null;
    this.store = new Store();
    this.rewindAliases = new RewindSessionAliases({
      path: `${stateDir()}/${REWIND_SESSION_ALIASES_FILE}`,
      io: createGroupIo({ fs, writeTextFile }),
    });
    this.rewindPending = null;
    this.rewindDraftActive = false;
    this.rewindDraftSaving = Promise.resolve();
    this.rewindDraftLastSnapshot = null;
    this.rewindDraftKey = null;
    this.rewindDraftRequestedSessionFile = null;
    this.rewindDraftScopeToken = 0;
    this.rewindBlocked = null;
    this.contextDetailsOpen = false;
    this.chatActionsOpen = false;
    this.timeline = new Timeline("herdr-chat-timeline", uiScale);
    this.expanded = new Set();
    this.chatFind = { open: false, input: null, matches: [], at: -1, pending: null };
    this.jump = null; // {rowId, runId, kind, label, count}: the pill above the Composer
    this.jumpState = { seen: new Map(), arrived: new Set() }; // per run: its attention kind, whether it waits off screen
    this.jumpFlash = null; // {rowId, at}: the turn a jump just landed on
    this.full = new Map();
    this.dialog = new DialogCard((cx) => { this.debug?.mark(); cx?.notify(); }, () => this.focusInput());
    this.asyncQuestions = !this.sub && p.mode !== "group" ? new AsyncQuestions({
      onChange: (cx) => { this.debug?.mark(); cx?.notify(); }, focusComposer: () => this.focusInput(),
    }) : null;
    this.picker = null;
    this.handoff = null;
    this.transcript = false;
    this.toasts = new Toasts();
    this.ops = [];
    this.logLines = [];
    this.loadingOlder = false;
    this.editorAcked = null;
    this.hover = null; // the message under the pointer (its action row shows)
    this.hoveredGroup = null; // the phase head under the pointer (its tile shows the fold chevron)
    this.copiedAt = new Map(); // copy button id → when (✓ for 1.5 s)
    this.groups = new Map(); // work group id → open (the person's choice)
    this.groupPages = new Map(); // work group id → selected history page; absent follows the newest page
    this.groupAnims = new Map(); // work group id → {target, step, h} while it slides
    this.groupH = new Map(); // work group id → its cards' natural height (layout px)
    this.groupScrolls = new Map(); // work-group/agent-phase id → {top, contentH, follow, active}
    this.agentStepsScrolls = new Map(); // agent item id → {top, contentH, follow, active}
    this.toolBodyScrolls = new Map(); // expanded tool item id → {top, contentH, follow, active}
    this.codeViews = new Map();
    this.codeSel = new Map(); // code block key → its CodeView (codeview.js registers itself): the E2E's chat.codesel // "<item>:<block>" → {entity, props}: finished code blocks (codeview.js)
    this.uid = `v${++VIEWS}`;
    owners.set(this.uid, this);
    this.svgSizes = new Map(); // image path → {w, h} | null (loading)
    this.thumbsSeen = null; // debug only: image path → [[ms, w, h]…], the boxes its thumbnail was drawn at
    this.widthPt = 0; // the chat's width as reported (window pt); `width` is in layout px
    this.homeDir = home();
    this.prefs = loadPrefs();
    this.place = null; // {pane, tab, space}: this chat's own pane, from the layout document (place.js)
    this.placeFrom = null; // "doc" | "guess" (no document to read)
    this.hide = null; // the host's pane in the layout document: {terminal, pane, hidden, …} (keepHostHidden)
    this.fallback = null; // {terminal, reason, at}: the hidden flag can't be written, the pane is 0 px instead
    this.debug = new Debug(cx, this.peekMode ? `${this.chat}.peek` : this.chat, () => this.dump(), () => {
      this.timeline.trace(this.debug);
      this.thumbsSeen = this.debug.trace();
    });
    if (!this.peekMode) this.lookupPlace(cx);
    // Chat-scoped shortcuts (shortcuts.js): defaults, then the person's keys.json; then the
    // chat's bindings in the app's keymap, kept there when Herdr rebuilds it (keymap.js).
    cx.spawn(async (cx) => {
      await loadShortcuts();
      keepKeys(cx);
      this.keysReady = true;
      this.debug.mark();
      cx.notify();
    });
    this.composer = new Composer(cx, {
      placeholder: p.mode === "group"
        ? "Message a @Group Member…"
        : `Message ${PROVIDER_NAMES[this.provider ?? DEFAULT_PROVIDER] ?? "the agent"}…`,
      onChange: (cx) => { this.updateMenu(cx); this.persistRewindDraft(cx); this.debug.mark(); cx.notify(); },
      onPasteOther: (cx) => this.pasteImage(cx),
      // req logs a failure. An older host has no detach_image: its chips aren't the chat's copies.
      // A Group Chat never copies an image into a primary attachment dir: the
      // chip holds the source path the member's host attaches at send time.
      onRemoveChip: (ch) => { if (!this.groupMode) this.req("detach_image", { path: ch.path }).catch(() => {}); },
      skills: () => this.commandList().filter((c) => c.source === "skill").map((c) => ({ command: c.name, name: c.name.replace(/^skill:/, "") })),
    });
    if (p.mode === "group") {
      // A Group Chat (spec #34 2A, ADR-0005): no Primary Agent, hence no Primary
      // host, no Delegation sidecar and no opt-in autonomous delegation. Each
      // Group Member is its own single-provider host, started on first use.
      // `p.mode` is a tab shape; a send's `mode` ("auto"/"followUp") never reaches it.
      this.groupMode = true;
      this.groupId = this.chat;
      this.cwd = p.cwd || home();
      this.composer.groupMode = true;
      this.membersOpen = false;
      this.groupProviders = [];
      this.groupPersist = new GroupStore({ dir: `${stateDir()}/groups`, groupId: this.groupId, cwd: this.cwd, io: groupIo() });
      // The catalog the workbench draws this Group Chat from (its tab, the project
      // dot, the Agents sidebar) and the context bars of its warm members.
      this.groupCatalog = new GroupCatalog({ readShared: (key) => shared(key), setShared: (key, value) => setShared(key, value) });
      this.memberContext = new MemberContextPublisher({ readShared: (key) => shared(key), setShared: (key, value) => setShared(key, value) });
      this.group = new GroupController({
        groupId: this.groupId,
        cwd: this.cwd,
        store: this.groupPersist,
        startHost: groupAdapter({ cx, cwd: () => this.cwd ?? home(), groupId: this.groupId }),
        settingsFile: `${stateDir()}/settings.json`,
        io: {
          // The folder's own `.git` (the branch chip, story 30) and the extension
          // settings whose group context limits are read once.
          readFile: async (file) => { try { return await fs.readFile(file, "utf8"); } catch { return null; } },
          // A reaped member leaves its group no file to reload (spec #34 2A).
          unlink: async (file) => { try { await fs.unlink(file); } catch {} },
          readdir: async (dir) => {
            try {
              return (await fs.readdir(dir, { withFileTypes: true })).map((e) => ({ name: e.name, dir: e.isDirectory() }));
            } catch {
              return [];
            }
          },
        },
        onChange: () => { this.publishGroups(); this.debug?.mark(); cx.notify(); },
        onRecipientSettled: (settled) => this.recipientSettled(settled, cx),
        log: (m) => this.log(m),
      });
      cx.spawn(async (cx) => {
        await this.group.load();
        this.groupProviders = await this.group.providers();
        this.log(`group ${this.groupId}: ${this.group.members().length} member(s)`);
        this.publishGroups();
        this.publishGroupContext();
        this.refreshGroupBranch(cx);
        this.debug.mark();
        cx.notify();
      });
      this.commands(cx);
      // Data, not animation: member statuses, a flash that expires.
      cx.timer.every(400, (cx) => this.groupTick(cx));
      this.composer.focus();
      cx.timer.after(400, () => this.focusInput());
      return;
    }
    if (!this.sub) this.viewRegistration = registerChatView(this.chat);
    this.conn = new Connection({
      chat: this.chat,
      cwd: this.cwd ?? home(),
      session: p.session ?? null,
      provider: this.provider,
      hostEnv: async () => ({ ...(p.hostEnv ?? {}), ...(this.autonomous ? await this.autonomous.env() : {}) }),
      // Continue as chat on a top-level Pi TUI (new-chat's continueInPlace): its pid, model and thinking.
      handOver: p.afterPid ? { pid: p.afterPid, model: p.model ?? null, thinking: p.thinking ?? null } : null,
      attachOnly: Boolean(this.sub),
      place: () => this.findPlace(),
      onRecord: (rec, cx) => this.onRecord(rec, cx),
      onFlush: (cx) => { this.debug.mark(); cx.notify(); },
      onChange: (cx) => { this.debug.mark(); cx.notify(); },
      log: (m) => this.log(m),
    });
    if (!this.sub) {
      this.primarySessionFile = null;
      this.delegationPersist = new DelegationSidecar({
        chatId: this.chat,
        dir: `${stateDir()}/delegations`,
        io: delegationSidecarIo(`${stateDir()}/delegations`),
      });
      this.delegation = new DelegationController({
        ...delegationAdapter({
          cx,
          cwd: () => this.cwd ?? this.store.state.cwd ?? home(),
          parentTerminal: () => this.conn.hostTerminal()?.address ?? this.conn.started?.address ?? null,
        }),
        persist: this.delegationPersist,
        isRunActive: (run) => {
          const active = this.sendQueue.active(delegatedRecipientId(run.sessionId));
          return active?.runId === run.id && active.accepted && !active.stopRequested && active.phase === "running";
        },
        // A turn continued in Peek lands where the person is reading now.
        latestAnchor: () => this.latestPrimaryItemId(),
        openTab: (target) => this.openDelegationTab(target),
        onChange: () => { this.autonomous?.syncRuns(this.delegation?.runs); this.syncAgentScrolls(); this.debug.mark(); cx.notify(); },
        onRecipientSettled: (settled) => this.recipientSettled(settled, cx),
      });
      this.autonomous = new AutonomousDelegation({
        chatId: this.chat,
        dir: `${stateDir()}/delegation-ipc/${this.chat}`,
        stateDir: stateDir(),
        // Never guess from stateDir(): install records the CLI beside the host.
        cli: async () => (await readConfig()).delegate,
        controller: this.delegation,
        store: this.store,
        io: autonomousIo(),
        skillPath: `${home()}/${AUTONOMOUS_SKILL_RELATIVE}`,
        settings: async () => {
          try { return JSON.parse((await readTextFile(`${stateDir()}/settings.json`)) ?? "{}") ?? {}; } catch { return {}; }
        },
        onChange: () => { this.debug?.mark(); cx.notify(); },
        onNotice: () => { this.debug?.mark(); cx.notify(); },
        log: (text) => this.log(text),
      });
      // Only a top-level Chat's primary host receives the bridge: the Connection
      // getter above injects nothing for a delegated host, enforcing structural
      // depth 1 at the process boundary.
    }
    if (!this.cwd) this.cwd = p.cwd ?? null;
    this.updater = new Updater({ sub: Boolean(this.sub), log: (m) => this.log(m) }); // a host older than the install (update.js)
    cx.spawn(async (cx) => { await this.updater.load(); this.debug.mark(); cx.notify(); });
    this.conn.start(cx);
    this.commands(cx);
    // Data, not animation: where the host pane is, a TUI that finished, a
    // dialog's countdown. Cheap when nothing changed (no notify).
    cx.timer.every(400, (cx) => this.tick(cx));
    // A new host's pane is hidden, then labeled, in steps (keepHostHidden): until both are done the
    // steps are tried every 100 ms, not at the tick's 400, for FAST_MS after the chat opens or a new host
    // appears (then the tick goes on alone). Its own quiet and app-read waits still hold.
    this.fastUntil = Date.now() + FAST_MS;
    cx.timer.every(100, (cx) => {
      if (this.sub || this.peekMode || Date.now() > this.fastUntil) return;
      const term = this.conn.hostTerminal();
      if (!term || (this.hide?.terminal === term.address && this.hide.hidden === true && term.labels?.["herdr.tab"])) return;
      this.keepHostHidden(this.myPane(), cx);
    });
    this.composer.focus();
    cx.timer.after(400, () => this.focusInput());
    // The right-click menu's Open as a chat tab (chat-menu): straight on to the tab.
    if (this.peekMode && p.then === "tab") this.openAsTab(cx);
  }

  log(m) {
    this.logLines.push(`${new Date().toISOString().slice(11, 23)} ${m}`);
    if (this.logLines.length > 60) this.logLines.shift();
    this.debug?.mark();
  }

  flash(text, cx, opts = {}) {
    if (!text) this.toasts?.clear();
    else {
      const value = String(text);
      const item = this.toasts?.push({ ...opts, text: value });
      const level = item?.level ?? opts.level ?? "warning";
      this.log?.(`toast ${level}: ${value}`);
    }
    this.debug?.mark();
    cx?.notify();
  }

  dismissToast(key, cx) {
    if (this.toasts?.dismissKey?.(key)) {
      this.debug?.mark();
      cx?.notify();
    }
  }

  // ---- where this chat lives ---------------------------------------------------

  // This chat's pane, tab and space, or null until known. Never guessed from
  // focus (feedback row 12): lookupPlace() reads it from the layout document.
  findPlace() {
    if (!this.place) return null;
    const p = panes().find((x) => x.pane === this.place.pane);
    if (!p) {
      this.log(`place lost: pane ${this.place.pane} is gone`);
      this.place = null;
      this.placeFrom = null;
      return null;
    }
    if (p.tab !== this.place.tab) { // the pane moved to another tab: it keeps its id
      this.place.tab = p.tab;
      this.place.space = spaces().find((sp) => sp.tabs.some((x) => x.id === p.tab))?.id ?? this.place.space;
    }
    return this.place;
  }

  // Ask the core's layout document which pane has this chat's props. The
  // document may lag a new tab by a moment: tick() asks again until it knows.
  lookupPlace(cx) {
    if (this.placeLooking || Date.now() - (this.placeTried ?? 0) < (this.place ? 600 : 100)) return;
    if (this.place && this.findPlace()) return;
    this.placeLooking = true;
    this.placeTried = Date.now();
    cx.spawn(async (cx) => {
      try {
        const doc = await readDoc();
        this.docPanes = modPanes(doc, MOD);
        this.docAt = Date.now();
        const live = this.docPanes.filter((x) => x.props?.chat === this.chat).find((x) => panes().some((p) => p.pane === x.pane));
        if (live) {
          this.place = { pane: live.pane, tab: live.tab, space: live.space };
          this.placeFrom = "doc";
          this.log(`place: pane ${live.pane} in tab ${live.tab} (layout document)`);
        } else this.placeMisses = (this.placeMisses ?? 0) + 1;
      } catch (e) {
        this.placeError = message(e);
        this.placeErrors = (this.placeErrors ?? 0) + 1;
        if (this.placeErrors === 1) this.log(`layout document: ${this.placeError}`);
        if (this.placeErrors >= 3 && !this.place) this.guessPlace();
      } finally {
        this.placeLooking = false;
      }
      this.debug.mark();
      cx.notify();
      // A new tab's pane reaches the layout document a moment late: ask again soon, not at the next 400 ms tick.
      if (!this.place && !this.findPlace() && Date.now() < this.fastUntil) cx.timer.after(120, (cx) => this.lookupPlace(cx));
    });
  }

  // No layout document (no hc on PATH?): the host's tab label, else the only chat pane.
  guessPlace() {
    if (this.groupMode) return; // no host to read a tab label from
    const mine = panes().filter((p) => p.mod === MOD);
    const hostTab = this.conn.hostTerminal()?.labels?.["herdr.tab"];
    const pane = (hostTab && mine.find((p) => p.tab === hostTab)) || (mine.length === 1 ? mine[0] : null);
    if (!pane || String(pane.tab).includes("/")) return;
    const space = spaces().find((sp) => sp.tabs.some((x) => x.id === pane.tab))?.id;
    if (!space) return;
    this.place = { pane: pane.pane, tab: pane.tab, space };
    this.placeFrom = "guess";
    this.log(`place guessed: pane ${pane.pane} (${this.placeError})`);
  }

  // What the chat is called: the session's name, an extension's title, else
  // the first thing the person asked (trimmed), else "New chat".
  displayName() {
    if (this.groupMode) return GROUP_TITLE;
    const s = this.store.state;
    if (s.sessionName) return s.sessionName;
    if (s.title) return s.title;
    const first = this.store.items.find((it) => it.kind === "user" && (it.text?.trim() || skillsOf(it).length));
    if (first) {
      const line = (first.text.trim() ? first.text : typedText(first)).replace(/<hc [^>]*>|<\/hc>/g, "").trim().split("\n")[0].replace(/\s+/g, " ");
      return line.length > 48 ? line.slice(0, 47).trimEnd() + "…" : line;
    }
    return "New chat";
  }

  // The Herdr tab follows the chat's name while nobody renamed it: only when
  // it's still the agent's id (the launcher's) or the name we gave it last.
  renameTab() {
    const me = this.myPane();
    const name = this.displayName();
    if (!me || name === "New chat") return;
    const tab = spaces().flatMap((sp) => sp.tabs).find((t) => t.id === me.tab);
    if (!tab || tab.name === name) return;
    const ours = PROVIDERS.includes(tab.name) || tab.name === this.tabName || !tab.named; // the launcher names it after the agent
    if (!ours) return;
    const short = name.length > 32 ? name.slice(0, 31).trimEnd() + "…" : name;
    if (tab.name === short) return;
    this.tabName = short;
    run("tab.rename", { id: me.tab, name: short });
  }

  myPane() {
    return this.place ? panes().find((p) => p.pane === this.place.pane) ?? null : null;
  }

  // A Delegated Session promoted into its own Chat tab (`↗ Tab`) publishes where
  // that tab is, so the sidebar's click can focus it. Only the promoted tab
  // view writes its own entry; a Peek dialog never registers.
  registerPromotedTab() {
    if (!this.sub || this.peekMode) return;
    const me = this.myPane();
    const all = shared(PROMOTED_TABS_KEY) ?? {};
    const current = all[this.chat];
    if (!me) {
      if (!current) return;
      const next = { ...all };
      delete next[this.chat];
      setShared(PROMOTED_TABS_KEY, next);
      return;
    }
    if (current?.tab === me.tab && current?.pane === me.pane && current?.terminal === this.sub) return;
    setShared(PROMOTED_TABS_KEY, { ...all, [this.chat]: { tab: me.tab, pane: me.pane, terminal: this.sub } });
  }

  unregisterPromotedTab() {
    if (!this.sub || this.peekMode) return;
    const all = shared(PROMOTED_TABS_KEY) ?? {};
    const current = all[this.chat];
    if (!current || (this.place?.pane && current.pane !== this.place.pane)) return;
    const next = { ...all };
    delete next[this.chat];
    setShared(PROMOTED_TABS_KEY, next);
  }

  hostPane() {
    const term = this.conn.hostTerminal();
    return term ? panes().find((p) => p.terminal === term.address) ?? null : null;
  }

  // Zoom another pane of this tab over the rest (a hand-off's terminal, the
  // editor): one pane fills the tab. The app may not take it while focus is
  // moving, so tick() retries for a few seconds. (pane null: the chat's own.)
  zoomPane(pane, on = true) {
    this.zoomWant = { pane, on, until: Date.now() + 3000, last: 0 };
    this.applyZoom();
  }

  applyZoom() {
    const w = this.zoomWant;
    const me = this.myPane();
    if (!w || !me) return;
    if (focused()?.tab !== me.tab) return; // not while another tab shows
    const target = w.pane ? panes().find((p) => p.pane === w.pane) : me;
    if (!target || Boolean(target.zoomed) === w.on || Date.now() > w.until) {
      this.zoomWant = null;
      return;
    }
    if (Date.now() - w.last < 700) return;
    w.last = Date.now();
    run("pane.zoom", { pane: target.pane });
  }

  // The app hands the keyboard to the pane a moment after pane.focus: take
  // it into the composer (or the open picker / dialog field) then.
  refocus(cx) {
    cx.timer.after(150, () => this.focusInput());
    cx.timer.after(500, () => this.focusInput());
  }

  focusInput() {
    const me = this.myPane();
    if (me && focused()?.tab !== me.tab) return; // never take the keyboard from another tab
    if (this.chatFind?.open) this.chatFind.input?.focus();
    else if (this.picker) this.picker.focus();
    else if (this.store.state.dialog && this.dialog.field && ["input", "editor"].includes(this.store.state.dialog.method)) this.dialog.field.focus();
    else this.composer.focus();
  }

  // Both Chat modes need a clock while a recipient works, even if no provider
  // events arrive. Only notify on second boundaries and while it is useful.
  clockTick() {
    const sec = Math.floor(Date.now() / 1000);
    if (sec === this.lastSec) return false;
    this.lastSec = sec;
    return (!this.groupMode && (this.store.working() || this.store.state.dialog))
      || this.timelineRuns().some((run) => run.status === "starting" || run.status === "running");
  }

  tick(cx) {
    if (this.groupMode) return this.groupTick(cx);
    if (this.autonomous?.isEnabled() && !this.autonomous.looping) this.runAutonomousWatch(cx);
    if (!this.peekMode && !this.findPlace()) this.lookupPlace(cx);
    if (!this.peekMode) this.registerPromotedTab();
    this.applyZoom();
    if (this.store.loaded && !this.sub) this.renameTab();
    const me = this.myPane();
    let changed = false;
    const zk = `${Boolean(me?.zoomed)}:${panes().find((p) => p.tab === me?.tab && p.zoomed)?.pane ?? ""}`;
    if (zk !== this.lastZoomed) { this.lastZoomed = zk; this.debug.mark(); } // the dump shows it
    // Layout moves only while this tab is the shown one: a chat in a
    // background tab must never pull the person over to it.
    const shown = Boolean(me) && focused()?.tab === me.tab;
    if (!this.sub) {
      this.keepPin();
      if (this.healHost(cx)) changed = true;
      if (this.updateTick(shown, cx)) changed = true;
      this.keepHostHidden(me, cx);
      if (this.redirectFocus(cx)) changed = true;
    } else this.contextHostAddress = this.sub;
    this.publishContext(); // keep a terminal key when registration catches up after the snapshot
    if (shown) this.markSeen(me, cx);
    if (this.sub && this.subKey() !== this.lastSubKey) { this.lastSubKey = this.subKey(); changed = true; } // the header bar
    // The hand-off's terminal (in its dialog): finished, back to the chat (the
    // host resumes the agent by itself).
    if (this.handoff?.terminal) {
      const t = terminals().find((x) => x.address === this.handoff.terminal);
      // terminals() learns of a new terminal a moment after hc run returns.
      if (t?.state === "live") this.handoff.seen = true;
      const gone = this.handoff.seen ? t?.state !== "live" : Date.now() - this.handoff.at > 15000;
      if (gone) this.finishHandoff(cx);
    }
    // A reopened chat in a hand-off: its TUI gone (closed while the mod was away), resume;
    // still running but never reported (the mod reloaded before it could), report it.
    if (this.store.loaded && !this.handoffChecked && Date.now() - (this.loadedAt ?? 0) > 1500) {
      this.handoffChecked = true;
      const h = this.store.state.handoff;
      const live = (a) => terminals().some((x) => x.address === a && x.state === "live");
      if (this.store.state.phase === "handoff" && h && !this.handoff) {
        const tui = h.terminal ?? terminals().find((x) => x.state === "live" && x.labels?.["herdr-chat.tui"] === this.chat)?.address ?? null;
        if (h.terminal && !live(h.terminal)) {
          this.log(`the hand-off's terminal ${h.terminal} is gone: resume`);
          this.fire("resume", {}, cx);
        } else if (tui) {
          this.log(`hand-off in ${tui}: reported again`);
          this.req("handoff_started", { terminal: tui }, cx).catch(() => {});
        }
      }
    }
    if (this.olderWanted && !this.loadingOlder && this.conn.status === "connected") this.fetchOlder(cx);
    // The editor, zoomed over the tab; closed, its pane goes (and the zoom with it): back to the chat.
    if (this.editorTerm) {
      const t = terminals().find((x) => x.address === this.editorTerm.address);
      if (t?.state === "live") this.editorTerm.seen = true;
      const tp = !this.editorTerm.focused && panes().find((p) => p.terminal === this.editorTerm.address);
      if (tp && shown) { run("pane.focus", { pane: tp.pane }); this.zoomPane(tp.pane, true); this.editorTerm.focused = true; }
      if (this.editorTerm.seen ? t?.state !== "live" : Date.now() - this.editorTerm.at > 15000) {
        this.editorTerm = null;
        changed = true;
        if (shown) {
          if (me) run("pane.focus", { pane: me.pane });
          this.refocus(cx);
        }
      }
    }
    if (this.conn.status === "connected" && this.store.loaded) this.syncTheme(cx);
    if (this.svgWanted?.size) this.loadSizes(cx);
    if (Date.now() - (this.sweptAt ?? 0) > 30000) this.sweepOrphans(cx);
    if (this.clockTick()) changed = true;
    if (this.copiedAt.size) for (const [k, at] of this.copiedAt) if (Date.now() - at > 1500) {
      this.copiedAt.delete(k);
      changed = true;
      if (k.startsWith("code:")) this.setCodeProps(k.slice(5), null, cx);
    }
    if (this.toasts?.tick(Date.now())) changed = true;
    if (this.confirmClose && Date.now() - this.confirmClose > 10000) { this.confirmClose = null; changed = true; }
    if (this.store.state.dialog?.timeoutAt) changed = true;
    if (changed) { this.debug.mark(); cx.notify(); }
  }

  // ---- the host's pane ------------------------------------------------------------

  // Feedback row 12: a host that sits in another tab (labeled for it, or its
  // pane there in the layout document) is restarted in this chat's own tab,
  // on the same session (the registry keeps it). Only once the place is
  // certain (the layout document). The new host gets a new hidden pane.
  healHost(cx) {
    // The old host, shutting down, can still take a reconnect (its welcome clears
    // autoStart): once its terminal has ended, start the new one for certain.
    const hl = this.healing;
    // An old host that said bye but hangs on its way out (hosts before 0.3 waited on their clients): ended for it.
    if (hl && !hl.restarted && !hl.killed && Date.now() - hl.at > 5000 && this.conn.status !== "connected" && terminals().some((t) => t.address === hl.terminal && t.state === "live")) {
      hl.killed = true;
      this.log(`the old host ${hl.terminal} didn't end after its shutdown: killing it`);
      run("terminal.kill", { terminal: hl.terminal });
    }
    if (hl && !hl.restarted && !terminals().some((t) => t.address === hl.terminal && t.state === "live") && this.conn.status !== "connected") {
      hl.restarted = true;
      this.byeAt = null; // (its bye was ours, not another chat's)
      this.conn.restart();
      this.log(`the old host ${hl.terminal} ended: starting its replacement`);
    }
    const term = this.conn.hostTerminal();
    if (term?.parent) return false; // a sub-agent is its parent's: never restarted from here
    const label = term?.labels?.["herdr.tab"];
    const docTab = this.hide?.terminal === term?.address ? this.hide?.tab : null;
    const tab = label || docTab;
    if (!term || !tab || this.placeFrom !== "doc" || !this.place || tab === this.place.tab) return false;
    if (this.healing && Date.now() - this.healing.at < 15000) return false;
    this.healed = (this.healed ?? 0) + 1;
    this.log(`host ${term.address} sits in tab ${tab}, not this chat's ${this.place.tab}: restarting it here on the same session`);
    this.replaceHost(term, tab, cx);
    return true;
  }

  // A new host on the same session (the registry keeps it): the old one shuts
  // down (killed if it doesn't answer), and healHost starts the new one once
  // the old terminal has ended. `from`: why, for the dump (a tab, "update").
  replaceHost(term, from, cx) {
    this.healing = { at: Date.now(), from, terminal: term.address, oldPid: this.conn.welcome?.host?.pid ?? null };
    this.conn.restart();
    const kill = () => run("terminal.kill", { terminal: term.address });
    if (this.conn.status === "connected") this.req("shutdown", {}, cx, { timeout: 5000 }).catch(kill);
    else kill();
  }

  // The chat is in the agents list as its host's terminal, and a pin is the terminal's: it would
  // end with it. So the chat remembers its host's pin and gives it to the next host, however the
  // old one ended (an update, healHost, a crash).
  keepPin() {
    const term = this.conn.hostTerminal();
    this.contextHostAddress = term?.address ?? null;
    const a = term && agents().find((x) => x.address === term.address);
    if (!a) return;
    const p = this.pin;
    if (p && p.terminal !== a.address && p.pinned && !a.pinned) {
      this.log(`host ${a.address} replaced ${p.terminal}: pinned as it was`);
      run("terminal.pin", { terminal: a.address, pinned: true });
      this.pin = { terminal: a.address, pinned: true };
      return;
    }
    if (!p || p.terminal !== a.address || p.pinned !== a.pinned) this.pin = { terminal: a.address, pinned: a.pinned };
  }

  // A replacement host is on its way (replaceHost): the old one's bye and welcome are ours.
  replacing() {
    return Boolean(this.healing && !this.healing.restarted);
  }

  // A host older than the install (update.js): restart it once the person asked and the chat is quiet
  // (asked for every chat: once it's also on screen). `shown`: this chat's tab is the one showing.
  updateTick(shown, cx) {
    if (this.conn.status !== "connected" || !this.store.loaded) return false;
    const host = this.conn.hostTerminal();
    if (!this.updater.due({ welcome: this.conn.welcome, state: this.store.state, host, replacing: this.replacing(), shown })) return false;
    this.replaceHost(host, "update", cx);
    return true;
  }

  // Feedback row 11 (docs/dev/research/split-glitch.md): the host's pane stays in
  // the chat's tab for the chat's whole life, hidden (hostpane.js), so a
  // split is one ordinary reflow and the chat stays in Herdr's agents list.
  // A new host (started without herdr.* labels) gets a hidden node, then its
  // labels; a host that shows (an older chat's, a client that dropped the
  // flag) gets the flag; a parked one (an older chat's) gets a node. The
  // document is checked when the tab's panes change, and every 5 s while
  // the tab shows (30 s when it doesn't), and written only when the tab is quiet. If the flag can't be written or
  // doesn't stick, the pane is resized to 0 px instead (fallbackHide).
  keepHostHidden(me, cx) {
    const term = this.conn.hostTerminal();
    if (!me || !term || this.placeFrom !== "doc" || !this.place) return;
    let h = this.hide;
    if (h?.terminal !== term.address) {
      h = this.hide = { terminal: term.address, at: Date.now(), pane: null, tab: null, hidden: null, checkedAt: 0, writes: [], errors: 0, stale: true };
      this.fastUntil = Date.now() + FAST_MS;
      this.debug.mark();
    }
    const sig = panes().filter((p) => p.tab === me.tab).map((p) => p.pane).sort().join(",");
    if (sig !== this.tabSig) { this.tabSig = sig; this.tabSigAt = Date.now(); h.stale = true; }
    // Quiet: no pane moved in this tab in the last 400 ms, and no pane or tab anywhere in the last second (see beforeAppRead).
    const world = `${spaces().flatMap((s) => s.tabs.map((t) => t.id)).join(",")}|${panes().map((p) => p.pane).join(",")}`;
    if (world !== this.worldSig) { this.worldSig = world; this.worldSigAt = Date.now(); }
    const quiet = Date.now() - (this.tabSigAt ?? 0) > 400 && Date.now() - (this.worldSigAt ?? 0) > 1000;
    // Another client can drop the flag without moving a pane: checked every 5 s while the tab shows.
    const period = focused()?.tab === me.tab ? 5000 : 30000;
    const due = h.stale || h.hidden !== true || Date.now() - h.checkedAt > period;
    if (h.busy || !quiet || !due || Date.now() - h.checkedAt < 300) return;
    h.busy = true;
    h.stale = false;
    cx.spawn(async (cx) => {
      try {
        const { value } = await getDoc();
        const at = locate(value, this.chat, term.address);
        h.checkedAt = Date.now();
        const was = h.hidden;
        h.pane = at.host?.pane ?? null;
        h.tab = at.host?.tab ?? null;
        h.hidden = at.host ? at.host.hidden : null;
        if (was !== h.hidden) this.log(`host ${term.address}: ${at.host ? `pane ${at.host.pane}${at.host.hidden ? ", hidden" : ", shown"}` : "no pane"} in the layout document`);
        // No pane of this chat in the document: closing, or not written yet. Never write then.
        if (!at.chat || at.chat.tab !== this.place.tab) return;
        if (this.fallback?.terminal === term.address) return this.fallbackHide(term, null, cx, at.host?.px);
        if (at.host && at.host.tab !== this.place.tab) return; // another tab's: healHost restarts it here
        if (!h.hidden) {
          const recent = h.writes.filter((t) => Date.now() - t < 20000);
          if (recent.length >= 3) return this.fallbackHide(term, `the hidden flag didn't stick (${recent.length} writes in 20 s)`, cx);
          // The app's own change goes first; after ~20 s of that (a mismatch inStep can't explain), write anyway.
          const r = await hideHost(this.place.tab, term.address, { force: Boolean(h.waitingSince) && Date.now() - h.waitingSince >= 20000, beforeWrite: () => this.beforeAppRead(term.address, cx) });
          if (r.did === "waiting") {
            h.waits = (h.waits ?? 0) + 1;
            h.waitingSince ??= Date.now();
            h.stale = true;
            if (Date.now() - h.waitingSince >= 20000 && !h.forceLogged) {
              h.forceLogged = true;
              this.log(`host ${term.address}: the layout document still differs from the app's tabs: writing anyway`);
            }
            return;
          }
          h.waitingSince = null;
          h.forceLogged = false;
          h.writes.push(Date.now());
          h.stale = true; // read it back
          this.log(`host ${term.address}: ${r.did === "added" ? `hidden pane ${r.pane} added` : r.did === "flagged" ? `pane ${r.pane} hidden` : `pane ${r.pane} already hidden`} (layout document)`);
          return;
        }
        h.errors = 0;
        // In the document, hidden: now its labels, so `hc ls` and every client agree where it is.
        // (A host labeled for another tab is healHost's.)
        if (!term.labels?.["herdr.tab"] && !h.labeling) {
          h.labeling = true;
          const { space, tab } = this.place;
          const r = await hc(["label", term.address, `herdr.space=${space}`, `herdr.tab=${tab}`]);
          h.labeling = false;
          if (r.code !== 0) this.log(`hc label ${term.address}: ${(r.stderr || r.stdout).trim()}`);
          else this.log(`host ${term.address}: labeled for tab ${tab}`);
        }
        // An older chat was zoomed over its host: the host hidden now, the zoom has nothing to hide.
        // (Once, while its tab shows: layout moves never happen in a background tab.)
        const mine = this.myPane();
        if (!this.unzoomed && mine && focused()?.tab === mine.tab && !this.handoff && !this.editorTerm && this.store.state.phase !== "handoff") {
          this.unzoomed = true;
          const others = panes().filter((p) => p.tab === mine.tab && p.pane !== mine.pane && p.pane !== h.pane);
          if (mine.zoomed && !others.length) { this.log("the host is hidden: the chat's zoom goes"); this.zoomPane(null, false); }
        }
      } catch (e) {
        h.errors++;
        h.error = message(e);
        this.log(`hiding the host ${term.address}: ${h.error}`);
        if (h.errors >= 3) this.fallbackHide(term, `the layout document can't be written: ${h.error}`, cx);
      } finally {
        h.busy = false;
        this.debug.mark();
        cx.notify();
      }
    });
  }

  // The app reads the layout document once per loop of its own (500 ms
  // apart). A change it makes between a write of ours and that read is lost:
  // its own write then conflicts, and it takes our document instead ("Layout
  // changed elsewhere": a tab just opened with a mod in it is gone). So the
  // write is rare (once per host), waits for a second with no tab or pane
  // moving, and lands just before the app's next read: a label written now
  // shows in terminals() when the app's loop takes it in, and the next loop
  // runs about 500 ms later. The write's process is started ahead and sends
  // at that time (hostpane.js rpc `at`), so its start-up doesn't push it
  // past the read. A host that can't take the label (it just ended) gets no write.
  async beforeAppRead(address, cx) {
    const n = String(Date.now());
    const r = await hc(["label", address, `herdr-chat.sync=${n}`]);
    if (r.code !== 0) return false;
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      if (terminals().find((t) => t.address === address)?.labels?.["herdr-chat.sync"] === n) {
        this.phased = (this.phased ?? 0) + 1;
        return Date.now() + APP_READ_AFTER_ECHO;
      }
      await cx.sleep(10);
    }
    this.unphased = (this.unphased ?? 0) + 1; // no echo: written anyway
    return null;
  }

  // The fallback (split-glitch.md §4-E): the host's pane at 0 px
  // (layout.resize, a documented command), an 8 px seam instead of a hidden
  // pane. Never parked. A host without a pane is labeled for this tab first,
  // so the app adopts it.
  fallbackHide(term, reason, cx, px = null) {
    if (reason && this.fallback?.terminal !== term.address) {
      this.fallback = { terminal: term.address, reason, at: Date.now(), resized: null, resizedAt: 0 };
      this.log(`fallback for the host ${term.address}: ${reason}`);
      this.noticeFallback(reason);
    }
    const f = this.fallback;
    const pane = panes().find((p) => p.terminal === term.address);
    if (!pane) {
      if (term.labels?.["herdr.tab"] || f.labeled) return;
      f.labeled = true;
      const { space, tab } = this.place;
      cx.spawn(async () => { await hc(["label", term.address, `herdr.space=${space}`, `herdr.tab=${tab}`]); });
      return;
    }
    if (px === 0 || (f.resized === pane.pane && Date.now() - f.resizedAt < 3000)) return; // (px: what the document says)
    f.resized = pane.pane;
    f.resizedAt = Date.now();
    run("layout.resize", { id: pane.pane, px: 0 });
    this.log(`fallback: the host's pane ${pane.pane} resized to 0 px`);
  }

  // The fallback's notice: once per Herdr version (shared, so not once per
  // chat), naming the likely cause: the hidden flag is a Herdr internal.
  noticeFallback(reason) {
    let version = null;
    try { version = updates()?.app?.version ?? null; } catch {}
    const key = "chat.hiddenPaneFallback";
    if (shared(key) === (version ?? "unknown")) return;
    setShared(key, version ?? "unknown");
    notify({
      title: "Chat",
      body: `Herdr${version ? ` ${version}` : ""} changed how panes hide; the chat uses a fallback: the agent's terminal sits in a thin seam at the tab's edge. (${reason})`,
      level: "warning",
    });
  }

  // Any route to the agent (the agents list, agent.next, a notification)
  // lands on the host's hidden pane: give the chat the focus back at once.
  // From render too (focused() changes re-render), not only the 400 ms tick.
  redirectFocus(cx) {
    const me = this.myPane();
    const host = this.hostPane();
    if (!me || !host || host.tab !== me.tab || focused()?.pane !== host.pane || this.handoff) return false;
    if (Date.now() - (this.redirectAt ?? 0) < 250) return false;
    this.redirectAt = Date.now();
    this.redirects = (this.redirects ?? 0) + 1;
    run("pane.focus", { pane: me.pane });
    this.refocus(cx);
    return true;
  }

  // Herdr marks an agent seen only when its terminal is drawn, and the host
  // never is: while the person looks at the chat (the window active, its tab
  // shown), the host's turn is labeled seen (herdr.seen, shared by every
  // client), so "done" becomes "idle" as for any agent you look at.
  markSeen(me, cx) {
    const term = this.conn.hostTerminal();
    if (!term || term.turn == null || !appWindow()?.active || focused()?.tab !== me.tab) return;
    const key = `${term.address}:${term.turn}`;
    if (String(term.labels?.["herdr.seen"] ?? "") === String(term.turn) || this.seenSent === key) return;
    this.seenSent = key;
    cx.spawn(async () => {
      const r = await hc(["label", term.address, `herdr.seen=${term.turn}`]);
      if (r.code !== 0) { this.seenSent = null; this.log(`hc label herdr.seen: ${(r.stderr || r.stdout).trim()}`); }
    });
  }

  // A host terminal that shouldn't run, ended once two checks 30 s apart agree:
  // - an orphan: its chat has no pane any more, and it didn't end itself
  //   (host/panewatch.ts): a host from before that, one whose chat's pane closed
  //   before it ever saw it (never armed), one whose watch couldn't reach the core;
  // - a duplicate: a second host of a chat whose registry names another live
  //   host (from before a host refused to be a chat's second, host/claim.ts);
  // - the shell herdr-core restored in a host's place.
  sweepOrphans(cx) {
    this.sweptAt = Date.now();
    cx.spawn(async () => {
      let doc;
      try { doc = await readDoc(); } catch { return; }
      if (!doc?.spaces) return;
      this.docPanes = modPanes(doc, MOD);
      this.docAt = Date.now();
      const chats = new Set(); // single-provider Chats with a pane
      const groups = new Set(); // open Group Chats: their members stay warm while they are
      for (const x of this.docPanes) {
        const chat = x.props?.chat;
        if (!chat) continue;
        if (x.props?.mode === "group") groups.add(chat);
        else chats.add(chat);
      }
      const registries = new Map(); // chat → its registry entry, read once per sweep
      const toEnd = new Map(); // terminal → why it goes
      for (const t of terminals()) {
        const chat = t.labels?.["herdr-chat.chat"];
        if (t.state !== "live" || !chat) continue;
        // A Group Member is nobody's child by design: only a Group Chat pane keeps
        // it alive, and with none open it is an orphan (spec #34 2C).
        let why = null;
        if (t.labels?.["herdr-chat.role"] === "group-member") {
          why = memberOrphanReason(t, groups);
          if (!why) continue;
        } else {
          // A sub-agent (a parent, or the launcher's role=subagent) has no pane by design and is its parent's.
          if (runsHost(t) && (t.parent || t.labels?.["herdr-chat.role"] !== "host")) continue;
          if (!runsHost(t)) why = `${t.address} is a shell restored in chat ${chat}'s host's place`;
          else if (!chats.has(chat)) why = `orphan host ${t.address} (chat ${chat} has no pane)`;
          else {
            if (!registries.has(chat)) registries.set(chat, await readRegistry(chat));
            const host = registeredHost(registries.get(chat));
            if (host && host.address !== t.address) why = `${t.address} is a second host of chat ${chat} (its registry names ${host.address})`;
          }
        }
        if (!why) continue;
        toEnd.set(t.address, why);
        if (this.orphans?.get(t.address) !== why) continue;
        this.log(`${why}: ending it`);
        run("terminal.kill", { terminal: t.address });
      }
      this.orphans = toEnd;
      // The host removes the attachments of chats closed while their host was down (protocol.md
      // "Attachments"). An older host has no sweep_attachments: req logs it. A Group
      // Chat view has no Primary host of its own to ask.
      if (this.conn?.status === "connected") this.req("sweep_attachments", { open: [...chats] }).catch(() => {});
    });
  }

  // ---- records ------------------------------------------------------------------

  // Finished code blocks become retained views (codeview.js): made here, in
  // the record handler (never in render), updated when their props change.
  syncCode(cx) {
    const seen = new Set();
    const items = this.store.items;
    for (let i = Math.max(0, items.length - 400); i < items.length; i++) {
      const it = items[i];
      if (it.kind !== "assistant" || !it.blocks?.length) continue;
      const last = it.blocks.length - 1;
      it.blocks.forEach((b, k) => {
        // Markdown: once the stream moved past it. Code: once its fence closed.
        if (b.type === "markdown" ? it.streaming && k === last : b.type !== "code" || b.open) return;
        const key = `${it.id}:${k}`;
        seen.add(key);
        this.setCodeProps(key, b, cx);
      });
    }
    for (const [k, v] of this.codeViews) if (!seen.has(k)) { v.entity.release(); this.codeViews.delete(k); this.codeSel.delete(k); }
  }

  setCodeProps(key, b, cx) {
    const cur = this.codeViews.get(key);
    const block = b ?? cur?.block;
    if (!block) return;
    const props = block.type === "markdown" ? { owner: this.uid, key, markdown: block.text ?? "", id: `md-${key.replace(":", "-")}` }
      : { owner: this.uid, key, lang: block.lang ?? null, code: block.code ?? "", lines: block.lines ?? null,
        full: this.expanded.has(`code:${key}`), source: this.expanded.has(`src:${key}`), copied: this.copiedAt.has(`code:${key}`) };
    if (!cur) {
      if (!cx?.new) return;
      this.codeViews.set(key, { entity: cx.new(CodeView, props), props, block });
      return;
    }
    const p = cur.props;
    if (p.markdown === props.markdown && p.code === props.code && p.lang === props.lang && p.full === props.full && p.source === props.source && p.copied === props.copied && (p.lines?.length ?? 0) === (props.lines?.length ?? 0)) return;
    cur.props = props;
    cur.block = block;
    cur.entity.set_props(props);
  }

  // set_theme (protocol v2): the colors the host draws mermaid SVGs with.
  // After each connect, and whenever theme() changes.
  syncTheme(cx) {
    const t = theme();
    const colors = { background: t.background, foreground: t.foreground, muted: t.muted, border: t.border, accent: t.accent };
    for (let i = 0; i < 16; i++) colors[`ansi${i}`] = t[`ansi${i}`];
    const dark = Boolean(settings()?.dark ?? true);
    const key = `${this.conn.connects}:${JSON.stringify(colors)}:${dark}`;
    if (key === this.themeSent) return;
    this.themeSent = key;
    this.req("set_theme", { colors, dark }, cx).then(() => { this.themeOk = true; }, () => { this.themeOk = false; });
  }

  onRecord(rec, cx) {
    if (rec.t === "welcome") {
      cx.spawn(async (cx) => {
        const note = await this.updater.onWelcome(rec, this.healing?.oldPid);
        if (note) this.flash(note, cx, { level: "info", key: "restart" });
        this.debug.mark();
        cx.notify();
      });
    } else if (rec.t === "snapshot") {
      this.store.snapshot(rec);
      const changed = this.store.held
        ? this.asyncQuestions?.setScope(this.store.state.sessionFile)
        : this.asyncQuestions?.snapshot(this.store.items, this.store.state.sessionFile);
      if (changed || this.editorScopePending) this.editorAcked = null;
      this.editorScopePending = false;
      this.loadedAt = Date.now();
      if (!this.cwd) this.cwd = this.store.state.cwd;
      this.full.clear();
      this.afterState(cx, { snapshot: true });
      this.syncCode(cx);
      this.syncAgentScrolls();
    } else if (rec.t === "patch") {
      if (!this.store.patch(rec)) {
        this.log(`seq gap at ${rec.seq} (had ${this.store.seq}): resync`);
        this.conn.resync();
        return;
      }
      if (this.asyncQuestions?.patch(this.store.held ? {} : rec, this.store.state.sessionFile)) this.editorScopePending = true;
      if (this.editorScopePending && Object.prototype.hasOwnProperty.call(rec.state ?? {}, "editorText")) {
        this.editorAcked = null;
        this.editorScopePending = false;
      }
      if (rec.state) this.afterState(cx);
      else if (rec.upsert?.length || rec.remove?.length) this.observePrimaryQueue(cx);
      if (rec.upsert?.some((it) => it.kind === "assistant" && it.blocks)) this.syncCode(cx);
      this.syncAgentScrolls();
    } else if (rec.t === "toast") {
      const toastLevel = rec.level === "warning" ? "warning" : rec.level === "error" ? "error" : "info";
      this.flash(rec.text, cx, { level: toastLevel });
    } else if (rec.t === "bye") {
      this.log(`bye: ${rec.reason}`);
      // Closed on purpose: another chat took the session over (not our own replaceHost).
      if (rec.reason === "shutdown" && !this.replacing()) {
        this.byeAt = Date.now();
        this.observePrimaryQueue(cx, { hostStopped: true });
      }
    }
  }

  afterState(cx, { snapshot = false } = {}) {
    const s = this.store.state;
    const file = typeof s.sessionFile === "string" && s.sessionFile ? s.sessionFile : null;
    if (!this.sub && file) this.syncRewindDraftScope(file, cx);
    const wasBound = this.primaryQueueBindingInitialized;
    const previousFile = this.primaryQueueSessionFile;
    this.syncPrimaryQueueScope(file);
    const rewindScopeMove = this.rewindPending && this.rewindPending.oldSessionFile === previousFile && previousFile !== file;
    const scopeChanged = wasBound && previousFile !== null && previousFile !== file && !rewindScopeMove;
    // Toast session binding is tracked independently from the primary queue
    // scope: syncPrimaryQueueScope() returns early in sub views (Peek and
    // promoted Delegated Session tabs), which must also clear stale toasts on
    // a genuine session switch while preserving them on initial binding and
    // during a rewind scope move.
    if (!this.groupMode) {
      const toastWasBound = this.toastSessionBound === true;
      const previousToastFile = this.toastSessionFile ?? null;
      const toastRewindMove = this.rewindPending && this.rewindPending.oldSessionFile === previousToastFile && previousToastFile !== file;
      const toastScopeChanged = toastWasBound && previousToastFile !== null && previousToastFile !== file && !toastRewindMove;
      // /clone-session moves this Chat to the cloned session file while the
      // loading toast must survive to morph in place into success/error.
      if (toastScopeChanged && !this.cloningSession) this.toasts?.clear();
      this.toastSessionFile = file;
      this.toastSessionBound = true;
    }
    this.observePrimaryQueue(cx, { snapshot, scopeChanged });
    // The Primary Agent's native session file scopes its delegations: `/new`
    // and a `/resume` pick move the timeline to the arriving scope and save the
    // leaving one, so two primary conversations never see each other's cards.
    if (this.delegation) {
      const previous = this.primarySessionFile;
      if (file !== previous) {
        if (this.rewindPending && this.rewindPending.oldSessionFile === previous) {
          this.rewindPending.newSessionFile = file;
        } else {
          this.primarySessionFile = file;
          cx.spawn(async (cx) => {
            // The first binding (previous === null) is the same conversation
            // continuing; only a real /new or /resume moves the window.
            if (previous !== null) await this.autonomous?.sessionChanged();
            try {
              await this.delegation.setPrimarySession(file);
            } catch (e) {
              this.log(`delegations scope: ${message(e)}`);
            }
            // Runs retired with the leaving scope can never reach a terminal
            // transition: release their concurrent slots now.
            this.autonomous?.reapRuns(this.delegation.runs);
            this.syncAgentScrolls();
            this.debug.mark();
            cx.notify();
          });
        }
      }
    }
    // A permission or questions card leaves the keyboard in the composer
    // (number keys, Enter and Esc answer while it's empty).
    this.dialog.sync(s.dialog);
    this.composer.dialogKeys = s.dialog?.method === "select" || s.dialog?.method === "confirm";
    this.composer.askCard = s.dialog?.method === "permission" || s.dialog?.method === "questions" ? s.dialog.method : null;
    if (!this.editorScopePending && s.editorText != null && s.editorText !== this.editorAcked) {
      // The host piles up text until it is acknowledged: only what this view hasn't added yet goes in.
      const added = this.editorAcked && s.editorText.startsWith(`${this.editorAcked}\n\n`) ? s.editorText.slice(this.editorAcked.length + 2) : s.editorText;
      this.editorAcked = s.editorText;
      const returnedToQueue = this.primaryRejectEditorText === s.editorText;
      this.primaryRejectEditorText = null;
      if (!returnedToQueue) {
        const remaining = this.asyncQuestions?.restoreEditorText(added) ?? added;
        if (remaining) this.toComposer(remaining);
      }
      this.req("ack_editor_text", {}, cx);
    } else if (!this.editorScopePending && s.editorText == null) this.editorAcked = null;
    if (this.composer.menu?.kind === "slash") this.updateMenu(cx);
    // The strip's steps stay open while the same plan is on, not for the next one.
    if (!samePlan(this.planShown, s.plan)) this.planOpen = false;
    this.planShown = s.plan;
    this.publishContext();
  }

  publishContext() {
    if (this.groupMode) return; // member hosts publish their own context (T4)
    const s = this.store.state;
    this.contextPublisher?.publish({ usage: s.usage, model: s.model, terminalAddress: this.contextHostAddress ?? null, telemetry: s.telemetry });
  }

  // ---- ops ------------------------------------------------------------------------

  req(op, args = {}, cx, opts) {
    const at = Date.now();
    const entry = { op, at, ok: null };
    this.ops.push(entry);
    if (this.ops.length > 40) this.ops.shift();
    return this.conn.req(op, args, opts).then((data) => {
      entry.ok = true;
      entry.data = data;
      this.debug.mark();
      return data;
    }, (e) => {
      entry.ok = false;
      entry.error = message(e);
      this.log(`${op} failed: ${message(e)}`);
      this.debug.mark();
      throw e;
    });
  }

  // Run an op from an event: errors go to the in-pane toast stack.
  fire(op, args, cx, then, onFailure) {
    cx.spawn(async (cx) => {
      try {
        const d = await this.req(op, args, cx);
        then?.(d, cx);
      } catch (e) {
        onFailure?.(e, cx);
        this.flash(`${op}: ${message(e)}`, cx, { level: "error" });
      }
      cx.notify();
    });
  }

  // Text (and image chips) handed back to the composer: a queued message taken out to edit, a send
  // the agent rejected, text the host returns (`editorText`). It goes after what is typed there,
  // never over it.
  toComposer(text, images = [], quotes = []) {
    // Text the host hands back may still carry the structured Quote Chip blocks
    // of a rejected send: they return to the tray, never as raw markup in the input.
    const visible = typeof text === "string" ? stripClientEnvelopes(text) : text;
    const parsed = typeof visible === "string" && visible.includes(QUOTE_HEADER) ? parseQuotedMessage(visible) : null;
    const body = parsed?.quotes.length ? parsed.instruction : visible;
    const now = this.composer.value.replace(/\s+$/, "");
    if (body) this.composer.set(now.trim() ? `${now}\n\n${body}` : body);
    for (const im of images) this.composer.addChip(im.path, { size: im.size ?? null });
    for (const quote of [...(parsed?.quotes ?? []), ...quotes]) this.composer.addQuote(quote);
    this.composer.focus();
  }

  answerAsyncQuestion(id, answers, cx) {
    if (!this.guardRewindPending("answer a question", cx)) return;
    const attempt = this.asyncQuestions?.begin(id, answers);
    if (!attempt) return;
    this.debug.mark();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const result = await this.req("send", { text: attempt.text, mode: "auto" }, cx, { timeout: 90_000 });
        this.asyncQuestions?.sent(attempt, result);
      } catch (e) {
        if (this.asyncQuestions?.failed(attempt)) this.flash(`send: ${message(e)}${e instanceof NotTaken ? "" : " (it may have been sent)"}`, cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // `mode`: "auto" (Enter: normal send or queue admission) or "followUp" (Alt+Enter: after this run).
  // A follow-up taken out of its lane for editing goes back to it on Enter (its lane never changes implicitly).
  send(cx, mode = "auto", options = {}) {
    if (this.editingSendQueue && !this.queueEditTargetMatches(this.composer.delegationTarget())) {
      this.flash("Cancel this edit before changing its recipient", cx, { level: "warning" });
      return false;
    }
    const rewindCommand = /^\/rewind(?:\s+([\s\S]*))?$/i.exec(this.composer.value.trim());
    if (rewindCommand) {
      if (this.rewindBlocked) return this.retryBlockedRewind(cx);
      if (rewindCommand[1]?.trim() || this.composer.chips.length || this.composer.quotes.length) {
        this.flash("Use /rewind on its own, without attachments or Quote Chips", cx, { level: "warning" });
        return false;
      }
      return this.openRewindPicker(cx, this.composer.draft());
    }
    const localCommand = /^\/(\S+)/.exec(this.composer.value.trim())?.[1];
    if (!["copy", "transcript", "resume", "fork"].includes(localCommand)
      && !this.guardRewindPending("send a message", cx)) return false;
    if (this.rewindBlocked) {
      this.flash(`The ${this.providerName()} history needs to be reloaded before sending`, cx, { level: "warning" });
      return false;
    }
    if (this.groupMode) return this.sendMember(cx, mode, options);
    // A leading provider pill sends a separate delegated task. It never enters
    // the primary agent's queue or transcript.
    if (this.composer.delegationTarget()) {
      if (this.delegation) return this.sendDelegation(cx, mode, options);
      // A child/peek view can never route a pill. Preserve its visible text as
      // an ordinary prompt if a stale or externally restored pill reaches it.
      this.composer.demoteDelegation();
    }
    const editing = this.editingQueued;
    if (mode === "auto" && editing?.lane === "followUp") mode = "followUp";
    this.editingQueued = null;
    // The draft as typed (its skill pills as `/skill:…`, its chips, its Quote Chips), for when the send fails.
    const draft = {
      text: this.composer.value.replace(/\s+$/, ""),
      images: this.composer.chips.map((c) => ({ path: c.path, size: c.size })),
      quotes: [...(this.composer.quotes ?? [])],
    };
    const instruction = this.composer.message().replace(/\s+$/, "");
    // Attached Quote Chips travel as structured context beside the instruction.
    // The guard keeps the plain-send path free of the quote assembler.
    let text = (draft.quotes.length ? composeOutgoingMessage(instruction, draft.quotes) : instruction).replace(/\s+$/, "");
    const images = draft.images.map((c) => c.path);
    if (!text.trim() && !images.length) return;
    const m = /^\/(\S+)\s*([\s\S]*)$/.exec(instruction.trim());
    // /reload on a host older than the install restarts the host, not just the agent.
    if (m?.[1] === "reload" && !images.length && this.updater.canRestart(this.conn.welcome)) {
      this.composer.clear();
      this.updater.want();
      const quietNow = quiet(this.store.state, this.conn.hostTerminal()?.address);
      return this.flash(quietNow ? `Restarting on ${this.updater.label()}` : `Restarts on ${this.updater.label()} when ${this.providerName()} is done`, cx, { level: "info", key: "restart" });
    }
    const cmd = m && !images.length ? this.commandList().find((c) => c.name === m[1]) : null;
    if (cmd?.handler === "client") {
      this.composer.clear();
      this.clientCommand(m[1], m[2].trim(), cx);
      return;
    }
    // A host builtin (/new, /compact) is not a conversation turn: never consume
    // the one-shot directive on it. Ordinary and leading-/skill messages append
    // the directive after the body, preserving the host's leading `/skill`
    // parser, and restore it when the send is definitively not taken.
    const hostBuiltin = Boolean(m && !images.length && cmd?.source === "builtin");
    if (!hostBuiltin) {
      const savedRewindDraft = this.rewindDraftActive;
      const savedRewindDraftKey = this.rewindDraftKey;
      this.rewindDraftActive = false;
      let admitted = false;
      try {
        admitted = this.admitSend({
          recipientId: this.sub && this.peekRecipientId ? this.peekRecipientId : this.primaryQueueRecipientId,
          route: this.sub && this.peekRecipientId?.startsWith("group:") ? "group"
            : this.sub && this.peekRecipientId ? "delegated" : "primary",
          target: this.sub ? this.peekRecipientTarget : null,
          text,
          rawText: instruction,
          images: draft.images,
          quotes: draft.quotes,
          mode,
          sendNow: options.sendNow === true,
          editing: this.editingSendQueue ?? null,
          cx,
        });
      } catch (error) {
        this.rewindDraftActive = savedRewindDraft;
        throw error;
      }
      if (savedRewindDraft) {
        if (admitted) {
          if (savedRewindDraftKey) this.rewindAliases.clearDraft(savedRewindDraftKey).catch((error) => this.log(`rewind draft cleanup: ${message(error)}`));
          this.rewindDraftLastSnapshot = null;
        }
        else this.rewindDraftActive = true;
      }
      return admitted;
    }
    const keepRewindDraftForSessionSwitch = this.rewindDraftActive && /^(?:new|resume)$/i.test(m?.[1] ?? "");
    const savedRewindDraftActive = this.rewindDraftActive;
    if (keepRewindDraftForSessionSwitch) this.rewindDraftActive = false;
    this.composer.clear();
    if (keepRewindDraftForSessionSwitch) this.rewindDraftActive = savedRewindDraftActive;
    this.timeline.toBottom();
    // A failed send's draft goes back to the composer (a rejection after the host answered `pending`
    // comes back as `editorText` instead). A send that timed out or lost the link may have gone through
    // all the same: the draft comes back, with a warning.
    const sendTimeout = 90_000; // past the host's wait for a starting agent (2 × 30 s) and its 1.5 s for the reply
    cx.spawn(async (cx) => {
      try {
        await this.req("send", { text, ...(images.length ? { images } : {}), mode }, cx, { timeout: sendTimeout });
      } catch (e) {
        this.toComposer(draft.text, draft.images, draft.quotes);
        this.editingQueued ??= editing;
        this.flash(`send: ${message(e)}${e instanceof NotTaken ? "" : " (it may have been sent)"}`, cx, { level: "error" });
      }
      cx.notify();
    });
  }

  // `mode`: "auto" (Enter: normal send or queue admission) or "followUp" (Alt+Enter:
  // after this run). A leading target pill dispatches to a Delegated Session.
  sendDelegation(cx, mode = "auto", options = {}) {
    if (!this.delegation) return;
    const draft = this.composer.draft();
    const instruction = (draft.message ?? "").replace(/\s+$/, "");
    // Quote Chips hand Primary Agent replies and earlier results to this
    // Delegation Run as structured context; the prompt alone travels otherwise.
    const text = (draft.quotes?.length ? composeOutgoingMessage(instruction, draft.quotes) : instruction).replace(/\s+$/, "");
    const images = draft.images.map((image) => image.path);
    if (!text.trim() && !images.length) return;
    const pendingDraft = this.composer.holdDraft(draft);
    this.composer.clear();
    this.timeline.toBottom();
    cx.spawn(async (cx) => {
      try {
        const resolved = this.editingSendQueue?.route === "delegated"
          ? { recipientId: this.editingSendQueue.recipientId, target: this.editingSendQueue.target }
          : await this.delegation.resolveRecipient(draft, { create: true });
        if (!resolved) throw new Error("That Delegated Session is no longer available");
        const target = resolved.target ?? draft;
        this.admitSend({
          recipientId: resolved.recipientId ?? delegatedRecipientId(target.sessionId), route: "delegated",
          target, text, rawText: instruction, images: draft.images, quotes: draft.quotes,
          mode, sendNow: options.sendNow === true, editing: this.editingSendQueue ?? null,
          cx, composerCleared: true,
        });
      } catch (e) {
        if (e?.name === "AbortError") {
          if (this.composer.hasDraft()) this.composer.addRecovery(draft, "saved");
          else this.composer.restoreDraft(draft);
          return;
        }
        if (this.composer.hasDraft()) this.composer.addRecovery(draft, "failed");
        else this.composer.restoreDraft(draft);
        this.flash(`${draft.kind === "session" ? "Session" : "New task"} · ${draft.label ?? draft.provider}: ${message(e)}`, cx, { level: "error" });
      } finally {
        this.composer.releaseDraft(pendingDraft);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // ---- a Group Chat ---------------------------------------------------------------

  // This Group Chat's entry on `quartz.chat.groups` (spec #34 2C): its place in
  // the layout document, the title the runtime derives, and the status its
  // members add up to. Called on every durable change; the catalog writes only
  // what differs, and a pane that is gone unregisters at once.
  publishGroups() {
    if (!this.groupMode || !this.groupCatalog || !this.group) return false;
    const me = this.myPane();
    if (!me) return this.groupCatalog.unpublish(this.groupId);
    return this.groupCatalog.publish(this.group.entry({
      tab: me.tab,
      pane: me.pane,
      space: this.place?.space ?? focused()?.space ?? null,
    }));
  }

  // The branch the footer's chip shows (spec #34 story 30): a Chat reads the
  // branch its host reported; a Group Chat has no host of its own, so it reads
  // its folder's `.git` (or a warm member's report) instead.
  branchInfo() {
    if (!this.groupMode) return this.store.state.git ?? null;
    return this.groupGit ?? null;
  }

  // Read the Group Chat's branch again, off render: the folder's own `.git`,
  // else a warm member's host. One small file, so the 400 ms tick refreshes it
  // every few seconds and the chip is right before any member is warm.
  refreshGroupBranch(cx) {
    if (!this.groupMode || !this.group) return;
    this.groupGitAt = Date.now();
    cx.spawn(async (cx) => {
      let next = null;
      try { next = await this.group.branch(); } catch { next = null; }
      const before = this.groupGit?.name ?? null;
      this.groupGit = next;
      if ((next?.name ?? null) !== before) { this.debug.mark(); cx.notify(); }
    });
  }

  // A warm member's own token usage, in the shared entry the Agents sidebar already
  // reads: both its terminal address and `chat:<memberId>`, released when it
  // hibernates, closes or is promoted (spec #34 2C).
  publishGroupContext() {
    if (!this.groupMode || !this.memberContext || !this.group) return;
    const live = new Set();
    for (const member of this.group.roster()) {
      if (member.promoted || member.status !== "open" || !member.warm) continue;
      const metrics = this.group.metrics(member.id);
      if (!metrics) continue;
      live.add(member.id);
      this.memberContext.publish(member.id, {
        usage: metrics.usage, model: metrics.model, telemetry: metrics.telemetry, terminalAddress: metrics.terminal,
      });
    }
    for (const id of [...this.memberContext.views.keys()]) if (!live.has(id)) this.memberContext.release(id);
  }

  // A Group Member's Peek is a separate view, so its `Open as tab` names a
  // terminal, not a member id. Register every live member with this view (the
  // one that owns its Group snapshot) and drop the members that left the
  // roster; the Peek routes its promote back here (spec #34 2C).
  syncGroupMemberOwners() {
    if (!this.groupMode || !this.group) return;
    const live = new Set();
    for (const member of this.group.roster()) {
      if (!member.promoted && member.status === "open") {
        live.add(member.id);
        registerGroupMember(member.id, {
          terminal: this.group.sessionState(member.id)?.terminal ?? null,
          promote: (id, cx, done) => this.promoteMember(id, cx, done),
        });
      }
    }
    for (const member of this.group.members()) if (!live.has(member.id)) unregisterGroupMember(member.id);
  }

  // The Group Chat's 400 ms path: nothing to heal, nothing to hide. Its place,
  // its published state, its members' context bars and the toast stack.
  groupTick(cx) {
    let changed = false;
    if (this.clockTick()) changed = true;
    if (!this.peekMode && !this.findPlace()) this.lookupPlace(cx);
    // Only the view knows which tab the person is looking at, so focus is what
    // clears a finished reply's `done` (spec #34 2D-2).
    const me = this.myPane();
    if (me && focused()?.tab === me.tab && this.group?.seen()) changed = true;
    if (this.syncGroupTitle()) changed = true;
    if (this.publishGroups()) changed = true;
    this.syncGroupMemberOwners();
    this.publishGroupContext();
    if (Date.now() - (this.groupGitAt ?? 0) > 5000) this.refreshGroupBranch(cx);
    if (Date.now() - (this.sweptAt ?? 0) > 30000) this.sweepOrphans(cx);
    if (this.toasts?.tick(Date.now())) changed = true;
    if (this.confirmClose && Date.now() - this.confirmClose > 10000) { this.confirmClose = null; changed = true; }
    if (changed) { this.debug.mark(); cx.notify(); }
  }

  // A manual tab rename (the strip's double-click) is the person's name: persist
  // it and lock the auto title, so the strip and the snapshot agree (spec #34
  // P1-12). The lock is no gate: renaming a second time is the same act.
  syncGroupTitle() {
    if (!this.groupMode || !this.group || !this.place) return false;
    const tab = spaces().find((space) => space.id === this.place.space)?.tabs.find((entry) => entry.id === this.place.tab);
    const name = tab?.name;
    if (!name) return false;
    if (this.lastGroupTabName === undefined) { this.lastGroupTabName = name; return false; }
    if (name === this.lastGroupTabName) return false;
    this.lastGroupTabName = name;
    const snapshot = this.group.state();
    if (name === snapshot?.title || name === GROUP_TITLE) return false;
    void this.groupPersist?.rename(name).then(() => this.publishGroups());
    return true;
  }

  // Enter / ⌥↩ in a Group Chat: exactly one addressed Group Member, or nothing.
  // With text and no pill the draft stays and the member menu opens; a pill on
  // its own is a silent no-op. `mode` is the send's own ("auto" | "followUp"),
  // never the tab's shape.
  sendMember(cx, mode = "auto", options = {}) {
    const target = this.composer.delegationTarget();
    const body = this.composer.message().replace(/\s+$/, "");
    const images = this.composer.chips.map((chip) => ({ path: chip.path, size: chip.size }));
    const plan = planMemberSend({ target, body, images });
    if (plan.kind === "noop") return;
    if (plan.kind === "menu") return this.openMemberMenu(cx, plan.query);
    const draft = this.composer.draft();
    const pendingDraft = this.composer.holdDraft(draft);
    this.composer.clear();
    this.timeline.toBottom();
    cx.spawn(async (cx) => {
      try {
        const resolved = this.editingSendQueue?.route === "group"
          ? { recipientId: this.editingSendQueue.recipientId, target: this.editingSendQueue.target }
          : await this.group.resolveRecipient(target, { create: true });
        if (!resolved) throw new Error("That Group Member is no longer available");
        this.admitSend({
          recipientId: resolved.recipientId ?? groupRecipientId(this.groupId, resolved.memberId), route: "group",
          target: resolved.target ?? target, text: body, rawText: body, images, quotes: [], mode,
          sendNow: options.sendNow === true, editing: this.editingSendQueue ?? null,
          cx, composerCleared: true,
        });
      } catch (error) {
        // The draft comes back, each failed member on its own recovery row: a
        // blocked member never swallows another member's prompt.
        if (this.composer.hasDraft()) this.composer.addRecovery(draft, "failed");
        else this.composer.restoreDraft(draft);
        this.flash(`@${target.label ?? target.provider}: ${message(error)}`, cx, { level: "error" });
      } finally {
        this.composer.releaseDraft(pendingDraft);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // The member menu a bare Enter opens: the same `@` list, seeded with what the
  // person may already have typed after a raw `@`.
  openMemberMenu(cx, query = "") {
    this.composer.menu = null;
    this.updateMenu(cx, { kind: "mentions", group: true, query, start: 0 });
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // A footer chip or a popover row names a member: insert or swap the leading
  // pill, never send. `provider` rows add the member only when a prompt is.
  insertMemberPill(target, cx) {
    if (!target) return;
    if (this.composer.delegationPill()) this.composer.removeDelegation();
    // A raw `@query` prefix is replaced by the pill; plain text is kept whole.
    const rest = this.composer.value.replace(/^@[^\s@]*\s*/, "").trimStart();
    const pill = target.kind === "session" ? `@${target.label}` : `@${target.provider}`;
    this.composer.set(`${pill}${rest ? ` ${rest}` : ""}`, target);
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  groupControl(name, cx) {
    if (name === "members:open" || name === "members:close") {
      this.membersOpen = name === "members:open";
      this.debug.mark();
      return cx.notify();
    }
    if (name === "latest") return this.timeline.toBottom();
    if (name === "send") return this.send(cx);
    // No bulk Stop: a Group Chat stops one member's turn at a time.
    if (name === "stop") return;
    if (name === "branch") {
      // The same action the single-chat chip has: copy the branch to the
      // clipboard, so pasting it in a prompt addresses the right tree.
      const what = this.branchInfo()?.name;
      if (!what) return;
      cx.write_to_clipboard(what);
      this.copied = what.length;
      this.lastCopy = { id: "branch", len: what.length, text: what };
      return this.flash(`Copied ${what}`, cx, { level: "success", key: "copy" });
    }
    if (name.startsWith("member:pill:")) {
      const id = name.slice("member:pill:".length);
      const target = this.group?.pill(id);
      if (!target) return this.flash("That Group Member can't take this prompt", cx, { level: "warning" });
      return this.insertMemberPill(target, cx);
    }
    if (name.startsWith("member:add:")) {
      const provider = name.slice("member:add:".length);
      return this.insertMemberPill({ kind: "provider", provider, label: PROVIDER_NAMES[provider] ?? provider }, cx);
    }
    if (name.startsWith("member:peek:")) return this.peekMember(name.slice("member:peek:".length), cx);
    if (name.startsWith("member:tab:")) return this.promoteMember(name.slice("member:tab:".length), cx);
    if (name.startsWith("member:stop:")) return this.stopMember(name.slice("member:stop:".length), cx);
    if (name.startsWith("member:close:")) return this.closeMember(name.slice("member:close:".length), cx);
    if (name.startsWith("member:reopen:")) return this.reopenMember(name.slice("member:reopen:".length), cx);
    this.log(`unknown control ${name}`);
  }

  // Peek: the member's own conversation, attached to its warm host (started
  // first if it is cold), exactly as a Delegated Session's Peek reads. A
  // promoted member is a Chat tab of its own and a closed one has no host to
  // warm: each routes to the action that can actually reach it (spec #34 2C).
  peekMember(id, cx) {
    cx.spawn(async (cx) => {
      const member = this.group?.member(id);
      if (!member) return;
      if (member.promoted) {
        // Its own tab already owns the conversation: focus (or open) that tab.
        await this.openMemberTab(member, cx);
        this.debug.mark();
        return cx.notify();
      }
      if (member.status !== "open") {
        // Closed: never silently reopen from Peek; Reopen is the deliberate way back.
        this.flash(`@${member.label} is closed · use Reopen to bring it back`, cx, { level: "warning" });
        this.debug.mark();
        return cx.notify();
      }
      try {
        const host = await this.group.warmMember(id);
        if (!host) throw new Error("its host did not start");
        // The Peek is a separate view: register the member it is attached to so
        // its `Open as tab` routes back to this Group Chat's promote.
        this.syncGroupMemberOwners();
        const memberTarget = this.group.pill(id);
        openOverlay({ mod: MOD, kind: "dialog", width: 0.85, height: 0.85, props: {
          chat: id, peek: host.address ?? null,
          queueRecipientId: groupRecipientId(this.chat, id), queueRecipientTarget: memberTarget,
          queueGroupId: this.groupId, queueOwnerChatId: this.chat,
        } });
      } catch (error) {
        this.flash(`@${member.label}: ${message(error)}`, cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // ↗ Tab: the member becomes a Primary Chat of its own, detached from the
  // Group Chat (the group never kills it again).
  promoteMember(id, cx, done = null) {
    const member = this.group?.member(id);
    if (!member) { done?.(); return; }
    cx.spawn(async (cx) => {
      try {
        const target = this.group.promoteMember(id);
        if (!target) {
          this.flash(`@${member.label} is closed · Reopen it before opening a tab`, cx, { level: "warning" });
          this.debug.mark();
          return cx.notify();
        }
        if (target.error) {
          this.flash(target.error === "unresumable"
            ? `@${member.label} has no saved conversation to open yet`
            : `@${member.label} is closed · Reopen it before opening a tab`, cx, { level: "warning" });
          this.debug.mark();
          return cx.notify();
        }
        // The promoted member is a Chat of its own now: its context bars are that
        // tab's to publish, and its host left the group's roster.
        unregisterGroupMember(id);
        this.memberContext?.release(id);
        await this.openMemberTab(target, cx);
        this.debug.mark();
        return cx.notify();
      } finally {
        // A Peek that asked for this promote closes once the tab is open (or the
        // promote refused): its own view has nothing left to show.
        done?.();
      }
    });
  }

  // ↗ Tab / Open tab: a promoted member's own standard Primary Chat (spec #34
  // 2C). The tab already open focuses; otherwise it opens on the member's native
  // session, or says so when there is nothing to resume.
  async openMemberTab(member, cx = null) {
    const tab = promotedTabProps(member, this.cwd ?? null);
    if (!tab) return null;
    let open = null;
    try {
      open = modPanes(await readDoc(), MOD).find((x) => x.props?.chat === member.id && panes().some((p) => p.pane === x.pane)) ?? null;
    } catch {}
    if (!open && !member.warm && !tab.session) {
      this.flash(`${member.label} has no saved session to open`, cx, { level: "warning" });
      return null;
    }
    return openChatTab({
      chat: tab.chat, provider: tab.provider, cwd: tab.cwd ?? null, name: member.label,
      space: this.place?.space ?? focused()?.space ?? null,
      session: tab.session ?? null, match: "chat",
    }).catch((error) => {
      this.log(`open ${member.label}: ${message(error)}`);
      return null;
    });
  }

  // Inline Allow / Deny on a Member Turn card: the choice travels over that
  // Group Member's own host dialog-answer protocol.
  answerMember(id, choice, cx) {
    if (!id || !choice) return;
    cx.spawn(async (cx) => {
      try {
        await this.group.answer(id, { choice });
      } catch (e) {
        this.flash(`Answer approval: ${message(e)}`, cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  stopMember(id, cx) {
    cx.spawn(async (cx) => {
      try {
        await this.group?.stopMember(id);
      } catch (error) {
        this.flash(`Stop Group Member: ${message(error)}`, cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  closeMember(id, cx) {
    this.group?.closeMember(id);
    this.memberContext?.release(id);
    this.debug.mark();
    cx.notify();
  }

  reopenMember(id, cx) {
    const member = this.group?.member(id);
    if (member && !member.sessionFile) {
      // Nothing on disk to come back to: Reopen is not offered in the UI, and a
      // direct call says why instead of waking an empty host.
      this.flash(`@${member.label} has no saved conversation to reopen`, cx, { level: "warning" });
      this.debug.mark();
      return cx.notify();
    }
    this.group?.reopenMember(id);
    this.debug.mark();
    cx.notify();
  }

  // The Group Chat's name as its own header shows it: the person's locked rename
  // first, else the title the runtime derived from the first instruction.
  groupTitleText() {
    return this.group?.entry?.()?.title || GROUP_TITLE;
  }

  // A Group Chat's read-only banner: a snapshot this build cannot read is never
  // overwritten, so the person is told instead — with the file and the reason.
  groupBanner(t) {
    const problem = this.groupPersist?.error?.();
    if (!problem) return null;
    const what = problem.reason === "version" ? "a newer Herdr Loom" : "damaged";
    return h_flex().id("group-banner").w_full().px(12).py(8).gap(10).items_center().rounded(10).border_1()
      .border_color(alpha(t.blocked, 0.35)).bg(alpha(t.blocked, 0.08)).text_size(12.5).text_color(t.foreground)
      .child(icon("alert", 13).text_color(t.blocked))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().child(`This Group Chat's history was written by ${what} and is read-only here.`))
        .child(div().id("group-banner-detail").text_size(11).text_color(t.muted).truncate()
          .tooltip(problem.path ?? "")
          .child([problem.reason, problem.path].filter(Boolean).join(" · "))));
  }

  groupDump() {
    const rows = this.chatRows();
    const menu = this.composer.menu;
    return {
      chat: this.chat, group: true, cwd: this.cwd, props: props(), renders: this.renders ?? 0,
      members: this.group?.roster().map(({ id, provider, label, status, promoted, state, warm, sessionFile }) => ({ id, provider, label, status, promoted, state, warm, sessionFile })) ?? [],
      turns: this.group?.runs().map(({ id, sessionId, provider, label, status, result, error }) => ({ id, memberId: sessionId, provider, label, status, result, error })) ?? [],
      empty: this.isEmpty(), menu: menu ? { kind: menu.kind, query: menu.query, count: menu.items.length } : null,
      composer: { text: this.composer.value, pills: this.composer.tokens().map((x) => ({ ...x.range, id: x.token.id })), message: this.composer.message(), chips: this.composer.chips.map((c) => c.path), context: this.composer.context() },
      rows: space(rows).map((r) => ({ id: r.id, kind: r.kind, ...(r.kind === "delegation-prompt" || r.kind === "delegation-reply" ? { label: r.run.label, status: r.run.status, latest: r.latest } : {}) })),
      footerChips: this.footerChips ?? null, membersOpen: Boolean(this.membersOpen), flash: this.toasts?.newestText() ?? null,
      storeError: this.groupPersist?.error?.() ?? null, renderError: this.renderError ?? null,
      sticky: this.timeline.sticky, top: Math.round(this.timeline.top), viewH: this.timeline.viewH,
    };
  }

  // Restoring a failed send swaps it with the current composer draft, so neither
  // target can silently become the recipient of the other's prompt.
  restoreDelegationRecovery(id, cx) {
    if (!this.guardRewindPending("restore a composer draft", cx)) return;
    const draft = this.composer.removeRecovery(id);
    if (!draft) return;
    if (draft.rewindRecoveryId && this.rewindDraftKey) this.rewindAliases.removeRecoveryDraft(this.rewindDraftKey, draft.rewindRecoveryId)
      .catch((error) => this.log(`rewind recovery cleanup failed: ${message(error)}`));
    if (this.composer.hasDraft()) this.composer.addRecovery(this.composer.draft(), "saved");
    this.composer.restoreDraft(draft);
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // Dismissing recovery releases attached primary copies that no remaining composer owner uses.
  // A pending attach has no primary copy yet; attachImage releases it when its callback arrives.
  dismissDelegationRecovery(id, cx) {
    if (!this.guardRewindPending("dismiss a composer draft", cx)) return;
    const draft = this.composer.removeRecovery(id);
    if (!draft) return;
    if (draft.rewindRecoveryId && this.rewindDraftKey) this.rewindAliases.removeRecoveryDraft(this.rewindDraftKey, draft.rewindRecoveryId)
      .catch((error) => this.log(`rewind recovery cleanup failed: ${message(error)}`));
    for (const image of draft.images ?? []) {
      if (image.pending || this.composer.ownsChip(image)) continue;
      this.req("detach_image", { path: image.path }).catch(() => {});
    }
    this.debug.mark();
    cx.notify();
  }

  abort(cx) {
    let recipientId = null;
    let stopRunId = null;
    if (!this.groupMode) {
      recipientId = this.sub ? this.peekRecipientId : this.primaryQueueRecipientId;
      if (recipientId) this.observePrimaryQueue(cx);
      const active = recipientId ? this.sendQueue.active(recipientId) : null;
      stopRunId = active?.runId ?? null;
      if (active) {
        this.sendQueue.requestStop(recipientId, stopRunId);
        this.primaryStopRequested = true;
        if (this.primaryQueueAttempt?.runId === stopRunId) this.primaryQueueAttempt.stopRequested = true;
      }
    }
    this.fire("abort", {}, cx, (d, cx) => {
      const restored = (d?.restored ?? []).filter(Boolean);
      if (restored.length) {
        const now = this.composer.value.trim();
        this.composer.set([...restored, ...(now ? [now] : [])].join("\n\n"));
      }
      this.composer.focus();
      cx.notify();
    }, (error) => {
      if (!(error instanceof NotTaken) || !recipientId || !stopRunId
        || this.sendQueue.active(recipientId)?.runId !== stopRunId) return;
      this.sendQueue.clearStopRequest(recipientId, stopRunId);
      if (this.primaryQueueAttempt?.runId === stopRunId) {
        this.primaryQueueAttempt.stopRequested = false;
        this.primaryStopRequested = false;
      }
    });
  }

  clientCommand(name, rest, cx) {
    if (name === "rewind") {
      if (rest.trim()) return this.flash("Use /rewind on its own, without attachments", cx, { level: "warning" });
      return this.openRewindPicker(cx);
    }
    if (!["copy", "transcript", "resume", "fork"].includes(name)
      && !this.guardRewindPending(`run /${name}`, cx)) return;
    if (name === "context-window") return this.selectContextWindow(rest.trim(), cx);
    if (name === "runtime") return this.selectProviderRuntime(rest.trim(), cx);
    if (name === "orchestrator") return this.selectOrchestrator(rest.trim(), cx);
    if (name === "clone-session") return this.cloneSession(rest.trim(), cx);
    if (name === "model") {
      if (rest) {
        const [provider, ...id] = rest.split("/");
        return this.fire("set_model", id.length ? { provider, modelId: id.join("/") } : { model: rest }, cx);
      }
      return this.openModelPicker(cx);
    }
    if (name === "thinking") {
      if (rest) return this.fire("set_thinking", { level: rest }, cx);
      return this.openThinkingPicker(cx);
    }
    if (name === "fast") {
      const tiers = this.serviceTiers();
      const accelerated = tiers.filter((tier) => tier.id !== "default");
      if (!accelerated.length) return this.flash("No accelerated service tier is available", cx, { level: "warning" });
      const value = rest.trim();
      if (!value) return this.activateServiceTier(cx);
      if (value.toLowerCase() === "on") {
        const preferred = accelerated.find((tier) => tier.id === "fast") ?? accelerated[0];
        return this.fire("set_service_tier", { tier: preferred.id }, cx);
      }
      if (value.toLowerCase() === "off" || value.toLowerCase() === "default") return this.fire("set_service_tier", { tier: "default" }, cx);
      const selected = tiers.find((tier) => tier.id.toLowerCase() === value.toLowerCase() || tier.label?.toLowerCase() === value.toLowerCase());
      if (selected) return this.fire("set_service_tier", { tier: selected.id }, cx);
      return this.flash(`Unsupported service tier "${value}"`, cx, { level: "warning" });
    }
    if (name === "auto-delegate") {
      if (!this.autonomous) return;
      const value = rest.trim().toLowerCase();
      if (value && value !== "on" && value !== "off") return this.flash("Usage: /auto-delegate [on|off]", cx, { level: "warning" });
      const on = value === "on" || (!value && !this.autonomous.isEnabled());
      return this.toggleAutoDelegation(on, cx);
    }
    if (name === "resume") return this.openSessionsPicker(cx);
    if (name === "fork") return this.openForkPicker(cx);
    if (name === "transcript") return this.showTranscript(cx);
    if (name === "copy") {
      const text = this.store.lastAssistantText();
      if (text) {
        cx.write_to_clipboard(text);
        this.copied = text.length;
        this.flash("Copied the last answer", cx, { level: "success", key: "copy" });
      } else this.flash("Nothing to copy yet", cx, { level: "warning" });
      return;
    }
    // The rest of the client built-ins come from the host, per provider (protocol
    // "Built-in commands per provider"): one with `argv` is a terminal utility
    // (/login, /settings…) run as it is; any other is a hand-off to the agent's
    // own TUI on this session (/tui, and /tree, /export… where the agent lists them).
    const cmd = this.store.state.commands.find((c) => c.name === name && c.handler === "client");
    if (cmd?.argv?.length) return this.startHandoff("utility", name, cx, cmd.argv, cmd.input);
    if (cmd || name === "tui") return this.startHandoff("session", name, cx, null, cmd?.input);
    this.fire("send", { text: `/${name}${rest ? " " + rest : ""}`, mode: "auto" }, cx);
  }

  // A clipboard the host can't read at all (Linux: no wl-paste or xclip, no display) answers an
  // error that says why, shown as it is; an empty one, "no image".
  pasteImage(cx) {
    if (this.groupMode) {
      // No Primary host to ask: a warm member's host can read the clipboard for
      // the group; with nothing warm, a dropped file is the way in.
      cx.spawn(async (cx) => {
        const image = await this.group?.clipboardImage();
        if (image?.path) this.composer.addChip(image.path, { size: image.size ?? null });
        else this.flash("No warm Group Member to paste an image through — drop the file instead", cx, { level: "warning" });
        this.debug.mark();
        cx.notify();
      });
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("clipboard_image", {}, cx);
        if (d?.path) this.composer.addChip(d.path, { size: d.size ?? null });
        else this.flash("The clipboard has no image", cx, { level: "warning" });
      } catch (e) {
        this.flash(message(e), cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  drop(paths, cx) {
    let text = this.composer.value;
    for (const p of paths) {
      if (IMAGE.test(p)) {
        this.attachImage(this.composer.addChip(p, { pending: true }), cx);
        continue;
      }
      const rel = this.cwd && p.startsWith(this.cwd + "/") ? p.slice(this.cwd.length + 1) : p;
      text += (text && !/\s$/.test(text) ? " " : "") + `@${rel} `;
    }
    if (text !== this.composer.value) this.composer.set(text, this.composer.delegationTarget() ?? {});
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // A dropped image's chip holds the dropped file until the host has made the chat's copy
  // (attach_image), which the chip can show: a send in between carries the file itself, and a copy
  // the chip no longer holds goes again. A file the host refuses leaves with its reason. An older
  // host has no attach_image: the chip keeps the file.
  attachImage(chip, cx) {
    // A Group Chat's chip holds the dropped file: the addressed member's host
    // attaches its own copy when the prompt is sent (DelegatedHost.send).
    if (this.groupMode) {
      chip.pending = false;
      this.debug.mark();
      return cx.notify();
    }
    cx.spawn(async (cx) => {
      try {
        const { path, size } = await this.req("attach_image", { path: chip.path }, cx);
        if (this.composer.ownsChip(chip)) Object.assign(chip, { path, size: size ?? null });
        else this.req("detach_image", { path }).catch(() => {});
      } catch (e) {
        const i = this.composer.chips.indexOf(chip);
        if (i >= 0 && !/^Unknown op/.test(message(e))) {
          this.composer.removeChip(i);
          this.flash(message(e), cx, { level: "error" });
        } else if (this.composer.ownsChip(chip) && !/^Unknown op/.test(message(e))) {
          // A pending image may have moved into a recoverable draft; keep its
          // original source path there so the child can retry the attachment.
          this.flash(message(e), cx, { level: "error" });
        }
      }
      chip.pending = false;
      this.debug.mark();
      cx.notify();
    });
  }

  // ---- menus and pickers --------------------------------------------------------

  updateMenu(cx, forced = null) {
    const w = forced ?? this.composer.wanted();
    if (!w) {
      this.composer.menu = null;
      return;
    }
    const prev = this.composer.menu;
    if (w.kind === "slash") {
      if (this.groupMode && !this.composer.delegationPill()) {
        // Bare `/` in a Group Chat offers no Primary Agent's host commands.
        // After an `@pill` the menu is that member's own (commandList).
        this.composer.menu = null;
        return;
      }
      // Mid-message `/name` is a skill unless a member pill leads the prompt: then
      // the command belongs to that member's own host, builtins included, so
      // `@codex #1 /comp` completes `/compact` (spec #34 story 34).
      const skillsOnly = Boolean(w.skillsOnly) && !this.composer.delegationPill();
      const list = skillsOnly ? this.commandList().filter((c) => c.source === "skill") : this.commandList();
      const items = slashItems(list, w.query);
      const same = prev?.kind === "slash" && prev.query === w.query && prev.start === w.start;
      const sel = same ? Math.min(prev.sel, Math.max(0, items.length - 1)) : 0;
      this.composer.menu = items.length ? { kind: "slash", query: w.query, items, sel, start: w.start, skillsOnly } : null;
      return;
    }
    if (prev?.kind === w.kind && prev.query === w.query && prev.start === w.start) return;
    const menu = { kind: w.kind, query: w.query, start: w.start, items: [], sel: 0, loading: true };
    this.composer.menu = menu;
    const token = (this.filesToken = (this.filesToken ?? 0) + 1);
    cx.spawn(async (cx) => {
      const listFiles = this.groupMode
        ? () => this.group.files(w.query).catch(() => [])
        : () => this.req("files", { query: w.query, limit: 50 }, cx).then((d) => d?.files ?? [], () => []);
      const listTargets = this.groupMode
        ? async () => this.group?.mentions() ?? []
        : () => this.delegationProviders();
      const [files, targets] = await Promise.all([
        w.kind === "mentions" && this.groupMode ? Promise.resolve([]) : listFiles(),
        w.kind === "mentions" ? listTargets() : Promise.resolve([]),
      ]);
      if (token !== this.filesToken || this.composer.menu !== menu) return;
      const labelFor = (provider) => PROVIDER_NAMES[provider] ?? modelTab(provider);
      menu.group = this.groupMode;
      // A leading `@` is the member menu; a mid-message `@` is still the
      // workspace's `@file` completion (ADR-0005), so only `mentions` swaps in
      // the member builder. `files` keeps the path items `pickMenu` inserts as
      // real workspace paths.
      menu.items = w.kind === "mentions" && this.groupMode
        ? groupMentionItems(targets, this.groupProviders ?? [], w.query, labelFor)
        : mentionItems(targets, files, w.query, this.providerId(), labelFor);
      menu.loading = false;
      if (!menu.items.length) this.composer.menu = null;
      this.debug.mark();
      cx.notify();
    });
  }

  // The leading `@` targets: open Delegated Sessions of this Chat first, then
  // installed providers as new ones. Sessions are read fresh so a just-closed
  // one disappears and a just-created one appears; the controller caches the
  // installed-provider lookup itself.
  delegationProviders() {
    if (!this.delegation) return Promise.resolve([]);
    return this.delegation.targets().catch((e) => {
      this.log(`delegation targets: ${message(e)}`);
      return [];
    });
  }

  // The slash commands: the host's (built-ins, then the agent's), plus the
  // Chat's own controls when the active provider exposes selectable ACP options.
  commandList() {
    // `@member /cmd` completion: a warm member's own host commands. A bare `/`
    // in a Group Chat has no Primary Agent to draw commands from.
    if (this.groupMode) {
      const target = this.composer.delegationTarget();
      if (!target?.sessionId) return [];
      return this.group?.commands(target.sessionId) ?? [];
    }
    // `/rewind` is a Loom-owned name. A provider's dynamic command with the
    // same spelling cannot claim it or route it to a host/agent.
    const base = (this.store.state.commands ?? []).filter((command) => command?.name !== "rewind");
    const extras = this.chatControlCommands();
    if (this.rewindProviderId()) extras.push({ name: "rewind", description: `Return this ${this.providerName()} conversation to before a selected turn`, source: "builtin", handler: "client" });
    if (this.autonomous) extras.push({ name: "auto-delegate", description: "Toggle autonomous delegation for this Chat", source: "builtin", handler: "client", args: "[on|off]" });
    if (!extras.length) return base;
    const known = new Set(base.map((c) => c.name));
    return [...base, ...extras.filter((c) => !known.has(c.name))];
  }

  chatControlCommands() {
    const caps = this.caps();
    const out = [];
    if ((caps?.contextWindow?.options?.length ?? 0) > 1) {
      out.push({ name: "context-window", description: "Choose the context window size", source: "builtin", handler: "client", args: "[size]" });
    }
    if ((caps?.providerRuntime?.options?.length ?? 0) > 1) {
      out.push({ name: "runtime", description: "Choose the Provider Runtime (the agent's internal execution backend)", source: "builtin", handler: "client", args: "[runtime]" });
    }
    if (caps?.orchestrator) {
      out.push({ name: "orchestrator", description: "Choose the Orchestrator Planner and Executor", source: "builtin", handler: "client", args: "[planner|executor] [model]" });
    }
    // A whole-session clone, which is not the host's `/fork`: nothing is cut at
    // an earlier message, and this Chat moves into the copy.
    if (caps?.sessionClone === true) {
      out.push({ name: "clone-session", description: "Clone this whole session into a new one (unlike /fork, which stops at an earlier message)", source: "builtin", handler: "client" });
    }
    return out;
  }

  // The shortcut a slash command shares, for the menu: "⇧⌘M" beside /model.
  slashKey(name) {
    const a = { model: "model", thinking: "effort", resume: "resume", tui: "tui" }[name];
    return a ? keyHint(a) : null;
  }

  pickMenu(i, cx, { complete = false } = {}) {
    const m = this.composer.menu;
    const it = m?.items?.[i ?? m.sel];
    if (!it) return;
    if (m.kind === "files" || (m.kind === "mentions" && typeof it === "string")) {
      this.composer.insertFile(it);
    } else if (m.kind === "mentions" && it?.kind === "member") {
      // A Group Member: its own pill, then the person confirms with Enter.
      this.composer.insertDelegation({ kind: "session", sessionId: it.id, provider: it.provider, label: it.label });
      this.composer.focus();
      cx.notify();
    } else if (m.kind === "mentions" && it?.kind === "newMember") {
      // A new member is a provider pill: nothing is created until a prompt is sent.
      this.composer.insertDelegation({ kind: "provider", provider: it.provider, label: it.label });
      this.composer.focus();
      cx.notify();
    } else if (m.kind === "mentions" && it?.kind === "provider") {
      if (!this.delegation) return;
      this.composer.insertDelegation({ kind: "provider", provider: it.provider, label: it.label });
    } else if (m.kind === "mentions" && it?.kind === "session") {
      if (!this.delegation) return;
      this.composer.insertDelegation({ kind: "session", id: it.id, provider: it.provider, label: it.label });
    } else if (it.source === "skill") { // a pill; the person goes on typing
      this.composer.insertSkill({ command: it.name, name: it.name.replace(/^skill:/, "") });
    } else if (complete || /^</.test(it.args ?? "")) { // required args: complete, let the person type them
      const command = this.groupMode && this.composer.delegationPill()
        ? { value: `${this.composer.delegationPill().token.text} /${it.name} `, target: this.composer.delegationTarget() }
        : { value: `/${it.name} `, target: {} };
      this.composer.set(command.value, command.target);
      this.composer.menu = null;
    } else {
      // A Group Chat keeps its leading @pill: the host command goes to that member.
      const command = this.groupMode && this.composer.delegationPill()
        ? { value: `${this.composer.delegationPill().token.text} /${it.name}`, target: this.composer.delegationTarget() }
        : { value: `/${it.name}`, target: {} };
      this.composer.set(command.value, command.target);
      this.composer.menu = null;
      this.send(cx);
    }
    // A command that opened a picker (/resume, /thinking) leaves the keyboard in it.
    if (this.picker) this.picker.focus();
    else this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  openPicker(picker, cx) {
    // A press outside the picker closed it on the way to the chip that opens it: a toggle, not a reopen.
    if (this.pickerClosed?.kind === picker.kind && Date.now() - this.pickerClosed.at < 350) return;
    this.picker = picker;
    this.composer.menu = null;
    picker.focus();
    this.debug.mark();
    cx.notify();
  }

  closePicker(cx, { keepRewindPending = false } = {}) {
    if (!keepRewindPending && this.rewindPending && this.rewindPending.status !== "running") {
      this.cancelRewindPending(this.rewindPending);
    }
    this.picker = null;
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // A press outside the open menu or picker closes it (the composer keeps its text).
  outside(cx) {
    if (this.picker) {
      this.pickerClosed = { kind: this.picker.kind, at: Date.now() };
      this.closedBy = "outside";
      return this.closePicker(cx);
    }
    if (this.composer.menu) {
      this.composer.menu = null;
      this.closedBy = "outside";
      this.debug.mark();
      cx.notify();
    }
  }

  // The mouse wheel over the open menu or picker: its rows move, the selection stays.
  wheel(dy, cx) {
    const m = this.picker ?? this.composer.menu;
    if (!m) return;
    const moved = this.picker ? this.picker.wheel(dy) : wheelMenu(m, dy, m.items?.length ?? 0);
    this.debug.mark();
    if (moved) cx.notify();
  }

  // The chat-scoped shortcuts (shortcuts.js, KEYS.md). The same actions for
  // every agent; one it can't do says so.
  shortcut(a, cx) {
    this.lastShortcut = { action: a, at: Date.now() };
    this.log(`shortcut ${a}`);
    // In a Group Chat the agent-level shortcuts (model, thinking, hand-off, new
    // chat) have no Primary Agent to act on: per-member tuning lives in Peek.
    if (this.groupMode) {
      if (a === "find") this.openChatFind(cx);
      else if (a === "steer") this.send(cx);
      else if (a === "followUp") this.send(cx, "followUp");
      else this.flash("Group Members are tuned in Peek", cx, { level: "warning" });
      this.debug.mark();
      return cx.notify();
    }
    const caps = this.caps();
    const toggle = (kind, open) => (this.picker?.kind === kind ? this.closePicker(cx) : open());
    switch (a) {
      case "steer": return this.send(cx);
      case "followUp": return this.send(cx, "followUp");
      case "model": return toggle("model", () => this.openModelPicker(cx));
      case "effort":
        if (!this.hasThinking()) return this.flash(`${this.providerName()} has no thinking levels for this model`, cx, { level: "warning" });
        return toggle("thinking", () => this.openThinkingPicker(cx));
      case "cycleEffort": return this.cycleEffort(cx);
      case "mode": return toggle("permission", () => this.openModePicker(cx));
      case "cycleMode": return this.cycleMode(cx);
      case "stop":
        if (!this.store.working()) return this.flash("Nothing to stop", cx, { level: "warning" });
        return this.abort(cx);
      case "tui":
        if (caps?.tui === false) return this.flash(`${this.providerName()} has no terminal UI to continue in`, cx, { level: "warning" });
        return this.startHandoff("session", "tui", cx);
      case "resume": return toggle("sessions", () => this.openSessionsPicker(cx));
      case "latest": this.timeline.toBottom(); break;
      case "focusComposer":
        if (this.picker) this.picker = null;
        this.composer.focus();
        break;
      case "newChat": return this.newChat(cx);
      default: this.log(`unknown shortcut ${a}`);
    }
    this.debug.mark();
    cx.notify();
  }

  hasThinking() {
    return this.thinkingLevels().length > 0;
  }

  // Shift+Tab: the agent's next permission mode (Ask → Accept edits → Plan → …);
  // an agent with none (Pi) cycles the thinking level instead, as its own TUI does.
  cycleMode(cx) {
    const s = this.store.state;
    const modes = this.caps()?.permissionModes ?? [];
    if (!modes.length) return this.cycleEffort(cx);
    const i = modes.findIndex((m) => m.id === s.permissionMode);
    const next = modes[(i + 1) % modes.length];
    this.flash(`Mode: ${next.label}`, cx, { level: "info", key: "mode" });
    this.fire("set_permission_mode", { mode: next.id }, cx);
  }

  // The next thinking level (effort) the current model allows, wrapping around.
  cycleEffort(cx) {
    if (!this.hasThinking()) return this.flash(`${this.providerName()} has no thinking levels for this model`, cx, { level: "warning" });
    const levels = this.thinkingLevels();
    if (!levels.length) return this.flash(`${this.providerName()} has no thinking levels for this model`, cx, { level: "warning" });
    const next = levels[(levels.indexOf(this.store.state.thinking) + 1) % levels.length]; // unknown or unset: the first
    this.flash(`Thinking: ${next}`, cx, { level: "info", key: "thinking" });
    this.fire("set_thinking", { level: next }, cx);
  }

  syncPrimaryQueueScope(sessionFile) {
    if (this.groupMode || this.sub) return this.primaryQueueRecipientId;
    const file = typeof sessionFile === "string" && sessionFile ? sessionFile : null;
    if (this.primaryQueueBindingInitialized && this.primaryQueueSessionFile === file) return this.primaryQueueRecipientId;
    if (this.rewindPending && this.primaryQueueSessionFile === this.rewindPending.oldSessionFile && file !== this.rewindPending.oldSessionFile) {
      this.rewindPending.newSessionFile = file;
      return this.primaryQueueRecipientId;
    }
    const newSession = this.primaryQueueBindingInitialized && this.primaryQueueSessionFile !== null && file === null;
    const switched = this.primaryQueueBindingInitialized && this.primaryQueueSessionFile !== null && this.primaryQueueSessionFile !== file;
    const previousRecipientId = this.primaryQueueRecipientId;
    const recipientId = this.sendQueue.bindPrimarySession(this.chat, file, { newSession });
    this.primaryQueueRecipientId = recipientId;
    this.primaryQueueSessionFile = file;
    this.primaryQueueBindingInitialized = true;
    if (!switched && this.editingSendQueue?.recipientId === previousRecipientId
      && this.sendQueue.stateFor(recipientId).editing?.item?.id === this.editingSendQueue.id) {
      this.editingSendQueue = { ...this.editingSendQueue, recipientId };
    }
    if (switched) {
      if (this.editingSendQueue?.recipientId === previousRecipientId) {
        this.sendQueue.cancelEdit(previousRecipientId, this.editingSendQueue.id);
        this.editingSendQueue = null;
        this.composer.clear();
      }
      this.primaryQueueAttempt = null;
      this.primaryStopRequested = false;
    }
    if (file && !(this.editingSendQueue?.id && this.editingSendQueue.recipientId === recipientId)) {
      this.sendQueue.restoreInterruptedEdit(recipientId, this.queueOwnerChatId);
    }
    return recipientId;
  }

  queueRuntime(recipientId) {
    const unavailable = { busy: false, waiting: false, capabilities: { steer: false } };
    const hostState = () => ({ ...turnEvents.activity(this.store.state), capabilities: this.store.state.capabilities ?? {} });
    if (this.groupMode) return this.group?.recipientState?.(recipientId) ?? hostState();
    if (this.sub && this.peekRecipientId === recipientId) return hostState();
    if (recipientId === this.primaryQueueRecipientId) return hostState();
    if (recipientId.startsWith("delegated:")) return this.delegation?.recipientState?.(recipientId) ?? unavailable;
    return unavailable;
  }

  pendingQueueRows() {
    return this.sendQueue.all().filter(({ item }) => {
      if (this.peekRecipientId) return item.recipientId === this.peekRecipientId;
      if (this.groupMode) return item.groupId === this.groupId;
      return item.recipientId === this.primaryQueueRecipientId || item.ownerChatId === this.queueOwnerChatId && item.recipientId.startsWith("delegated:");
    }).map(({ recipientId, item, active, paused }) => {
      const runtime = this.queueRuntime(recipientId);
      const targetLabel = item.label ?? item.target?.label ?? item.target?.provider ?? null;
      const label = recipientId.startsWith("primary:") ? "Primary Chat"
        : recipientId.startsWith("group:") ? (targetLabel ? `@${targetLabel}` : "Group Member")
          : (targetLabel ? `@${targetLabel}` : "Delegated Session");
      return {
        recipientId, item, active, paused, label,
        locked: active?.itemId === item.id && ["dispatching", "waiting", "uncertain"].includes(active.phase),
        canSteer: runtime.capabilities?.steer === true,
        busy: runtime.busy === true,
        waiting: runtime.waiting === true,
      };
    });
  }

  queueRecipientVisible(recipientId) {
    if (this.peekRecipientId) return recipientId === this.peekRecipientId;
    if (this.groupMode) return recipientId.startsWith(`group:${this.groupId}:`);
    if (recipientId.startsWith("primary:")) return recipientId === this.primaryQueueRecipientId;
    return this.sendQueue.all().some(({ recipientId: key, item }) => key === recipientId && item.ownerChatId === this.queueOwnerChatId);
  }

  composerQueueState() {
    const target = this.composer.delegationTarget();
    let recipientId = this.peekRecipientId;
    if (this.groupMode && target?.sessionId) recipientId = groupRecipientId(this.groupId, target.sessionId);
    else if (target?.kind === "session") recipientId = delegatedRecipientId(target.sessionId);
    else if (!this.groupMode && !this.sub) recipientId = this.primaryQueueRecipientId;
    if (!recipientId) return { busy: false, waiting: false, hasPending: false, canSteer: false };
    const state = this.sendQueue.stateFor(recipientId);
    const runtime = this.queueRuntime(recipientId);
    return {
      recipientId,
      busy: runtime.busy === true,
      waiting: runtime.waiting === true,
      hasPending: state.items.length > 0,
      active: state.active,
      canSteer: runtime.capabilities?.steer === true,
      paused: state.paused,
    };
  }

  queueEditTargetMatches(target) {
    const editing = this.editingSendQueue;
    if (!editing) return true;
    const key = (value) => value?.sessionId ? `session:${value.sessionId}`
      : value?.memberId ? `member:${value.memberId}`
        : value?.provider ? `provider:${value.provider}` : null;
    if (editing.route === "primary") return !target;
    if (this.sub && this.peekRecipientId === editing.recipientId) return !target || key(target) === key(editing.target);
    return Boolean(target && editing.target && key(target) === key(editing.target));
  }

  recipientSettled({ recipientId, runId, status, external = false } = {}, cx) {
    if (!recipientId || !runId) return;
    const primary = recipientId.startsWith("primary:");
    if (primary && recipientId !== this.primaryQueueRecipientId) return;
    const active = this.sendQueue.active(recipientId);
    if (!active) {
      if (!primary && status === "completed") this.drainRecipient(recipientId, cx);
      else if (!primary && (status === "stopped" || status === "failed")) this.sendQueue.pause(recipientId, status);
      cx?.notify();
      return;
    }
    if (active.runId !== runId && !(external && !primary && active.observed && active.itemId === null)) return;
    if (!this.sendQueue.settle({ recipientId, runId: external ? active.runId : runId, status })) return;
    this.debug.mark();
    cx?.notify();
    if (status === "completed") this.drainRecipient(recipientId, cx);
  }

  observePrimaryQueue(cx, { snapshot = false, scopeChanged = false, hostStopped = false } = {}) {
    if (this.groupMode) return;
    const recipientId = this.sub && this.peekRecipientId ? this.peekRecipientId : this.primaryQueueRecipientId;
    let attempt = this.primaryQueueAttempt;
    const { busy, waiting } = turnEvents.activity(this.store.state);
    const phase = hostStopped ? "exited" : this.store.state.phase;
    if (!attempt && (snapshot || scopeChanged || busy || waiting)
      && ["idle", "working", "compacting", "error", "exited"].includes(this.store.state.phase)) {
      const existing = this.sendQueue.active(recipientId);
      const recoveredDisposition = existing?.waitReason === "host-queue" ? "queued"
        : existing?.waitReason === "confirmation" ? "pending" : null;
      const recoveredQueued = recoveredDisposition === "queued";
      // A Peek or tab may have closed before its turn finished. Another view can still
      // own a live dispatch, so only a fresh snapshot with a terminal result can release it.
      const restoringChild = this.sub && !busy && !waiting;
      if (restoringChild && (!snapshot || this.store.held || !existing?.accepted || recoveredQueued)) return;
      const boundaryIndex = existing?.boundaryItemId
        ? this.store.items.findIndex((item) => item.id === existing.boundaryItemId) : -1;
      const baseIds = boundaryIndex >= 0
        ? new Set(this.store.items.slice(0, boundaryIndex + 1).map((item) => item.id)) : null;
      const evidence = !busy && !waiting && existing?.accepted && !recoveredQueued
        ? turnEvents.evidence(this.store.items, restoringChild ? { baseIds, baseStreamingIds: existing.baseStreamingIds } : {}) : null;
      if (restoringChild && phase === "idle" && !existing.stopRequested && !evidence?.final && !evidence?.errorNotice) return;
      const restoredEvent = turnEvents.decideTurn({
        phase,
        waiting,
        busySeen: Boolean(existing?.observed || existing?.accepted && !recoveredQueued),
        accepted: Boolean(existing?.observed || existing?.accepted && !recoveredQueued),
        disposition: recoveredDisposition,
        final: evidence?.final,
        errorNotice: restoringChild ? evidence?.errorNotice : null,
        error: this.store.state.phase === "error" ? this.store.state.error : null,
        stopRequested: hostStopped || existing?.stopRequested === true,
        queued: recoveredQueued,
      });
      const restored = this.sendQueue.reconcile(recipientId, {
        busy, waiting,
        status: restoredEvent.status,
        stopRequested: hostStopped || existing?.stopRequested === true,
      });
      if (restored?.action === "settled") {
        if (restored.status === "completed" && phase !== "error" && phase !== "exited") this.drainRecipient(recipientId, cx);
        return;
      }
      const active = restored?.active ?? this.sendQueue.active(recipientId);
      if (active && restored?.action === "running") {
        const restoredBaseIds = baseIds ?? new Set(this.store.items.map((item) => item.id));
        const restoredStreamingIds = Array.isArray(active.baseStreamingIds)
          ? new Set(active.baseStreamingIds)
          : new Set(this.store.items.filter((item) => item.kind === "assistant" && item.streaming).map((item) => item.id));
        const queued = this.sendQueue.list(recipientId).find((item) => item.id === active.itemId)
          ?? (active.prompt ? { text: active.prompt.text, rawText: active.prompt.rawText ?? active.prompt.text, images: active.prompt.images ?? 0 } : null);
        attempt = this.primaryQueueAttempt = {
          runId: active.runId, item: queued,
          accepted: active.observed === true || active.accepted === true && !recoveredQueued,
          busySeen: Boolean(busy && active.accepted === true && !recoveredQueued || active.observed === true),
          stopRequested: active.stopRequested === true,
          ambient: active.observed === true, recovered: true,
          ackDisposition: recoveredDisposition ?? (active.accepted ? "started" : null),
          boundaryItemId: active.boundaryItemId ?? null,
          baseItemIds: restoredBaseIds,
          baseStreamingIds: restoredStreamingIds,
        };
      } else if (restored?.action === "none" && !this.sub && phase === "idle"
        && !this.sendQueue.active(recipientId)) {
        this.drainRecipient(recipientId, cx);
        return;
      }
    }
    if (!attempt && (busy || waiting) && this.sendQueue.hasPending(recipientId)) {
      const runId = this.sendQueue.observeRound(recipientId);
      if (!runId) return;
      attempt = this.primaryQueueAttempt = {
        runId, item: null, accepted: true, busySeen: this.store.working(), ambient: true,
        baseItemIds: new Set(this.store.items.map((it) => it.id)),
        baseStreamingIds: new Set(this.store.items.filter((it) => it.kind === "assistant" && it.streaming).map((it) => it.id)),
      };
    }
    if (!attempt) return;
    const active = this.sendQueue.active(recipientId);
    if (!active || active.runId !== attempt.runId) return;
    const prevPhase = this.primaryObservedPhase;
    this.primaryObservedPhase = phase;
    let eventEvidence = turnEvents.evidence(this.store.items, {
      baseIds: attempt.baseItemIds,
      baseStreamingIds: attempt.baseStreamingIds ?? [],
      prompt: attempt.item ? { text: attempt.sentText ?? attempt.item.text, images: attempt.item.images ?? [] } : null,
    });
    const rawPromptText = attempt.item?.rawText;
    if (!eventEvidence.prompt && typeof rawPromptText === "string" && rawPromptText !== (attempt.sentText ?? attempt.item?.text)) {
      const rawEvidence = turnEvents.evidence(this.store.items, {
        baseIds: attempt.baseItemIds,
        prompt: { text: rawPromptText, images: attempt.item.images ?? [] },
      });
      eventEvidence = { ...eventEvidence, prompt: rawEvidence.prompt };
    }
    const freshPrompt = eventEvidence.prompt;
    const pendingSteerWithoutPrompt = attempt.steer && attempt.ackDisposition === "pending" && !freshPrompt;
    const final = pendingSteerWithoutPrompt ? null : eventEvidence.final;
    const queuedEcho = attempt.steer && freshPrompt?.source === "queued";
    if (queuedEcho && (busy || attempt.baseStreamingIds?.size > 0 || ["working", "compacting"].includes(prevPhase))) {
      attempt.queuedEchoObservedWhileBusy = true;
      attempt.busySeen = true;
    }
    // A same-frame user echo can confirm this attempt later in this method; preserve its working evidence first.
    if (busy && (!attempt.ignoreAborted || prevPhase === "idle")) {
      attempt.busySeen = true;
      if (attempt.ignoreAborted) attempt.ignoreAborted = false;
    }
    if (attempt.ackDisposition === "queued" && freshPrompt && busy) {
      attempt.queuedEchoObservedWhileBusy = true;
      attempt.busySeen = true;
    }

    if (freshPrompt) attempt.promptItemId = freshPrompt.id;
    const queuedBeforeThisTurn = (attempt.ackDisposition === "queued"
      && !(freshPrompt && (final || attempt.queuedEchoObservedWhileBusy && phase === "idle")))
      || attempt.steer && !attempt.ackDisposition;
    const event = turnEvents.decideTurn({
      phase,
      waiting,
      busySeen: attempt.busySeen,
      accepted: attempt.accepted,
      disposition: attempt.ackDisposition,
      hasPrompt: Boolean(freshPrompt),
      providerOutput: pendingSteerWithoutPrompt ? false : eventEvidence.providerOutput,
      final,
      errorNotice: eventEvidence.errorNotice,
      error: this.store.state.phase === "error" ? this.store.state.error : null,
      stopRequested: attempt.stopRequested || this.primaryStopRequested || hostStopped,
      ignoreAborted: attempt.ignoreAborted === true,
      queued: queuedBeforeThisTurn,
    });
    const editorText = this.store.state.editorText;
    const itemText = attempt.sentText ?? attempt.item?.text;
    const promptReturned = attempt.promptItemId && !this.store.items.some((item) => item.id === attempt.promptItemId);
    const hostRejected = this.store.items.some((item) => !attempt.baseItemIds.has(item.id)
      && turnEvents.isPromptRejection(item)
      && (promptReturned || attempt.steer && attempt.ackDisposition === "pending" && !freshPrompt));
    const returnedText = this.editorAcked && typeof editorText === "string" && editorText.startsWith(`${this.editorAcked}\n\n`)
      ? editorText.slice(this.editorAcked.length + 2) : editorText;
    const returnedForAttempt = promptReturned || (!attempt.accepted && !attempt.promptItemId)
      || attempt.ackDisposition === "queued" && !attempt.promptItemId;
    const editorReturned = returnedForAttempt && editorText !== this.editorAcked && itemText
      && typeof returnedText === "string" && returnedText.includes(itemText);
    if (returnedForAttempt && attempt.ackDisposition !== "started" && (editorReturned || hostRejected)) {
      if (this.sendQueue.fail(recipientId, attempt.runId, {
        status: "notTaken", reason: "The host returned this prompt without accepting it", item: attempt.item,
      })) {
        if (this.primaryQueueAttempt?.runId === attempt.runId) this.primaryQueueAttempt = attempt.previousAttempt ?? null;
        if (editorReturned) this.primaryRejectEditorText = editorText;
        this.primaryStopRequested = false;
        return;
      }
    }
    if (event.status === "failed") {
      if (!event.accepted) {
        this.sendQueue.fail(recipientId, attempt.runId, {
          status: "notTaken",
          reason: message(this.store.state.error ?? eventEvidence.errorNotice?.text) || "The host rejected the prompt",
          item: attempt.item,
        });
      } else {
        this.sendQueue.settle({ recipientId, runId: attempt.runId, status: "failed" });
      }
      if (this.primaryQueueAttempt?.runId === attempt.runId) this.primaryQueueAttempt = null;
      this.primaryStopRequested = false;
      return;
    }
    if ((freshPrompt || event.accepted) && !attempt.queueConfirmed) {
      this.sendQueue.confirm(recipientId, attempt.runId, {
        waiting,
        reason: waiting ? "approval" : null,
        ...(this.sub && attempt.boundaryItemId ? {
          boundaryItemId: attempt.boundaryItemId,
          baseStreamingIds: [...attempt.baseStreamingIds],
        } : {}),
      });
      attempt.queueConfirmed = true;
    }
    if (event.accepted) attempt.accepted = true;
    if (attempt.ackDisposition === "pending" && promptReturned && phase === "idle" && !waiting && !final
      && !attempt.stopRequested && !this.primaryStopRequested && active.phase !== "uncertain") {
      // The host can revoke an optimistic row after returning pending; keep the full payload under the existing
      // explicit Retry / Mark sent controls until a later editorText or error notice proves it was rejected.
      if (this.sendQueue.fail(recipientId, attempt.runId, {
        status: "uncertain", uncertain: true, reason: "The host removed the prompt without a final result", item: attempt.item, allowAccepted: true,
      })) attempt.accepted = false;
      return;
    }
    if (!attempt.accepted && event.status === "stopped" && final?.stopReason === "aborted") {
      this.sendQueue.settle({ recipientId, runId: attempt.runId, status: "stopped" });
      if (this.primaryQueueAttempt?.runId === attempt.runId) this.primaryQueueAttempt = null;
      this.primaryStopRequested = false;
      return;
    }
    if (!attempt.accepted && event.status === "stopped" && (attempt.stopRequested || this.primaryStopRequested || hostStopped)) {
      this.sendQueue.reconcile(recipientId, { busy: false, waiting: false, stopRequested: true });
      if (this.primaryQueueAttempt?.runId === attempt.runId) this.primaryQueueAttempt = null;
      this.primaryStopRequested = false;
      return;
    }
    if (!attempt.accepted) {
      if (!busy && !waiting && (attempt.recovered || attempt.stopRequested || this.primaryStopRequested)) {
        this.sendQueue.reconcile(recipientId, { busy: false, waiting: false, stopRequested: attempt.stopRequested || this.primaryStopRequested });
        if (this.primaryQueueAttempt?.runId === attempt.runId) this.primaryQueueAttempt = null;
        this.primaryStopRequested = false;
      }
      return;
    }
    const status = event.status;
    if (!status) return;
    if (!this.sendQueue.settle({ recipientId, runId: attempt.runId, status })) return;
    if (this.primaryQueueAttempt?.runId === attempt.runId) this.primaryQueueAttempt = null;
    this.primaryStopRequested = false;
    if (status === "completed") this.drainRecipient(recipientId, cx);
  }

  drainRecipient(recipientId, cx) {
    if (!this.groupMode && !this.sub && recipientId.startsWith("primary:") && recipientId !== this.primaryQueueRecipientId) return false;
    const runtime = this.queueRuntime(recipientId);
    if (runtime.busy || runtime.waiting) return false;
    const ticket = this.sendQueue.beginNext(recipientId);
    if (!ticket) return false;
    this.submitQueueTicket(recipientId, ticket, cx);
    return true;
  }

  submitQueueTicket(recipientId, ticket, cx, { steer = false } = {}) {
    const { item, runId } = ticket;
    const route = item.route ?? (recipientId.startsWith("group:") ? "group" : recipientId.startsWith("delegated:") ? "delegated" : "primary");
    const attachedPeek = this.sub && this.peekRecipientId === recipientId;
    if (route === "primary" || attachedPeek) {
      const attempt = {
        runId, item, accepted: false, busySeen: false, stopRequested: false,
        ackDisposition: null, steer,
        ignoreAborted: steer, previousAttempt: this.primaryQueueAttempt,
        baseItemIds: new Set(this.store.items.map((it) => it.id)),
        baseStreamingIds: new Set(this.store.items.filter((it) => it.kind === "assistant" && it.streaming).map((it) => it.id)),
        boundaryItemId: [...this.store.items].reverse().find((it) => !it.parent)?.id ?? null,
      };
      this.primaryObservedPhase = this.store.state.phase;
      this.primaryQueueAttempt = attempt;
      cx.spawn(async (cx) => {
        this.autonomous?.syncRuns(this.delegation?.runs);
        const envelopeSnapshot = route === "primary" && this.autonomous ? this.autonomous.checkpointEnvelope() : null;
        const envelope = route === "primary" ? this.autonomous?.takeTurnEnvelope() : null;
        const sentText = envelope ? `${item.text}\n\n${envelope}` : item.text;
        attempt.sentText = sentText;
        try {
          const data = await this.req("send", { text: sentText, ...(item.images?.length ? { images: item.images.map((image) => image.path) } : {}), mode: steer ? "auto" : "followUp" }, cx, { timeout: 90_000 });
          const acknowledgement = turnEvents.acknowledgement(data?.disposition, steer ? "auto" : "followUp", { accepted: attempt.accepted });
          if (!this.sendQueue.accept(recipientId, runId, {
            disposition: acknowledgement.disposition,
            ...(acknowledgement.disposition === "queued" ? {
              boundaryItemId: attempt.boundaryItemId,
              baseStreamingIds: [...attempt.baseStreamingIds],
              prompt: { text: item.text, rawText: item.rawText ?? item.text, images: item.images?.length ?? 0 },
            } : {}),
          })) return;
          attempt.ackDisposition = acknowledgement.disposition;
          attempt.accepted ||= acknowledgement.disposition === "started";
          attempt.busySeen ||= acknowledgement.disposition === "started" && (this.store.working() || attempt.steer);
          const currentActive = this.sendQueue.active(this.primaryQueueRecipientId);
          const stillCurrent = route === "primary"
            ? currentActive?.runId === runId
            : attachedPeek;
          if (stillCurrent) this.observePrimaryQueue(cx);
          this.debug.mark();
          cx.notify();
        } catch (error) {
          const notTaken = error instanceof NotTaken;
          const currentActive = route === "primary" ? this.sendQueue.active(this.primaryQueueRecipientId) : null;
          const stillCurrent = route === "primary"
            ? currentActive?.runId === runId
            : !attachedPeek || this.peekRecipientId === recipientId && this.sendQueue.active(recipientId)?.runId === runId;
          const promptReturned = stillCurrent && attempt.promptItemId && !this.store.items.some((item) => item.id === attempt.promptItemId);
          const finalEvidence = stillCurrent && turnEvents.evidence(this.store.items, {
            baseIds: attempt.baseItemIds,
            baseStreamingIds: attempt.baseStreamingIds ?? [],
          }).final;
          if (!this.sendQueue.fail(recipientId, runId, {
            status: notTaken ? "notTaken" : "failed",
            uncertain: !notTaken,
            reason: message(error),
            item,
            allowAccepted: !notTaken && Boolean(promptReturned) && !finalEvidence,
          })) return;
          if (!stillCurrent) {
            this.debug.mark();
            cx.notify();
            return;
          }
          if (notTaken && envelopeSnapshot) this.autonomous?.restoreEnvelope(envelopeSnapshot);
          if (notTaken && this.primaryQueueAttempt?.runId === runId) this.primaryQueueAttempt = attempt.previousAttempt ?? null;
          this.flash(`Queue paused · ${message(error)}${notTaken ? "" : " (delivery needs confirmation)"}`, cx, { level: "error" });
          this.debug.mark();
          cx.notify();
        }
      });
      return;
    }
    cx.spawn(async (cx) => {
      try {
        let result;
        if (route === "delegated") {
          if (!this.delegation) throw new Error("That Delegated Session is no longer attached");
          result = await this.delegation.dispatch({
            target: item.target, text: item.text, images: item.images.map((image) => image.path),
            mode: steer ? "auto" : "followUp", runId, anchorItemId: this.latestPrimaryItemId(),
          });
        } else {
          if (!this.group) throw new Error("That Group Member is no longer attached");
          result = await this.group.dispatch({
            target: item.target, memberId: item.target?.memberId ?? item.target?.sessionId ?? null,
            text: item.text, images: item.images.map((image) => image.path), mode: steer ? "auto" : "followUp", runId,
          });
        }
        const disposition = result?.status === "starting" || result?.disposition === "queued" ? "queued" : result?.disposition;
        const acknowledgement = turnEvents.acknowledgement(disposition);
        this.sendQueue.accept(recipientId, runId, { disposition: acknowledgement.disposition });
      } catch (error) {
        this.sendQueue.fail(recipientId, runId, { status: "notTaken", reason: message(error) });
        this.flash(`Queue paused · ${message(error)}`, cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  admitSend({ recipientId, route, target = null, text, rawText = text, images = [], quotes = [], mode = "auto", sendNow = false, editing = null, cx, composerCleared = false }) {
    let current = this.sendQueue.stateFor(recipientId);
    if (!this.groupMode && !this.sub && route === "primary" && recipientId === this.primaryQueueRecipientId
      && current.editing
      && !(this.editingSendQueue?.id && this.editingSendQueue.recipientId === recipientId)
      && this.sendQueue.restoreInterruptedEdit(recipientId, this.queueOwnerChatId)) {
      current = this.sendQueue.stateFor(recipientId);
    }
    const runtime = this.queueRuntime(recipientId);
    const admission = planSendAdmission({
      busy: runtime.busy === true, waiting: runtime.waiting === true,
      hasPending: current.items.length > 0, active: Boolean(current.active), sendNow,
      canSteer: runtime.capabilities?.steer === true,
    });
    const payload = {
      route, target, text, rawText, images, quotes, mode,
      ownerChatId: this.queueOwnerChatId,
      ...(this.groupMode || this.peekGroupId ? { groupId: this.groupMode ? this.groupId : this.peekGroupId } : {}),
      label: target?.label ?? target?.provider ?? (route === "primary" ? this.providerName() : null),
    };
    if (!runtime.busy && !runtime.waiting && ["stopped", "rewind"].includes(current.paused?.status) && !current.active && !editing?.id) {
      const ticket = current.paused.status === "rewind"
        ? this.sendQueue.beginRewindFollowup(recipientId, payload)
        : this.sendQueue.beginPausedFollowup(recipientId, payload);
      if (!ticket) {
        const reason = "Finish or cancel the queued edit before sending";
        if (composerCleared) throw new Error(reason);
        this.flash(reason, cx, { level: "warning" });
        return false;
      }
      if (!composerCleared) this.composer.clear();
      this.timeline.toBottom();
      this.submitQueueTicket(recipientId, ticket, cx);
      this.debug.mark();
      cx.notify();
      return true;
    }
    const key = editing?.recipientId ?? recipientId;
    const item = editing?.id ? this.sendQueue.edit(key, editing.id, payload) : this.sendQueue.enqueue(key, payload);
    if (!item) {
      this.flash("That queued message is already being submitted", cx, { level: "warning" });
      return false;
    }
    this.editingSendQueue = null;
    if (!composerCleared) this.composer.clear();
    this.timeline.toBottom();
    if ((key.startsWith("primary:") || (this.sub && this.peekRecipientId === key)) && !current.active && (runtime.busy || runtime.waiting)) this.observePrimaryQueue(cx);
    if (admission === "steer") {
      const ticket = this.sendQueue.beginSteer(key, item.id, { allowUntracked: runtime.busy === true });
      if (ticket) this.submitQueueTicket(key, ticket, cx, { steer: true });
      else this.sendQueue.moveToFront(key, item.id);
    } else if (admission === "moveToFront") {
      this.sendQueue.moveToFront(key, item.id);
      this.drainRecipient(key, cx);
    } else this.drainRecipient(key, cx);
    this.debug.mark();
    cx.notify();
    return true;
  }

  pendingQueueControl(op, itemId, cx, expectedRunId = null) {
    if (["now", "retry", "continue"].includes(op) && !this.guardRewindPending("send queued messages", cx)) return;
    const row = this.sendQueue.all().find((entry) => entry.item.id === itemId);
    if (!row || !this.queueRecipientVisible(row.recipientId)) return;
    const { recipientId, item, active } = row;
    if ((op === "retry" || op === "markSent")
      && (!expectedRunId || active?.runId !== expectedRunId || active.phase !== "uncertain" || active.itemId !== item.id)) return;
    if (op === "remove") {
      this.sendQueue.remove(recipientId, item.id);
    } else if (op === "front") {
      this.sendQueue.moveToFront(recipientId, item.id);
      this.drainRecipient(recipientId, cx);
    } else if (op === "now") {
      const runtime = this.queueRuntime(recipientId);
      if (runtime.busy && !runtime.waiting && runtime.capabilities?.steer === true
        && (!active || active.phase === "running")) {
        const ticket = this.sendQueue.beginSteer(recipientId, item.id, { allowUntracked: runtime.busy === true });
        if (ticket) this.submitQueueTicket(recipientId, ticket, cx, { steer: true });
        else this.sendQueue.moveToFront(recipientId, item.id);
      } else {
        this.sendQueue.moveToFront(recipientId, item.id);
        this.drainRecipient(recipientId, cx);
      }
    } else if (op === "edit") {
      if (this.editingSendQueue) {
        this.flash("Save or cancel the current queued edit first", cx, { level: "warning" });
        return;
      }
      const editing = this.sendQueue.beginEdit(recipientId, item.id);
      if (!editing) return;
      this.toComposer(item.rawText ?? item.text, item.images, item.quotes ?? []);
      if (item.target && !this.sub) {
        const tokenText = `@${item.target.label ?? item.target.provider}`;
        this.composer.set(`${tokenText} ${this.composer.value}`, item.target);
      }
      this.editingSendQueue = { recipientId, id: item.id, target: item.target ?? null, route: item.route ?? "primary" };
      this.composer.focus();
      this.debug.mark();
    } else if (op === "cancelEdit") {
      this.cancelSendQueueEdit(cx);
    } else if (op === "retry") {
      const runtime = this.queueRuntime(recipientId);
      if (runtime.busy || runtime.waiting) return;
      const ticket = this.sendQueue.retryUncertain(recipientId, item.id, expectedRunId);
      if (ticket) this.submitQueueTicket(recipientId, ticket, cx);
    } else if (op === "markSent") {
      const runtime = this.queueRuntime(recipientId);
      if (runtime.busy || runtime.waiting || !this.sendQueue.markSent(recipientId, item.id, expectedRunId)) return;
      this.drainRecipient(recipientId, cx);
    } else if (op === "continue") {
      if (this.sendQueue.resume(recipientId)) this.drainRecipient(recipientId, cx);
    }
    cx.notify();
  }

  cancelSendQueueEdit(cx) {
    const editing = this.editingSendQueue;
    if (!editing) return false;
    if (!this.sendQueue.cancelEdit(editing.recipientId, editing.id)) return false;
    this.editingSendQueue = null;
    this.composer.clear();
    this.drainRecipient(editing.recipientId, cx);
    this.debug.mark();
    return true;
  }

  // A queued row (chrome.js queueChips): × removes it, ⇄ moves it to the other
  // lane, a click takes it back into the composer (sending re-queues it).
  queueRow(op, id, cx) {
    const q = /** @type {{steeringIds?: (string | null)[]}} */ (this.store.state.queue);
    const lane = q?.steeringIds?.includes(id) ? "steer" : "followUp";
    if (op === "remove") return this.fire("queue_remove", { message: id }, cx);
    if (op === "move") {
      const to = lane === "steer" ? "followUp" : "steer";
      this.flash(to === "steer" ? "Steering with it now" : "Moved to the follow-ups: it goes after this run", cx, { level: "success", key: "queue-move" });
      return this.fire("queue_move", { message: id, to }, cx);
    }
    if (op === "edit") {
      return this.fire("queue_edit", { message: id }, cx, (d, cx) => {
        this.toComposer(d?.text ?? "", (d?.images ?? []).map((path) => ({ path })));
        this.editingQueued = { lane };
        const k = chordOf("steer") === "enter" || !chordOf("steer") ? "Enter" : keyHint("steer");
        this.flash(`Editing a queued message · ${k} saves with the normal send rules`, cx, { level: "info", key: "queue-edit" });
        this.debug.mark();
      });
    }
    this.log(`unknown queue control ${op}`);
  }

  // A new chat tab beside this one: same agent, this folder, or `cwd` on `session` (/resume, another folder's).
  newChat(cx, { cwd = this.cwd, session = null } = {}) {
    const place = this.findPlace();
    const provider = this.providerId();
    const chat = `c-${hexId(8)}`;
    const hostEnv = props()?.hostEnv; // (E2E: the fake agent's scenario)
    this.lastNewChat = chat;
    run("tab.new", { name: provider, ...(place?.space ? { space: place.space } : {}), mod: MOD,
      props: { chat, provider, ...(cwd ? { cwd } : {}), ...(session ? { session } : {}), ...(hostEnv ? { hostEnv } : {}) } });
    this.debug.mark();
  }

  favoriteModels() {
    return normalizeFavorites(this.prefs?.favoriteModels);
  }

  toggleFavoriteModel(model) {
    if (!this.prefs) this.prefs = { hiddenStatuses: [], widgetsOpen: {}, favoriteModels: [] };
    this.prefs.favoriteModels = toggleFavorite(this.favoriteModels(), {
      agent: this.providerId(),
      provider: model.provider,
      id: model.id,
    });
    if (typeof savePrefs === "function") savePrefs(this.prefs);
  }

  openModelPicker(cx) {
    let pane = "root";
    let allModels = [];
    let modelsLoading = true;
    let favoritesOnly = false;
    let activeProvider = null;
    let orchestratorDraft = null;
    let pendingModel = null;
    let pickerError = null;
    const hint = typeof keyHint === "function" ? keyHint("model") : null;
    const tabLabel = (p) => (typeof modelTab === "function" ? modelTab(p) : p);
    const labelOf = (options, value, fallback = "") => (Array.isArray(options)
      ? options.find((opt) => String(opt.value) === String(value))?.label
      : null) ?? value ?? fallback;
    const currentModelOf = () => {
      const cur = this.store.state.model;
      if (pendingModel && cur && cur.provider === pendingModel.provider && cur.id === pendingModel.id) {
        pendingModel = null;
      }
      return pendingModel ?? cur;
    };
    const isCurrent = (it) => {
      if (pane === "root") return false;
      if (pane === "models") {
        const target = currentModelOf();
        return Boolean(target && target.provider === it.m.provider && target.id === it.m.id);
      }
      return Boolean(it.current);
    };
    const orchestratorDraftInfo = () => {
      const orchestratorCap = this.caps()?.orchestrator ?? null;
      if (!orchestratorCap?.active) return null;
      const livePlanner = orchestratorCap.planner;
      const liveExecutor = orchestratorCap.executor;
      const selPlanner = orchestratorDraft?.planner ?? livePlanner;
      const selExecutor = orchestratorDraft?.executor ?? liveExecutor;
      const plannerDirty = String(selPlanner) !== String(livePlanner);
      const executorDirty = String(selExecutor) !== String(liveExecutor);
      const dirty = Boolean(orchestratorDraft) && (plannerDirty || executorDirty);
      const busy = Boolean(this.store.working?.() || this.switchingControl || this.cloningSession);
      const orchestratorSwitching = this.switchingControl?.kind === "orchestrator";
      return { orchestratorCap, livePlanner, liveExecutor, selPlanner, selExecutor, plannerDirty, executorDirty, dirty, busy, orchestratorSwitching };
    };
    const rootEntries = () => {
      const s = this.store.state;
      const caps = this.caps();
      const cur = currentModelOf();
      const curName = cur?.name ?? cur?.id ?? "Model";
      const entries = [{ id: "models", value: "models", label: "Model", tip: "Choose model" }];
      entries[0].value = curName;
      const orch = orchestratorDraftInfo();
      if (orch) {
        entries.push({
          id: "planner",
          label: "Planner",
          value: labelOf(orch.orchestratorCap.planners, orch.selPlanner),
          dirty: orch.plannerDirty,
          switching: orch.orchestratorSwitching,
          tip: "Choose Orchestrator Planner",
        });
        entries.push({
          id: "executor",
          label: "Executor",
          value: labelOf(orch.orchestratorCap.executors, orch.selExecutor),
          dirty: orch.executorDirty,
          switching: orch.orchestratorSwitching,
          tip: "Choose Orchestrator Executor",
        });
      } else {
        const levels = this.thinkingLevels?.() ?? [];
        if (levels.length > 0) {
          entries.push({ id: "thinking", label: "Thinking", value: s.thinking ?? "default", tip: "Choose thinking level" });
        }
      }
      const contextCap = caps?.contextWindow ?? null;
      if ((contextCap?.options?.length ?? 0) > 1) {
        entries.push({
          id: "contextWindow",
          label: "Context window",
          value: contextCap.label ?? String(contextCap.current ?? ""),
          switching: this.switchingControl?.kind === "contextWindow",
          tip: "Choose context window",
        });
      }
      const runtimeCap = caps?.providerRuntime ?? null;
      if ((runtimeCap?.options?.length ?? 0) > 1) {
        entries.push({
          id: "providerRuntime",
          label: "Provider Runtime",
          value: runtimeCap.label ?? runtimeCap.current ?? "",
          switching: this.switchingControl?.kind === "providerRuntime",
          tip: `${this.providerName()}'s internal execution backend, not the Chat's Primary Agent`,
        });
      }
      const serviceTiers = caps?.serviceTiers ?? [];
      if (serviceTiers.some((tier) => tier.id !== "default")) {
        const curTier = serviceTiers.find((tier) => tier.id === (s.serviceTier ?? "default"));
        entries.push({
          id: "serviceTier",
          label: "Speed",
          value: curTier?.label ?? s.serviceTier ?? "Standard",
          tip: "Choose service tier",
        });
      }
      return entries;
    };
    const hasRoot = () => rootEntries().length > 1;
    let picker = null;
    const syncModelsList = (cx) => {
      const favSet = favoriteSetFor(this.favoriteModels(), this.providerId());
      const scopes = providerScopesOf(allModels, tabLabel);
      if (scopes.length) {
        const scopeIdx = Math.max(0, scopes.findIndex((s) => s.provider === activeProvider));
        picker.scopes = {
          labels: scopes.map((s) => s.label),
          index: scopeIdx,
          onChange: (i, cx) => {
            activeProvider = scopes[i]?.provider ?? null;
            favoritesOnly = false;
            syncModelsList(cx);
          },
        };
      } else {
        activeProvider = null;
        picker.scopes = null;
      }
      const filtered = filterModels(allModels, { favoritesOnly, provider: activeProvider, favoriteSet: favSet });
      const { rows, showGroupHeaders } = groupModelRows(filtered, {
        favoritesOnly,
        provider: activeProvider,
        favoriteSet: favSet,
        currentModel: currentModelOf(),
      });
      picker.setItems(rows, { grouped: showGroupHeaders }, cx);
    };
    const enterPane = (nextPane, cx) => {
      pane = nextPane;
      picker.query = "";
      picker.input?.set_value?.("");
      picker.scopes = null;
      pickerError = null;
      const caps = this.caps();
      if (nextPane === "root") {
        picker.setItems(rootEntries(), { grouped: false }, cx);
      } else if (nextPane === "models") {
        if (modelsLoading) {
          picker.all = [];
          picker.grouped = false;
          picker.loading = true;
          picker.stale = true;
        } else {
          syncModelsList(cx);
        }
      } else if (nextPane === "planner" || nextPane === "executor") {
        const orch = orchestratorDraftInfo();
        const options = nextPane === "planner" ? (orch?.orchestratorCap.planners ?? []) : (orch?.orchestratorCap.executors ?? []);
        const selected = nextPane === "planner" ? orch?.selPlanner : orch?.selExecutor;
        picker.setItems(options.map((opt) => ({
          value: opt.value,
          label: opt.label,
          current: String(opt.value) === String(selected),
        })), { grouped: false }, cx);
      } else if (nextPane === "thinking") {
        const curLevel = this.store.state.thinking ?? "default";
        picker.setItems((this.thinkingLevels?.() ?? []).map((level) => ({
          value: level,
          label: level,
          current: level === curLevel,
        })), { grouped: false }, cx);
      } else if (nextPane === "contextWindow") {
        const contextCap = caps?.contextWindow ?? null;
        picker.setItems((contextCap?.options ?? []).map((opt) => ({
          value: opt.value,
          label: opt.label,
          current: String(opt.value) === String(contextCap.current),
        })), { grouped: false }, cx);
      } else if (nextPane === "providerRuntime") {
        const runtimeCap = caps?.providerRuntime ?? null;
        picker.setItems((runtimeCap?.options ?? []).map((opt) => ({
          value: opt.value,
          label: opt.label,
          current: String(opt.value) === String(runtimeCap.current),
        })), { grouped: false }, cx);
      } else if (nextPane === "serviceTier") {
        const curTier = this.store.state.serviceTier ?? "default";
        picker.setItems((caps?.serviceTiers ?? []).map((tier) => ({
          value: tier.id,
          label: tier.label ?? tier.id,
          detail: tier.description ?? "",
          current: tier.id === curTier,
        })), { grouped: false }, cx);
      }
      this.debug.mark();
      cx.notify();
    };
    const buildFooterAction = () => {
      if (pane !== "root") return null;
      const orch = orchestratorDraftInfo();
      if (!orch || (!orch.dirty && !orch.orchestratorSwitching)) return null;
      const applyDraft = (cx) => {
        if (!orch.dirty) return;
        if (!this.guardControlSwitch("Orchestrator", cx)) return;
        pickerError = null;
        const plannerTarget = (orch.orchestratorCap.planners ?? []).find((opt) => String(opt.value) === String(orch.selPlanner));
        const executorTarget = (orch.orchestratorCap.executors ?? []).find((opt) => String(opt.value) === String(orch.selExecutor));
        const onDone = (ok, cx, err) => {
          if (ok) orchestratorDraft = null;
          else if (err && this.picker === picker) pickerError = err;
          if (this.picker === picker && pane === "root") picker.setItems(rootEntries(), { grouped: false }, cx);
          cx.notify();
        };
        if (orch.plannerDirty && orch.executorDirty && plannerTarget && executorTarget) {
          this.switchOrchestratorPair(plannerTarget, executorTarget, cx, { onDone });
        } else if (orch.plannerDirty && plannerTarget) {
          this.switchOrchestrator("planner", plannerTarget, cx, { onDone });
        } else if (orch.executorDirty && executorTarget) {
          this.switchOrchestrator("executor", executorTarget, cx, { onDone });
        }
      };
      return {
        hint: orch.orchestratorSwitching ? "Reloading Antigravity…" : "Pending · 1 reload on Apply",
        secondaryAction: orch.dirty && !orch.orchestratorSwitching
          ? {
            id: "orchestrator-reset",
            label: "Reset",
            onClick: (cx) => {
              orchestratorDraft = null;
              pickerError = null;
              picker.setItems(rootEntries(), { grouped: false }, cx);
              cx.notify();
            },
          }
          : null,
        action: {
          id: "orchestrator-apply",
          label: orch.orchestratorSwitching ? "Applying…" : "Apply",
          primary: orch.dirty && !orch.busy,
          disabled: !orch.dirty || orch.busy,
          onClick: applyDraft,
        },
      };
    };
    const getSubPane = () => {
      if (pane === "root") return null;
      const canGoBack = hasRoot();
      if (pane === "models") {
        const favCount = favoriteSetFor(this.favoriteModels(), this.providerId()).size;
        return {
          id: "models",
          title: "Model",
          width: 340,
          maxRows: 9,
          canGoBack,
          hint,
          searchable: shouldShowSearch(allModels.length),
          allowFavorite: true,
          favoriteToggle: (favCount > 0 || favoritesOnly)
            ? {
              active: favoritesOnly,
              count: favCount,
              onToggle: (cx) => {
                favoritesOnly = !favoritesOnly;
                if (favoritesOnly) activeProvider = null;
                syncModelsList(cx);
                this.debug.mark();
                cx.notify();
              },
            }
            : null,
        };
      }
      if (pane === "planner" || pane === "executor") {
        const orch = orchestratorDraftInfo();
        const opts = pane === "planner" ? (orch?.orchestratorCap.planners ?? []) : (orch?.orchestratorCap.executors ?? []);
        return {
          id: pane,
          title: pane === "planner" ? "Planner" : "Executor",
          width: 290,
          maxRows: 8,
          canGoBack,
          searchable: shouldShowSearch(opts.length),
        };
      }
      const meta = {
        thinking: { title: "Thinking", width: 250, maxRows: 8 },
        contextWindow: { title: "Context window", width: 250, maxRows: 8 },
        providerRuntime: { title: "Provider Runtime", width: 260, maxRows: 8, subtitle: "Internal execution backend" },
        serviceTier: { title: "Speed", width: 250, maxRows: 8 },
      }[pane];
      return { id: pane, ...(meta ?? { title: pane, width: 260, maxRows: 8 }), canGoBack, searchable: false };
    };

    const initialPane = hasRoot() ? "root" : "models";
    pane = initialPane;
    picker = new Picker("model", "Model & settings", initialPane === "root" ? rootEntries() : [], (it, cx, { via = "enter" } = {}) => {
      if (pane === "root") {
        enterPane(it.id, cx);
        return;
      }
      if (pane === "models") {
        pickerError = null;
        orchestratorDraft = null;
        pendingModel = { provider: it.m.provider, id: it.m.id };
        cx.spawn(async (cx) => {
          try {
            await this.req("set_model", { provider: it.m.provider, modelId: it.m.id }, cx);
            const nextThinking = resolveRetainedThinking(
              this.retainedThinking,
              this.caps()?.orchestrator?.active ? [] : (this.thinkingLevels?.() ?? []),
            );
            if (nextThinking && nextThinking !== this.store.state.thinking) {
              try { await this.req("set_thinking", { level: nextThinking }, cx); } catch {}
            }
            if (this.picker === picker) {
              if (via === "enter" || !hasRoot()) {
                this.closePicker(cx);
                return;
              }
              enterPane("root", cx);
            }
          } catch (e) {
            pendingModel = null;
            if (this.picker === picker) pickerError = message(e);
            else this.flash(`set_model: ${message(e)}`, cx, { level: "error", key: "model" });
            cx.notify();
          }
        });
        return;
      }
      if (pane === "planner" || pane === "executor") {
        const orch = orchestratorDraftInfo();
        if (!orch) return enterPane("root", cx);
        if (orch.busy) return this.guardControlSwitch("Orchestrator", cx);
        const next = { planner: orch.selPlanner, executor: orch.selExecutor, [pane]: it.value };
        orchestratorDraft = (String(next.planner) === String(orch.livePlanner) && String(next.executor) === String(orch.liveExecutor))
          ? null
          : next;
        enterPane("root", cx);
        return;
      }
      if (pane === "thinking") {
        this.retainedThinking = it.value;
        pickerError = null;
        cx.spawn(async (cx) => {
          try {
            await this.req("set_thinking", { level: it.value }, cx);
            if (this.picker === picker) {
              if (via === "enter") this.closePicker(cx);
              else enterPane("root", cx);
            }
          } catch (e) {
            if (this.picker === picker) pickerError = message(e);
            else this.flash(`set_thinking: ${message(e)}`, cx, { level: "error", key: "thinking" });
            cx.notify();
          }
        });
        return;
      }
      if (pane === "contextWindow" || pane === "providerRuntime") {
        const targetPane = pane;
        const cap = this.caps()?.[targetPane] ?? null;
        if (cap && String(cap.current) === String(it.value)) {
          enterPane("root", cx);
          return;
        }
        pickerError = null;
        this.switchControl(targetPane, { value: it.value, label: it.label }, cx, {
          onDone: (ok, cx, err) => {
            if (!ok && err && this.picker === picker) pickerError = err;
            if (this.picker === picker && pane === "root") picker.setItems(rootEntries(), { grouped: false }, cx);
            cx.notify();
          },
        });
        if (this.switchingControl?.kind === targetPane) enterPane("root", cx);
        return;
      }
      if (pane === "serviceTier") {
        pickerError = null;
        cx.spawn(async (cx) => {
          try {
            await this.req("set_service_tier", { tier: it.value }, cx);
            if (this.picker === picker) {
              if (via === "enter") this.closePicker(cx);
              else enterPane("root", cx);
            }
          } catch (e) {
            if (this.picker === picker) pickerError = message(e);
            else this.flash(`set_service_tier: ${message(e)}`, cx, { level: "error", key: "service-tier" });
            cx.notify();
          }
        });
      }
    }, {
      hint,
      loading: initialPane === "models",
      twoLevel: true,
      getSubPane,
      onBack: (cx) => {
        if (pane !== "root" && hasRoot()) {
          enterPane("root", cx);
          return true;
        }
        return false;
      },
      isCurrent,
      getError: () => pickerError,
      getFooterAction: buildFooterAction,
      onToggleFavorite: (it, cx) => {
        this.toggleFavoriteModel(it.m);
        if (pane === "models") syncModelsList(cx);
        this.debug.mark();
        cx.notify();
      },
    });
    this.openPicker(picker, cx);
    if (this.picker !== picker) return;
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("models", {}, cx);
        if (this.picker !== picker) return;
        allModels = [...(d?.models ?? [])].sort((a, b) => Number(Boolean(b.enabled)) - Number(Boolean(a.enabled)));
        modelsLoading = false;
        if (pane === "models") syncModelsList(cx);
        this.debug.mark();
        cx.notify();
      } catch (e) {
        modelsLoading = false;
        if (this.picker === picker) {
          pickerError = `models: ${message(e)}`;
          if (pane === "models") {
            picker.loading = false;
            picker.stale = false;
          }
          cx.notify();
        } else {
          this.flash(`models: ${message(e)}`, cx, { level: "error" });
        }
      }
    });
  }

  openThinkingPicker(cx) {
    const cur = this.store.state.thinking ?? "off";
    const items = this.thinkingLevels().map((l) => ({ value: l, label: l, current: l === cur }));
    this.openPicker(new Picker("thinking", "Thinking level", items, (it, cx) => {
      this.closePicker(cx);
      this.fire("set_thinking", { level: it.value }, cx);
    }, { hint: keyHint("effort") }), cx);
  }

  serviceTiers() {
    return this.store.state.capabilities?.serviceTiers ?? [];
  }

  activateServiceTier(cx) {
    const tiers = this.serviceTiers();
    const accelerated = tiers.filter((tier) => tier.id !== "default");
    if (!accelerated.length) return this.flash("No accelerated service tier is available", cx, { level: "warning" });
    if (accelerated.length > 1) return this.openServiceTierPicker(cx);
    const current = this.store.state.serviceTier ?? "default";
    const tier = current === accelerated[0].id ? "default" : accelerated[0].id;
    return this.fire("set_service_tier", { tier }, cx);
  }

  openServiceTierPicker(cx) {
    const current = this.store.state.serviceTier ?? "default";
    const items = this.serviceTiers().map((tier) => ({
      value: tier.id,
      label: tier.label ?? tier.id,
      detail: tier.description ?? "",
      current: tier.id === current,
    }));
    this.openPicker(new Picker("serviceTier", "Service tier", items, (it, cx) => {
      this.closePicker(cx);
      this.fire("set_service_tier", { tier: it.value }, cx);
    }), cx);
  }

  // ---- context window & Provider Runtime (MyFlicker 2.x ACP options) --------

  contextWindowCapability() {
    return this.caps()?.contextWindow ?? null;
  }

  providerRuntimeCapability() {
    return this.caps()?.providerRuntime ?? null;
  }

  orchestratorCapability() {
    return this.caps()?.orchestrator ?? null;
  }

  // A control switch must never queue as a follow-up while the agent works:
  // it flashes instead, so nothing lands in the timeline.
  guardControlSwitch(title, cx) {
    if (!this.guardRewindPending(`switch ${title.toLowerCase()}`, cx)) return false;
    if (this.cloningSession) {
      this.flash("Still cloning this session… wait for it before switching", cx, { level: "warning" });
      return false;
    }
    if (this.switchingControl) {
      const active = this.switchingControl.title
        ?? ({ contextWindow: "context window", orchestrator: "Orchestrator", providerRuntime: "Provider Runtime" }[this.switchingControl.kind]
          ?? this.switchingControl.kind);
      this.flash(`Still switching the ${active} to ${this.switchingControl.label}…`, cx, { level: "warning" });
      return false;
    }
    if (this.store.working()) {
      this.flash(`Switch the ${title.toLowerCase()} after this run: ${this.providerName()} is still working`, cx, { level: "warning" });
      return false;
    }
    return true;
  }

  selectContextWindow(value, cx) {
    const cap = this.contextWindowCapability();
    if (!cap) return this.flash(`${this.providerName()} doesn't expose a context window`, cx, { level: "warning" });
    if ((cap.options?.length ?? 0) < 2) return this.flash(`${this.providerName()} doesn't expose selectable context windows`, cx, { level: "warning" });
    if (!value) return this.openContextWindowPicker(cx);
    if (!this.guardControlSwitch("context window", cx)) return;
    const target = this.resolveContextWindow(value);
    if (!target) return this.flash(`Unknown context window "${value}": choose ${cap.options.map((option) => option.label).join(", ")}`, cx, { level: "warning" });
    if (target.value === cap.current) return this.flash(`The context window is already ${target.label}`, cx, { level: "warning" });
    return this.switchControl("contextWindow", target, cx);
  }

  selectProviderRuntime(value, cx) {
    const cap = this.providerRuntimeCapability();
    if (!cap) return this.flash(`${this.providerName()} doesn't expose a Provider Runtime`, cx, { level: "warning" });
    if ((cap.options?.length ?? 0) < 2) return this.flash(`${this.providerName()} doesn't expose selectable Provider Runtimes`, cx, { level: "warning" });
    if (!value) return this.openProviderRuntimePicker(cx);
    if (!this.guardControlSwitch("Provider Runtime", cx)) return;
    const target = this.resolveProviderRuntime(value);
    if (!target) return this.flash(`Unknown Provider Runtime "${value}": choose ${cap.options.map((option) => option.label).join(", ")}`, cx, { level: "warning" });
    if (target.value === cap.current) return this.flash(`The Provider Runtime is already ${target.label}`, cx, { level: "warning" });
    return this.switchControl("providerRuntime", target, cx);
  }

  resolveOptionValue(options, value) {
    const wanted = String(value).trim().toLowerCase();
    const key = (item) => String(item ?? "").trim().toLowerCase();
    return (options ?? []).find((option) => key(option.value) === wanted)
      ?? (options ?? []).find((option) => key(option.label) === wanted)
      ?? (options ?? []).find((option) => key(option.label).replace(/\s+/g, "-") === wanted)
      ?? null;
  }

  resolveContextWindow(value) {
    return this.resolveOptionValue(this.contextWindowCapability()?.options, value);
  }

  resolveProviderRuntime(value) {
    return this.resolveOptionValue(this.providerRuntimeCapability()?.options, value);
  }

  openContextWindowPicker(cx) {
    const cap = this.contextWindowCapability();
    if ((cap?.options?.length ?? 0) < 2) return this.flash(`${this.providerName()} doesn't expose selectable context windows`, cx, { level: "warning" });
    if (!this.guardControlSwitch("context window", cx)) return;
    const items = cap.options.map((option) => ({ value: String(option.value), label: option.label, current: option.value === cap.current }));
    this.openPicker(new Picker("contextWindow", "Context window", items, (it, cx) => {
      this.closePicker(cx);
      this.switchControl("contextWindow", { value: it.value, label: it.label }, cx);
    }), cx);
  }

  openProviderRuntimePicker(cx) {
    const cap = this.providerRuntimeCapability();
    if ((cap?.options?.length ?? 0) < 2) return this.flash(`${this.providerName()} doesn't expose selectable Provider Runtimes`, cx, { level: "warning" });
    if (!this.guardControlSwitch("Provider Runtime", cx)) return;
    const items = cap.options.map((option) => ({
      value: option.value,
      label: option.label,
      detail: `${this.providerName()}'s internal execution backend`,
      current: option.value === cap.current,
    }));
    this.openPicker(new Picker("providerRuntime", "Provider Runtime", items, (it, cx) => {
      this.closePicker(cx);
      this.switchControl("providerRuntime", { value: it.value, label: it.label }, cx);
    }), cx);
  }

  // The command goes to the host and the adapter answers `handled`, so the
  // optimistic composer entry is rolled back and the timeline stays clean.
  // Pending shows on the chip and in the toast stack; a failed switch keeps the
  // previous option and reports the agent's visible error notice.
  switchControl(kind, target, cx, { role = null, onDone = null } = {}) {
    const isPair = kind === "orchestrator" && role === "pair";
    const title = kind === "orchestrator" ? (isPair ? "Orchestrator" : `Orchestrator ${role}`)
      : kind === "contextWindow" ? "Context window"
      : "Provider Runtime";
    const key = kind === "orchestrator" ? "orchestrator" : kind === "contextWindow" ? "context-window" : "provider-runtime";
    if (!this.guardControlSwitch(title, cx)) return;
    if (isPair) {
      const cap = this.orchestratorCapability();
      if (cap && String(cap.planner) === String(target.planner) && String(cap.executor) === String(target.executor)) {
        return this.flash(`${title} is already ${target.label}`, cx, { level: "warning" });
      }
    } else {
      const current = kind === "orchestrator"
        ? this.orchestratorCapability()?.[role]
        : this.caps()?.[kind]?.current;
      if (current != null && String(current) === String(target.value)) {
        return this.flash(`${title} is already ${target.label}`, cx, { level: "warning" });
      }
    }
    const commandText = isPair
      ? `/orchestrator pair ${target.planner} | ${target.executor}`
      : kind === "orchestrator"
        ? `/orchestrator ${role} ${target.value}`
        : kind === "contextWindow" ? `/context-window ${target.value}` : `/runtime ${target.value}`;
    this.switchingControl = { kind, title, ...(role ? { role } : {}), value: target.value, label: target.label };
    this.flash(`Switching ${title.toLowerCase()} to ${target.label}…`, cx, { level: "info", key, loading: true });
    this.debug.mark();
    cx.notify();
    cx.spawn(async (cx) => {
      // Notice ids, not list indexes: the switch itself removes items.
      const known = new Set(this.store.items.map((it) => it.id));
      let failure = null;
      try {
        // `external`: the host never hands this text back to the composer when
        // it answers `pending` and the switch then fails.
        await this.req("send", { text: commandText, source: "external" }, cx, { timeout: 40_000 });
        const expected = isPair ? { planner: target.planner, executor: target.executor } : target.value;
        failure = await this.awaitControlSwitch(kind, expected, known, cx, role);
      } catch (e) {
        const notice = this.store.items.find((it) => it.kind === "notice" && it.level === "error" && !known.has(it.id));
        failure = notice
          ? { message: notice.text ?? "the agent rejected the switch", visible: true }
          : { message: message(e), visible: false };
      } finally {
        this.switchingControl = null;
        this.debug.mark();
        cx.notify();
      }
      onDone?.(!failure, cx, failure?.message ?? null);
      if (!failure) this.flash(`${title}: ${target.label}`, cx, { level: "success", key });
      else if (!failure.visible) this.flash(`${title} switch failed: ${failure.message}`, cx, { level: "error", key });
      else this.dismissToast(key, cx);
    });
  }

  async awaitControlSwitch(kind, value, known, cx, role = null) {
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      const notice = this.store.items.find((it) => it.kind === "notice" && it.level === "error" && !known.has(it.id));
      if (notice) return { message: notice.text ?? "the agent rejected the switch", visible: true };
      const cap = kind === "orchestrator" ? this.caps()?.orchestrator : this.caps()?.[kind];
      if (kind === "orchestrator") {
        if (role === "pair" && value && typeof value === "object") {
          if (cap && String(cap.planner) === String(value.planner) && String(cap.executor) === String(value.executor)) return null;
        } else if (cap && role && String(cap[role]) === String(value)) return null;
      } else if (cap && String(cap.current) === String(value)) return null;
      await cx.sleep(120);
    }
    return { message: "no confirmation from the agent in time", visible: false };
  }

  // ---- Antigravity Orchestrator Planner/Executor pair ---------------------

  selectOrchestrator(rest, cx) {
    const cap = this.orchestratorCapability();
    if (!cap) return this.flash(`${this.providerName()} doesn't expose Orchestrator settings`, cx, { level: "warning" });
    if (!rest) return this.openOrchestratorPicker(cx);
    const pairMatch = /^pair(?:\s+([\s\S]+))?$/i.exec(rest);
    if (pairMatch) {
      const parts = (pairMatch[1] ?? "").split("|").map((part) => part.trim());
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return this.flash("Usage: /orchestrator [planner|executor] [model] | pair <planner> | <executor>", cx, { level: "warning" });
      }
      if (!this.guardControlSwitch("Orchestrator", cx)) return;
      const planners = cap.planners ?? [];
      const executors = cap.executors ?? [];
      const plannerTarget = this.resolveOptionValue(planners, parts[0]);
      if (!plannerTarget) {
        return this.flash(`Unknown Orchestrator planner "${parts[0]}": choose ${planners.map((option) => option.label).join(", ")}`, cx, { level: "warning" });
      }
      const executorTarget = this.resolveOptionValue(executors, parts[1]);
      if (!executorTarget) {
        return this.flash(`Unknown Orchestrator executor "${parts[1]}": choose ${executors.map((option) => option.label).join(", ")}`, cx, { level: "warning" });
      }
      const plannerChanged = String(cap.planner) !== String(plannerTarget.value);
      const executorChanged = String(cap.executor) !== String(executorTarget.value);
      if (!plannerChanged && !executorChanged) {
        return this.flash(`The Orchestrator pair is already ${plannerTarget.label} → ${executorTarget.label}`, cx, { level: "warning" });
      }
      if (plannerChanged && executorChanged) return this.switchOrchestratorPair(plannerTarget, executorTarget, cx);
      return plannerChanged
        ? this.switchOrchestrator("planner", plannerTarget, cx)
        : this.switchOrchestrator("executor", executorTarget, cx);
    }
    const roleMatch = /^(planner|executor)(?:\s+([\s\S]+))?$/i.exec(rest);
    if (!roleMatch) return this.flash("Usage: /orchestrator [planner|executor] [model] | pair <planner> | <executor>", cx, { level: "warning" });
    const role = roleMatch[1].toLowerCase();
    const value = (roleMatch[2] ?? "").trim();
    if (!value) return this.openOrchestratorPicker(cx, { role });
    if (!this.guardControlSwitch(`Orchestrator ${role}`, cx)) return;
    const options = role === "planner" ? (cap.planners ?? []) : (cap.executors ?? []);
    const target = this.resolveOptionValue(options, value);
    if (!target) return this.flash(`Unknown Orchestrator ${role} "${value}": choose ${options.map((option) => option.label).join(", ")}`, cx, { level: "warning" });
    if (String(cap[role]) === String(target.value)) {
      return this.flash(`The Orchestrator ${role} is already ${target.label}`, cx, { level: "warning" });
    }
    return this.switchOrchestrator(role, target, cx);
  }

  openOrchestratorPicker(cx, { role = "planner" } = {}) {
    const cap = this.orchestratorCapability();
    if (!cap) return this.flash(`${this.providerName()} doesn't expose Orchestrator settings`, cx, { level: "warning" });
    const planners = cap.planners ?? [];
    const executors = cap.executors ?? [];
    if (!planners.length && !executors.length) {
      return this.flash(`${this.providerName()} exposes no selectable Orchestrator models`, cx, { level: "warning" });
    }
    if (!this.guardControlSwitch("Orchestrator", cx)) return;
    const roles = ["planner", "executor"];
    let roleIndex = Math.max(0, roles.indexOf(role));
    const itemsFor = (index) => {
      const currentRole = roles[index];
      const options = currentRole === "planner" ? planners : executors;
      return options.map((option) => ({
        value: option.value,
        label: option.label,
        detail: currentRole === "planner" ? "Orchestrator Planner" : "Orchestrator Executor",
        current: String(option.value) === String(cap[currentRole]),
      }));
    };
    const picker = new Picker("orchestrator", "Orchestrator", itemsFor(roleIndex), (it, cx) => {
      this.closePicker(cx);
      this.switchOrchestrator(roles[roleIndex], { value: it.value, label: it.label }, cx);
    }, {
      scopes: {
        labels: ["Planner", "Executor"],
        index: roleIndex,
        onChange: (i, cx) => {
          if (i !== roleIndex) roleIndex = i;
          if (picker.scopes) picker.scopes.index = i;
          picker.setItems(itemsFor(roleIndex), {}, cx);
          this.debug.mark();
        },
      },
    });
    this.openPicker(picker, cx);
  }

  switchOrchestrator(role, target, cx, opts = {}) {
    return this.switchControl("orchestrator", target, cx, { role, ...opts });
  }

  switchOrchestratorPair(plannerTarget, executorTarget, cx, opts = {}) {
    return this.switchControl("orchestrator", {
      value: `${plannerTarget.value}|${executorTarget.value}`,
      planner: plannerTarget.value,
      executor: executorTarget.value,
      label: `${plannerTarget.label} → ${executorTarget.label}`,
    }, cx, { role: "pair", ...opts });
  }

  // A whole-session clone (ACP session/fork): this Chat moves into the copy,
  // the original session keeps everything and stays in /resume. It never goes
  // through the composer as a follow-up, so a failure cannot queue a run.
  cloneSession(rest, cx) {
    if (rest) return this.flash("Cloning takes the whole session: run /clone-session on its own", cx, { level: "warning" });
    if (this.cloningSession) return this.flash("Still cloning this session…", cx, { level: "warning" });
    if (!this.guardControlSwitch("session", cx)) return;
    const before = this.store.state.sessionFile ?? null;
    const known = new Set(this.store.items.map((it) => it.id));
    this.cloningSession = true;
    this.flash("Cloning the whole session…", cx, { level: "info", key: "clone-session", loading: true });
    this.debug.mark();
    cx.notify();
    cx.spawn(async (cx) => {
      let failure = null;
      try {
        // `external`: the host never hands this text back to the composer when
        // it answers `pending` and the clone then fails.
        await this.req("send", { text: "/clone-session", source: "external" }, cx, { timeout: 90_000 });
        failure = await this.awaitSessionClone(before, known, cx);
      } catch (e) {
        failure = { message: message(e), visible: true };
      } finally {
        this.cloningSession = false;
        this.debug.mark();
        cx.notify();
      }
      if (!failure) this.flash("Cloned the whole session: the original stays in /resume", cx, { level: "success", key: "clone-session" });
      else if (!failure.visible) this.flash(`Cloning the session failed: ${failure.message}`, cx, { level: "error", key: "clone-session" });
      else this.dismissToast("clone-session", cx);
    });
  }

  // The clone shows up as this Chat's new session file; a failure as a new error notice.
  async awaitSessionClone(before, known, cx) {
    const deadline = Date.now() + 85_000;
    while (Date.now() < deadline) {
      if ((this.store.state.sessionFile ?? null) !== before) return null;
      const notice = this.store.items.find((it) => it.kind === "notice" && it.level === "error" && !known.has(it.id));
      if (notice) return { message: notice.text ?? "the agent rejected the clone", visible: true };
      await cx.sleep(120);
    }
    return { message: "no confirmation from the agent in time", visible: false };
  }

  // Permission modes (capabilities.permissionModes): Ask, Accept edits, Plan… as the agent names them.
  openModePicker(cx) {
    const s = this.store.state;
    const items = (s.capabilities?.permissionModes ?? []).map((m) => ({ value: m.id, label: m.label, detail: m.description ?? "", current: m.id === s.permissionMode }));
    if (!items.length) return this.flash(`${this.providerName()} has no permission modes`, cx, { level: "warning" });
    this.openPicker(new Picker("permission", "Permission mode", items, (it, cx) => {
      this.closePicker(cx);
      this.fire("set_permission_mode", { mode: it.value }, cx);
    }, { hint: keyHint("mode") }), cx);
  }

  // What the agent can do (state.capabilities); null until the host says.
  caps() {
    return this.store.state.capabilities ?? null;
  }

  thinkingLevels() {
    return this.caps()?.thinkingLevels ?? [];
  }

  providerId() {
    return this.store.state.provider ?? this.conn?.provider ?? this.provider ?? DEFAULT_PROVIDER;
  }

  providerName() {
    return this.store.state.providerName ?? PROVIDER_NAMES[this.providerId()] ?? "the agent";
  }

  // Who the left rail names on a message: the person at the keyboard (their home
  // folder's name, short and never a token) and the Primary Agent's provider.
  // `homeDir` is read once when the view opens; a render never calls home().
  userName() {
    return baseName(this.homeDir ?? "") || "You";
  }

  providerLabel() {
    return PROVIDER_NAMES[this.providerId()] ?? this.providerName();
  }

  // /resume: this folder's sessions, or every folder's (Tab, as in Pi's own picker),
  // every one, newest first. The host searches them (name, first message, folder) as
  // the filter changes, and is asked again while it's still reading them (`loading`).
  // This folder's switches this chat; another folder's opens in a chat tab there.
  openSessionsPicker(cx) {
    const SCOPES = ["cwd", "all"];
    let seq = 0;
    const row = (s, scope, now) => ({
      value: s.path, s, current: s.path === this.store.state.sessionFile,
      label: oneLine(s.name || s.firstMessage) || baseName(s.path),
      meta: [scope === "all" && s.cwd ? tildePath(s.cwd, this.homeDir) : null, s.messageCount == null ? null : plural(s.messageCount, "message"), relTime(s.modified, now)]
        .filter(Boolean).join(" · "),
    });
    const load = (cx, refresh) => {
      const n = ++seq;
      const live = () => n === seq && this.picker === picker;
      cx.spawn(async (cx) => {
        try {
          for (let again = refresh; ; again = false) {
            const scope = SCOPES[picker.scopes.index];
            const d = await this.req("sessions", { scope, query: picker.query, refresh: again }, cx);
            if (!live()) return;
            const provider = this.providerId();
            if (["codex", "pi", "claude", "agy", "myflicker"].includes(provider)) {
              await this.rewindAliases.load();
              if (!live()) return;
            }
            const now = Date.now();
            picker.empty = scope === "all" ? "No sessions yet" : "No sessions in this folder yet";
            // A host from before this picker (a chat open across the upgrade) ignores `query`, has no
            // `loading`: the picker filters what it sent itself, as it did then.
            if (d && !("loading" in d)) picker.onQuery = null;
            const sessions = Array.isArray(d?.sessions) ? d.sessions : [];
            const listedPaths = new Set(sessions.map((session) => session?.path).filter((path) => typeof path === "string" && path));
            const seenPaths = new Set();
            const visible = [];
            for (const session of sessions) {
              if (typeof session?.path !== "string" || !session.path) {
                visible.push(session);
                continue;
              }
              const canonical = this.rewindAliases.resolve(provider, session.path);
              if (canonical === session.path) {
                if (!seenPaths.has(canonical)) visible.push(session);
                seenPaths.add(canonical);
                continue;
              }
              if (listedPaths.has(canonical) || seenPaths.has(canonical)) continue;
              const pending = this.rewindAliases.recovery(provider, session.path);
              if (pending?.pending !== true || picker.query.trim()) continue;
              visible.push({
                ...session,
                path: canonical,
                name: `Rewound ${this.providerName()} session`,
                firstMessage: "",
                messageCount: null,
                modified: null,
              });
              seenPaths.add(canonical);
            }
            picker.setItems(visible.map((session) => row(session, scope, now)), { progress: d?.loading ?? null }, cx);
            this.debug.mark();
            cx.notify();
            if (!d?.loading) return;
            await cx.sleep(300);
            if (!live()) return;
          }
        } catch (e) {
          if (!live()) return;
          picker.setItems([], {}, cx);
          this.flash(`sessions: ${message(e)}`, cx, { level: "error" });
        }
      });
    };
    const picker = new Picker("sessions", "Resume a session", [], (it, cx) => {
      if (!this.guardRewindPending("switch sessions", cx)) return;
      this.closePicker(cx);
      // (A host older than `here` lists only this folder's.)
      if (it.s.here !== false || !it.s.cwd) this.fire("switch_session", { path: it.value }, cx);
      else this.newChat(cx, { cwd: it.s.cwd, session: it.value });
    }, {
      hint: keyHint("resume"), loading: true,
      scopes: { labels: ["This folder", "All folders"], index: 0, onChange: (_i, cx) => load(cx, true) },
      onQuery: (cx) => load(cx, false),
    });
    this.openPicker(picker, cx);
    load(cx, true);
  }

  // /fork: the person's messages, newest first. The pick makes a new session up to
  // that message (the agent's own fork; this one stays as it was) and puts the
  // message back in the composer, to edit and send.
  openForkPicker(cx) {
    if (this.sub) return this.flash("/fork isn't available in a Delegated Session's chat: its parent drives this session", cx, { level: "warning" });
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("fork_points", {}, cx);
        const items = (d?.points ?? []).map((p, i) => ({ value: p.id, label: oneLine(p.text) || "(an image)", detail: i === 0 ? "the last message" : null }));
        if (!items.length) return this.flash("Nothing to fork from yet", cx, { level: "warning" });
        this.openPicker(new Picker("fork", "Fork from a message", items, (it, cx) => {
          if (!this.guardRewindPending("fork this session", cx)) return;
          this.closePicker(cx);
          this.fire("fork", { point: it.value }, cx, (r, cx) => {
            this.composer.set(r?.text ?? "");
            this.composer.focus();
          });
        }), cx);
      } catch (e) {
        this.flash(`fork: ${message(e)}`, cx, { level: "error" });
      }
    });
  }

  rewindUnavailableReason() {
    if (this.groupMode || this.sub) return "/rewind is only available in a Primary Chat";
    if (!this.rewindProviderId()) return `This Chat does not have ${this.providerName()} rewind support`;
    if (typeof this.store.state.sessionFile !== "string" || !this.store.state.sessionFile) return `Wait for ${this.providerName()} to finish opening this session before rewinding`;
    if (this.store.state.phase !== "idle" || this.store.state.dialog || this.store.state.dialogsPending) return `Wait until ${this.providerName()} is idle and all approvals are closed`;
    if (this.handoff || this.store.state.handoff) return "Return to Chat before rewinding this conversation";
    if ((this.delegation?.runs ?? []).some((run) => !["completed", "stopped", "failed"].includes(run.status))) {
      return "Wait until related Delegation Runs are finished before rewinding";
    }
    const queue = this.sendQueue.stateFor(this.primaryQueueRecipientId);
    if (queue.active || queue.editing) return "Finish the active queued message or edit before rewinding";
    if (queue.paused && !["stopped", "rewind"].includes(queue.paused.status)) return "Resolve the paused queue state before rewinding";
    return null;
  }

  guardRewindPending(action, cx) {
    if (this.rewindBlocked) {
      this.flash(`The ${this.providerName()} history is blocked. Use /rewind to retry history verification before you ${action}.`, cx, { level: "warning" });
      return false;
    }
    if (!this.rewindPending) return true;
    this.flash(`Wait until the ${this.providerName()} rewind finishes before you ${action}`, cx, { level: "warning" });
    return false;
  }

  retryBlockedRewind(cx) {
    const blocked = this.rewindBlocked;
    if (!blocked || blocked.checking) return false;
    blocked.checking = true;
    this.debug?.mark();
    cx?.notify();
    cx.spawn(async (cx) => {
      try {
        await this.req("switch_session", { path: blocked.sessionFile }, cx, { timeout: 90_000 });
        const ids = await this.loadRewindTurnIds(cx, this.rewindProviderId());
        if (this.sameRewindTurnIds(ids, blocked.pending.expectedTurnIds)) {
          if (["agy", "myflicker"].includes(blocked.pending.provider) && blocked.pending.rewindMode === "context") {
            await this.rewindAliases.load();
            const entry = this.rewindAliases.resolvedHistory(blocked.pending.provider, this.store.state.sessionFile ?? blocked.sessionFile);
            const context = Array.isArray(entry?.prefix) ? rewindContextPreview(entry.prefix) : null;
            // Restarted drafts only retain the bounded context summary. A live
            // pending rewind still has the full preview; finishRewind compares
            // that complete prefix with the committed alias below.
            if (Object.hasOwn(blocked.pending, "contextReference")) {
              if (entry?.beforeTurnId === blocked.pending.beforeTurnId && entry.mode === "context"
                && context?.reference === blocked.pending.contextReference
                && JSON.stringify(context.included) === JSON.stringify(blocked.pending.contextIncluded)
                && JSON.stringify(context.omitted) === JSON.stringify(blocked.pending.contextOmitted)) {
                blocked.pending.preview.context = context;
              } else throw new Error("the committed context no longer matches the verified preview");
            }
          }
          await this.finishRewind(blocked.pending, this.store.state.sessionFile ?? blocked.pending.newSessionFile ?? blocked.sessionFile, cx);
          return;
        }
        if (this.sameRewindTurnIds(ids, blocked.pending.snapshotTurnIds)) {
          await this.removePreviousRewindDraft(blocked.pending);
          if (blocked.pending.blockedDraftScopeKey) {
            const restored = blocked.pending.previousRewindDraftActive
              ? blocked.pending.draft ?? { text: "", images: [], quotes: [] }
              : { text: "", images: [], quotes: [] };
            const saved = await this.rewindAliases.saveDraft(blocked.pending.blockedDraftScopeKey, restored);
            if (saved === false) throw new Error("the original draft could not be saved after confirming the rewind did not apply");
          }
          this.composer.restoreDraft(blocked.pending.draft);
          this.rewindDraftActive = blocked.pending.previousRewindDraftActive;
          this.rewindRequiresAttachments = blocked.pending.previousRewindRequiresAttachments;
          this.rewindBlocked = null;
          if (!blocked.pending.pauseAdded && blocked.pending.previousPause) {
            this.sendQueue.restorePause(this.primaryQueueRecipientId, blocked.pending.previousPause);
          }
          this.cancelRewindPending(blocked.pending);
          this.flash(`${this.providerName()} history and draft were restored.`, cx, { level: "success", key: "rewind-recovery" });
          return;
        }
        this.flash(`${this.providerName()} history is still blocked because neither the original nor selected cut could be verified.`, cx, { level: "error", key: "rewind-recovery" });
      } catch (error) {
        this.flash(`${this.providerName()} history is still blocked. Use /rewind to retry history verification. ${message(error)}`, cx, { level: "error", key: "rewind-recovery" });
      } finally {
        blocked.checking = false;
      }
      this.debug.mark();
      cx.notify();
    });
    return true;
  }

  // The three Loom wrappers share one protocol shape. A provider must opt in
  // through its explicit capability before its control namespace is exposed.
  rewindProviderId() {
    const provider = this.providerId();
    const caps = this.caps();
    if (provider === "codex" && caps?.codexRewind === true) return provider;
    if (provider === "pi" && caps?.piRewind === true) return provider;
    if (provider === "claude" && caps?.claudeRewind === true) return provider;
    if (provider === "agy" && caps?.agyRewind === true) return provider;
    if (provider === "myflicker" && caps?.myflickerRewind === true) return provider;
    return null;
  }

  canRewindItem(item) {
    if (this.groupMode || this.sub || !this.rewindProviderId() || item?.kind !== "user") return false;
    if (item.parent || item.from || !["composer", "queued"].includes(item.source)) return false;
    return this.store.get?.(item.id) === item;
  }

  openRewindForItem(item, cx) {
    if (!this.canRewindItem(item)) return false;
    // Timeline rows currently have no native cutpoint identity. Open the
    // neighbor-aware picker rather than guessing by repeated prompt text/index.
    return this.openRewindPicker(cx, this.composer.draft(), item);
  }

  rewindSourceHint(sourceItem) {
    const users = this.store.items.filter((item) => item?.kind === "user" && !item.parent);
    const selected = users.findIndex((item) => item.id === sourceItem?.id);
    const brief = (item) => {
      const text = String(stripClientEnvelopes(item?.text ?? "")).replace(/\s+/g, " ").trim()
        || (this.rewindItemAttachmentCount(item) ? "(an image)" : "(empty message)");
      return text.length > 34 ? `${text.slice(0, 33).trimEnd()}…` : text;
    };
    const parts = [`Clicked: “${brief(sourceItem)}”`];
    if (selected > 0) parts.push(`Previous: “${brief(users[selected - 1])}”`);
    if (selected >= 0 && selected + 1 < users.length) parts.push(`Next: “${brief(users[selected + 1])}”`);
    parts.push("rewind uses a whole-turn boundary");
    return parts.join(" · ");
  }

  rewindItemAttachmentFiles(item) {
    const files = Array.isArray(item?.imageFiles)
      ? item.imageFiles
      : Array.isArray(item?.imagePaths)
        ? item.imagePaths.map((path, index) => ({ path, size: item.imageSizes?.[index] }))
        : [];
    return files.filter((file) => typeof file?.path === "string" && file.path.trim()).map((file) => ({
      path: file.path,
      size: file.size ?? null,
    }));
  }

  rewindItemAttachmentCount(item) {
    const declared = typeof item?.images === "number"
      ? item.images
      : Array.isArray(item?.images) ? item.images.length : 0;
    return Math.max(Number.isSafeInteger(declared) && declared > 0 ? declared : 0, this.rewindItemAttachmentFiles(item).length);
  }

  rewindSourceMatch(rows, sourceItem, pending) {
    if (!sourceItem || !this.canRewindItem(sourceItem)
      || this.store.state.sessionFile !== pending.oldSessionFile
      || !Number.isSafeInteger(sourceItem.ts) || sourceItem.ts < 0) return null;
    const visibleText = (value) => String(stripClientEnvelopes(value ?? "")).replace(/\s+/g, " ").trim();
    const sourceText = visibleText(sourceItem.text);
    const sourceHasAttachments = this.rewindItemAttachmentCount(sourceItem) > 0;
    const matches = rows.filter((row) => rewindPointTimestampMs(row.value) === sourceItem.ts
      && visibleText(row.text) === sourceText
      && Boolean(row.requiresAttachments) === sourceHasAttachments);
    return matches.length === 1 ? matches[0] : null;
  }

  rewindTimelineItemForRow(row, pending) {
    if (!row || this.store.state.sessionFile !== pending.oldSessionFile) return null;
    const timestampMs = rewindPointTimestampMs(row.value);
    if (timestampMs === null) return null;
    const visibleText = (value) => String(stripClientEnvelopes(value ?? "")).replace(/\s+/g, " ").trim();
    const text = visibleText(row.text);
    const hasAttachments = Boolean(row.requiresAttachments);
    const nativeMatches = (pending.rows ?? []).filter((candidate) => rewindPointTimestampMs(candidate.value) === timestampMs
      && visibleText(candidate.text) === text
      && Boolean(candidate.requiresAttachments) === hasAttachments);
    if (nativeMatches.length !== 1 || nativeMatches[0].value !== row.value) return null;
    const matches = this.store.items.filter((item) => this.canRewindItem(item)
      && item.ts === timestampMs
      && visibleText(item.text) === text
      && (this.rewindItemAttachmentCount(item) > 0) === hasAttachments);
    return matches.length === 1 ? matches[0] : null;
  }

  rewindControlText(operation, value = null, provider = this.rewindProviderId()) {
    if (!["codex", "pi", "claude", "agy", "myflicker"].includes(provider)) return null;
    if (operation === "list") return `\u0000herdr-loom:${provider}-rewind:list:v1`;
    if (operation === "apply" && typeof value === "string" && value) return `\u0000herdr-loom:${provider}-rewind:apply:v1:${value}`;
    return null;
  }

  rewindDraftSnapshot() {
    return {
      text: this.composer.value,
      requiresAttachments: this.rewindRequiresAttachments === true,
      images: [...this.composer.chips],
      quotes: [...(this.composer.quotes ?? [])],
    };
  }

  syncRewindDraftScope(sessionFile, cx) {
    const provider = this.rewindProviderId();
    if (this.sub || !provider || !sessionFile || this.rewindPending) return;
    if (this.rewindDraftRequestedSessionFile === sessionFile) return;
    this.rewindDraftRequestedSessionFile = sessionFile;
    const token = this.rewindDraftScopeToken += 1;
    cx.spawn(async (cx) => {
      try {
        await this.rewindAliases.load();
        if (token !== this.rewindDraftScopeToken) return;
        const canonicalFile = this.rewindAliases.resolve(provider, sessionFile);
        const nextKey = rewindDraftScopeKey(provider, canonicalFile);
        if (!nextKey || nextKey === this.rewindDraftKey) return;

        const previousKey = this.rewindDraftKey;
        const currentDraft = this.rewindDraftActive ? this.rewindDraftSnapshot() : null;
        const leavingDraft = currentDraft && /^\/(?:new|resume)(?:\s|$)/i.test(currentDraft.text.trim())
          ? this.rewindDraftLastSnapshot : currentDraft;
        const leavingHasContent = leavingDraft && (leavingDraft.text || leavingDraft.requiresAttachments
          || leavingDraft.images.length || leavingDraft.quotes.length);
        this.rewindDraftSaveToken = (this.rewindDraftSaveToken ?? 0) + 1;
        if (previousKey && leavingHasContent) {
          this.rewindDraftSaving = this.rewindDraftSaving.then(() => this.rewindAliases.saveDraft(previousKey, leavingDraft));
          await this.rewindDraftSaving;
        }
        if (token !== this.rewindDraftScopeToken) return;

        const wasActive = this.rewindDraftActive;
        this.rewindDraftActive = false;
        this.rewindRequiresAttachments = false;
        this.rewindDraftLastSnapshot = null;
        if (wasActive) {
          for (const recovery of [...this.composer.recoveries]) {
            if (recovery.rewindRecoveryId) this.composer.removeRecovery(recovery.id);
          }
          this.composer.clear();
        }
        this.rewindDraftKey = nextKey;
        this.restoreRewindDraft(nextKey, token, cx);
      } catch (error) {
        if (token === this.rewindDraftScopeToken) this.rewindDraftRequestedSessionFile = null;
        this.flash(`rewind draft: ${message(error)}`, cx, { level: "error" });
        cx.notify();
      }
    });
  }

  async saveBlockedRewindDraft(pending, draft = this.rewindDraftSnapshot()) {
    const currentSessionFile = this.store.state.sessionFile ?? pending.oldSessionFile;
    await this.rewindAliases.load();
    const sessionFile = this.rewindAliases.resolve(pending.provider, currentSessionFile);
    const scopeKey = rewindDraftScopeKey(pending.provider, sessionFile);
    if (!scopeKey) throw new Error("the original rewind draft scope is unavailable");
    const blocked = {
      provider: pending.provider,
      sessionFile,
      originSessionFile: pending.oldSessionFile,
      mode: pending.rewindMode ?? "exact",
      beforeTurnId: pending.beforeTurnId,
      expectedTurnIds: pending.expectedTurnIds,
      snapshotTurnIds: pending.snapshotTurnIds,
      keptAnchorIds: pending.keptAnchorIds ?? [],
      originalDraft: pending.draft,
      selectedImages: pending.selectedImageFiles ?? [],
      expectedAttachmentCount: pending.expectedAttachmentCount ?? 0,
      requiresAttachments: this.rewindRequiresAttachments,
      recoveryId: pending.recoveryId ?? null,
      pauseAdded: pending.pauseAdded === true,
      previousPause: pending.previousPause ?? null,
      previousRewindDraftActive: pending.previousRewindDraftActive === true,
      previousRewindRequiresAttachments: pending.previousRewindRequiresAttachments === true,
      contextReference: pending.contextReference ?? pending.preview?.context?.reference ?? null,
      contextIncluded: pending.contextIncluded ?? pending.preview?.context?.included ?? null,
      contextOmitted: pending.contextOmitted ?? pending.preview?.context?.omitted ?? null,
    };
    if (pending.recoveryId) {
      const recoverySaved = await this.rewindAliases.saveRecoveryDraft(scopeKey, pending.recoveryId, pending.draft);
      if (recoverySaved === false) throw new Error("the original unsent draft recovery could not be moved to the active session");
    }
    const saved = await this.rewindAliases.saveDraft(scopeKey, {
      text: draft.text,
      requiresAttachments: draft.requiresAttachments,
      images: draft.images,
      quotes: draft.quotes,
      rewindBlocked: blocked,
    });
    if (saved === false) throw new Error("the draft store declined the blocked rewind checkpoint");
    pending.blockedDraftScopeKey = scopeKey;
    this.rewindDraftKey = scopeKey;
    if (this.rewindBlocked?.pending === pending) this.rewindBlocked.sessionFile = sessionFile;
  }

  restoreRewindDraft(scopeKey, token, cx) {
    if (token !== this.rewindDraftScopeToken || scopeKey !== this.rewindDraftKey) return;
    const saved = this.rewindAliases.draft(scopeKey);
    if (!saved) return;
    if (!this.composer.hasDraft()) {
      this.rewindDraftActive = true;
      this.rewindRequiresAttachments = saved.requiresAttachments === true;
      this.composer.restoreDraft(saved);
      this.rewindDraftLastSnapshot = this.rewindDraftSnapshot();
      if (this.rewindRequiresAttachments) this.flash("One or more original attachments still need to be added. The available files stay on the draft.", cx, { level: "warning" });
    }
    if (saved.rewindBlocked?.sessionFile && saved.rewindBlocked.provider === this.rewindProviderId()) {
      const record = saved.rewindBlocked;
      const pending = {
        status: "blocked",
        provider: record.provider,
        oldSessionFile: record.originSessionFile ?? record.sessionFile,
        rewindMode: record.mode,
        beforeTurnId: record.beforeTurnId,
        expectedTurnIds: record.expectedTurnIds,
        snapshotTurnIds: record.snapshotTurnIds,
        keptAnchorIds: record.keptAnchorIds,
        draft: record.originalDraft,
        preview: { text: saved.text, quotes: saved.quotes, requiresAttachments: record.requiresAttachments, context: { prefix: [] } },
        selectedImageFiles: record.selectedImages,
        expectedAttachmentCount: record.expectedAttachmentCount,
        recoveryId: record.recoveryId,
        pauseAdded: record.pauseAdded,
        previousPause: record.previousPause,
        previousRewindDraftActive: record.previousRewindDraftActive,
        previousRewindRequiresAttachments: record.previousRewindRequiresAttachments,
        contextReference: record.contextReference,
        contextIncluded: record.contextIncluded,
        contextOmitted: record.contextOmitted,
        blockedDraftScopeKey: scopeKey,
      };
      this.rewindPending = pending;
      this.rewindBlocked = {
        sessionFile: record.sessionFile,
        checking: false,
        pending,
      };
      this.flash(`The previous rewind is unverified. Use /rewind to reload and verify history before sending.`, cx, { level: "warning" });
    }
    for (const draft of saved.recoveries ?? []) {
      if (this.composer.recoveries.some((entry) => entry.rewindRecoveryId === draft.id)) continue;
      const recovery = this.composer.addRecovery({ ...draft, label: draft.label ?? "Before rewind" }, "saved");
      if (recovery) recovery.rewindRecoveryId = draft.id;
    }
    this.debug.mark();
    cx.notify();
  }

  persistRewindDraft(cx) {
    const scopeKey = this.rewindDraftKey;
    if (!this.rewindDraftActive || !scopeKey) return;
    const draft = this.rewindDraftSnapshot();
    const trimmed = draft.text.trim();
    const command = /^\/(?:new|resume)(?:\s|$)/i.test(trimmed)
      || (this.rewindBlocked && /^\/rewind(?:\s|$)/i.test(trimmed));
    if (!command) this.rewindDraftLastSnapshot = draft;
    const token = this.rewindDraftSaveToken = (this.rewindDraftSaveToken ?? 0) + 1;
    cx?.timer?.after?.(250, (cx) => {
      if (token !== this.rewindDraftSaveToken || !this.rewindDraftActive || scopeKey !== this.rewindDraftKey) return;
      if (this.rewindBlocked?.pending) {
        if (command) return;
        this.rewindDraftSaving = this.rewindDraftSaving.then(() => this.saveBlockedRewindDraft(this.rewindBlocked.pending, draft)).catch((error) => {
          this.log(`blocked rewind draft save failed: ${message(error)}`);
          this.flash(`Could not save the blocked rewind draft: ${message(error)}`, cx, { level: "error" });
          cx.notify();
        });
        return;
      }
      if (command) {
        const last = this.rewindDraftLastSnapshot;
        if (last) {
          this.rewindDraftSaving = this.rewindDraftSaving.then(() => this.rewindAliases.saveDraft(scopeKey, last)).catch((error) => {
            this.log(`rewind draft save failed: ${message(error)}`);
            this.flash(`Could not save the rewind draft: ${message(error)}`, cx, { level: "error" });
            cx.notify();
          });
        }
        return;
      }
      this.rewindDraftLastSnapshot = draft;
      this.rewindDraftSaving = this.rewindDraftSaving.then(() => this.rewindAliases.saveDraft(scopeKey, draft)).catch((error) => {
        this.log(`rewind draft save failed: ${message(error)}`);
        this.flash(`Could not save the rewind draft: ${message(error)}`, cx, { level: "error" });
        cx.notify();
      });
    });
  }

  async savePreviousRewindDraft(pending) {
    const draft = pending?.draft;
    if (!draft) return null;
    const text = String(draft.message ?? draft.text ?? "").trim();
    const commandOnly = text.toLowerCase() === "/rewind"
      && !(draft.images?.length) && !(draft.quotes?.length) && !draft.kind && !draft.sessionId;
    if (commandOnly || (!text && !(draft.images?.length) && !(draft.quotes?.length) && !draft.kind && !draft.sessionId)) return null;
    const id = pending.recoveryId ?? `rewind-${hexId(8)}`;
    pending.recoveryId = id;
    const saved = { ...draft, label: draft.label ?? "Before rewind" };
    const scopeKey = this.rewindDraftKey
      ?? rewindDraftScopeKey(pending.provider, this.rewindAliases.resolve(pending.provider, pending.oldSessionFile));
    await this.rewindAliases.saveRecoveryDraft(scopeKey, id, saved);
    if (!this.composer.recoveries.some((entry) => entry.rewindRecoveryId === id)) {
      const recovery = this.composer.addRecovery(saved, "saved");
      if (recovery) recovery.rewindRecoveryId = id;
    }
    return id;
  }

  async removePreviousRewindDraft(pending) {
    const id = pending?.recoveryId;
    if (!id) return;
    try {
      const scopeKey = this.rewindDraftKey
        ?? rewindDraftScopeKey(pending.provider, this.rewindAliases.resolve(pending.provider, pending.oldSessionFile));
      await this.rewindAliases.removeRecoveryDraft(scopeKey, id);
      const recovery = this.composer.recoveries.find((entry) => entry.rewindRecoveryId === id);
      if (recovery) this.composer.removeRecovery(recovery.id);
    } catch (error) {
      this.log(`rewind draft recovery cleanup failed: ${message(error)}`);
    }
  }

  cancelRewindPending(pending = this.rewindPending) {
    if (!pending || this.rewindPending !== pending || pending.status === "running") return false;
    if (pending.pauseAdded) this.sendQueue.restorePause(this.primaryQueueRecipientId, pending.previousPause);
    this.rewindPending = null;
    return true;
  }

  openRewindPicker(cx, draft = this.composer.draft(), sourceItem = null) {
    if (this.rewindBlocked) return this.retryBlockedRewind(cx);
    if (this.rewindPending) return this.flash(`A ${this.providerName()} rewind is already in progress`, cx, { level: "warning" });
    if (sourceItem && !this.canRewindItem(sourceItem)) return false;
    const reason = this.rewindUnavailableReason();
    if (reason) return this.flash(reason, cx, { level: "warning" });
    const provider = this.rewindProviderId();
    const queue = this.sendQueue.stateFor(this.primaryQueueRecipientId);
    const pending = {
      status: "loading",
      provider,
      oldSessionFile: this.store.state.sessionFile ?? null,
      previousPause: queue.paused,
      previousRewindDraftActive: this.rewindDraftActive,
      previousRewindRequiresAttachments: this.rewindRequiresAttachments,
      pauseAdded: false,
      draft,
      sourceItem: null,
      row: null,
      keptAnchorIds: [],
      rows: [],
      snapshotTurnIds: [],
      expectedTurnIds: [],
      beforeTurnId: null,
    };
    if (queue.items.length && !queue.paused) {
      pending.pauseAdded = this.sendQueue.pause(this.primaryQueueRecipientId, "rewind", "Rewind is in progress");
      if (!pending.pauseAdded) return this.flash("The queued messages changed. Try /rewind again.", cx, { level: "warning" });
    }
    this.rewindPending = pending;
    const picker = new Picker("rewind", `Loading ${this.providerName()} turns…`, [], () => {}, { loading: true, empty: `No ${this.providerName()} turns to rewind` });
    this.openPicker(picker, cx);
    cx.spawn(async (cx) => {
      try {
        await this.rewindAliases.load();
        const listed = await this.req("send", { text: this.rewindControlText("list", null, provider), mode: "auto" }, cx, { timeout: 90_000 });
        if (listed?.disposition !== "handled") throw new Error(`${this.providerName()} did not accept the local rewind list request`);
        const data = await this.req("fork_points", {}, cx, { timeout: 90_000 });
        if (this.rewindPending !== pending) return;
        const rows = rewindPointRows(data?.points, provider);
        if (!rows.length) throw new Error(`There are no user turns in this ${this.providerName()} session yet`);
        const snapshotTurnIds = rows.map((row) => codexRewindTurnId(row.value));
        if (snapshotTurnIds.some((id) => !id)) throw new Error(`${this.providerName()} returned a rewind choice without a stable turn ID`);
        pending.rows = rows;
        pending.snapshotTurnIds = snapshotTurnIds;
        pending.status = "selecting";
        picker.title = sourceItem ? "Choose the matching turn" : "Choose a turn to return to";
        picker.hint = sourceItem ? this.rewindSourceHint(sourceItem) : null;
        picker.setItems(rows, {}, cx);
        picker.onChoose = (row, cx) => {
          const contextMode = pending.provider === "myflicker"
            || (pending.provider === "agy" && row.exact !== true);
          const contextPrefix = contextMode
            ? rows.filter((candidate) => candidate.turn < row.turn)
              .sort((a, b) => a.turn - b.turn)
              .map((candidate) => {
                const timestampMs = rewindPointTimestampMs(candidate.value);
                return {
                  id: codexRewindTurnId(candidate.value),
                  text: candidate.text,
                  reply: candidate.reply,
                  requiresAttachments: candidate.requiresAttachments,
                  ...(timestampMs === null ? {} : { timestampMs }),
                };
              })
            : null;
          if (contextMode && contextPrefix.some((turn) => !turn.id)) {
            return this.flash(`That ${this.providerName()} context has no stable turn IDs. Load the list again.`, cx, { level: "warning" });
          }
          let preview = rewindPreview(row, pending.provider, contextPrefix);
          if (!preview) return this.flash("That rewind choice is invalid. Load the list again.", cx, { level: "warning" });
          const visibleText = stripClientEnvelopes(preview.text);
          const parsed = visibleText.includes(QUOTE_HEADER) ? parseQuotedMessage(visibleText) : null;
          preview = {
            ...preview,
            text: parsed?.quotes.length ? parsed.instruction : visibleText,
            quotes: parsed?.quotes ?? [],
          };
          const selectedIndex = rows.findIndex((candidate) => candidate.value === row.value);
          const beforeTurnId = codexRewindTurnId(row.value);
          const expectedTurnIds = rows.slice(selectedIndex + 1).map((candidate) => codexRewindTurnId(candidate.value));
          if (selectedIndex < 0 || !beforeTurnId || expectedTurnIds.length !== preview.keep || expectedTurnIds.some((id) => !id)) {
            return this.flash(`That rewind choice no longer has a stable ${this.providerName()} turn ID. Load the list again.`, cx, { level: "warning" });
          }
          pending.row = row;
          pending.preview = preview;
          pending.rewindMode = contextMode ? "context" : (pending.provider === "agy" ? "exact" : null);
          pending.contextPrefix = contextPrefix;
          pending.beforeTurnId = beforeTurnId;
          pending.expectedTurnIds = expectedTurnIds;
          pending.status = "confirming";
          const target = preview.text ? `Draft: ${preview.text}` : "This turn has no text to restore";
          const attachments = preview.requiresAttachments ? " · selected attachment files are checked after confirmation" : "";
          const contextRangeLabel = (range) => {
            if (!range) return null;
            const from = contextPrefix.findIndex((turn) => turn.id === range.fromId);
            const to = contextPrefix.findIndex((turn) => turn.id === range.toId);
            return from >= 0 && to >= 0
              ? (from === to ? `round ${from + 1}` : `rounds ${from + 1}–${to + 1}`)
              : `${range.count} earlier rounds`;
          };
          const context = preview.context;
          const contextSummary = contextMode
            ? [
              context.included
                ? `Included ${contextRangeLabel(context.included)}`
                : contextPrefix.length
                  ? "No earlier rounds fit the 24,000-character limit"
                  : "No earlier rounds before this turn",
              context.omitted ? `Omitted ${contextRangeLabel(context.omitted)}` : null,
            ].filter(Boolean).join(" · ")
            : null;
          const contextText = contextMode
            ? [
              `Correction draft (editable before sending):\n${preview.text || "(empty)"}`,
              context.reference || "No earlier conversation text will be carried into this message.",
            ].join("\n\n")
            : null;
          const contextSendNotice = contextMode
            ? (context.reference
              ? "Prior text is appended once after your correction on your next manual send."
              : "No prior text will be appended. Your correction stays a draft until you send it.")
            : "The selected message returns as an editable draft. It is not sent automatically.";
          const contextWarnings = contextMode
            ? `${contextSendNotice} ${context.reference ? "Only earlier user text and final replies are carried." : "No earlier user text or final replies are carried."} Tools and approvals are not restored. Earlier attachments are not included. Selected message attachments are restored when available. Files remain unchanged.`
            : contextSendNotice;
          const contextNotice = contextMode
            ? `${contextSummary} · ${contextSendNotice} Tools and approvals are not restored. Earlier attachments are not included.`
            : contextSendNotice;
          const openContextPreview = (cx) => {
            const previewPicker = new Picker(
              "rewind-preview",
              "Context preview",
              [{ value: "back", label: "Back to confirmation" }],
              (_choice, cx) => this.openPicker(confirm, cx),
              {
                twoLevel: true,
                getSubPane: () => ({
                  title: "Text carried with your correction",
                  subtitle: `${contextSummary}. ${contextWarnings}${attachments}.`,
                  canGoBack: true,
                  body: () => div().id("rewind-context-preview-body").max_h(340).overflow_y_scroll()
                    .whitespace_normal().text_size(12).child(contextText),
                }),
                onBack: (cx) => { this.openPicker(confirm, cx); return true; },
              },
            );
            this.openPicker(previewPicker, cx);
          };
          const options = contextMode
            ? [
              {
                value: "confirm",
                label: "Start new chat",
                meta: `Keep ${preview.keep} · remove ${preview.remove}`,
                detail: `${target}${attachments} · tools and approvals won't be restored. Selected attachments are checked after confirmation.`,
              },
              {
                value: "preview",
                label: "Review carried text",
                meta: context.included ? `${context.included.count} rounds included` : "No earlier text",
                detail: `${contextSummary} · user text and final replies only`,
              },
              {
                value: "cancel",
                label: "Cancel",
                meta: "Files unchanged",
                detail: "Leave this conversation and its queued messages unchanged",
              },
            ]
            : [
              {
                value: "confirm",
                label: "Confirm rewind",
                meta: `${preview.keep} kept · ${preview.remove} removed`,
                detail: `${target}${attachments} · workspace files stay unchanged`,
              },
              {
                value: "cancel",
                label: "Cancel",
                detail: "Leave this conversation and its queued messages unchanged",
              },
            ];
          const confirm = new Picker(
            "rewind-confirm",
            contextMode
              ? `Start new chat ${context.reference ? "with" : "without"} prior text?`
              : `Rewind before Turn ${preview.turn} of ${preview.total}?`,
            options,
            (choice, cx) => {
              if (choice.value === "confirm") return this.confirmRewind(pending, cx);
              if (choice.value === "preview") return openContextPreview(cx);
              this.closePicker(cx);
            },
            {
              empty: "Choose confirm or cancel",
              hint: contextMode ? "Next send only · files unchanged" : "Files unchanged",
              notice: contextMode ? contextNotice : "The selected message returns as an editable draft. It is not sent automatically.",
            },
          );
          this.openPicker(confirm, cx);
        };
        const sourceMatch = sourceItem ? this.rewindSourceMatch(rows, sourceItem, pending) : null;
        if (sourceMatch) {
          pending.sourceItem = sourceItem;
          return picker.onChoose(sourceMatch, cx);
        }
        this.debug.mark();
        cx.notify();
      } catch (error) {
        if (this.rewindPending === pending) {
          this.cancelRewindPending(pending);
          this.picker = null;
          this.flash(`rewind: ${message(error)}`, cx, { level: "error" });
          this.debug.mark();
          cx.notify();
        }
      }
    });
    return true;
  }

  async loadRewindAnchorIds(pending, cx) {
    const { row } = pending;
    if (!row) return [];
    const runAnchorIds = new Set((this.delegation?.runs ?? [])
      .map((run) => run.anchorItemId)
      .filter((id) => typeof id === "string" && id));
    let kept = rewindKeptAnchorIds(this.store.items, row);
    const unresolvedRunAnchors = () => [...runAnchorIds].filter((id) => !this.store.items.some((item) => !item.parent && item.id === id));
    if (kept === null && runAnchorIds.size === 0) return [];
    while ((kept === null || unresolvedRunAnchors().length) && this.store.hasOlder) {
      const before = this.store.items[0]?.id;
      if (!before) break;
      const data = await this.req("history", { before, limit: 100 }, cx, { timeout: 90_000 });
      const older = Array.isArray(data?.items) ? data.items : [];
      if (!older.length) {
        this.store.hasOlder = Boolean(data?.hasOlder);
        break;
      }
      const oldFirst = this.store.items[0]?.id;
      this.timeline.prepended();
      this.store.prepend(older, data?.hasOlder);
      kept = rewindKeptAnchorIds(this.store.items, row);
      if (this.store.items[0]?.id === oldFirst) break;
    }
    if (kept === null) throw new Error(`Could not load the selected ${this.providerName()} turn into Chat history`);
    return kept;
  }

  async loadRewindTurnIds(cx, provider = this.rewindProviderId()) {
    const listed = await this.req("send", { text: this.rewindControlText("list", null, provider), mode: "auto" }, cx, { timeout: 90_000 });
    if (listed?.disposition !== "handled") throw new Error(`${this.providerName()} did not reload the local rewind list`);
    const data = await this.req("fork_points", {}, cx, { timeout: 90_000 });
    return rewindPointRows(data?.points, provider).map((row) => codexRewindTurnId(row.value));
  }

  sameRewindTurnIds(actual, expected) {
    return Array.isArray(actual) && Array.isArray(expected) && actual.length === expected.length
      && actual.every((id, index) => id === expected[index]);
  }

  async restoreRewindAttachments(pending, cx) {
    if (pending.attachmentRestore) return pending.attachmentRestore;
    const images = [];
    for (const file of pending.selectedImageFiles ?? []) {
      try {
        const attached = await this.req("attach_image", { path: file.path }, cx);
        if (typeof attached?.path !== "string" || !attached.path.trim()) continue;
        images.push({
          path: attached.path,
          size: attached.size ?? file.size ?? null,
        });
      } catch {}
    }
    const expected = Number.isSafeInteger(pending.expectedAttachmentCount) ? pending.expectedAttachmentCount : 0;
    return (pending.attachmentRestore = { images, missing: Math.max(0, expected - images.length) });
  }

  async finishRewind(pending, newSessionFile, cx) {
    const hostManagedAlias = pending.provider === "agy" || pending.provider === "myflicker";
    if (hostManagedAlias) {
      if (!pending.oldSessionFile || !newSessionFile || pending.oldSessionFile === newSessionFile) {
        throw new Error(`${this.providerName()} did not switch to a verified replacement session`);
      }
      await this.rewindAliases.load();
      const committed = this.rewindAliases.resolvedHistory(pending.provider, newSessionFile);
      if (!committed || committed.sourcePath !== pending.oldSessionFile || committed.mode !== pending.rewindMode) {
        throw new Error(`${this.providerName()} did not commit the selected rewind mode`);
      }
      if (committed.beforeTurnId !== pending.beforeTurnId) {
        throw new Error(`${this.providerName()} did not commit the selected rewind cutpoint`);
      }
      if (pending.rewindMode === "context") {
        const expectedPrefix = pending.preview?.context?.prefix ?? [];
        const actualPrefix = committed.prefix;
        const prefixMatches = Array.isArray(actualPrefix) && actualPrefix.length === expectedPrefix.length
          && expectedPrefix.every((turn, index) => {
            const actual = actualPrefix[index];
            return actual?.id === turn.id && actual?.text === turn.text
              && (actual?.reply ?? null) === (turn.reply ?? null)
              && (actual?.requiresAttachments === true) === (turn.requiresAttachments === true)
              && (actual?.timestampMs ?? null) === (turn.timestampMs ?? null);
          });
        if (!prefixMatches) throw new Error(`${this.providerName()} did not commit the previewed context prefix`);
      }
    }
    if (pending.oldSessionFile && newSessionFile && pending.oldSessionFile !== newSessionFile) {
      if (!pending.beforeTurnId) throw new Error(`The selected ${this.providerName()} cutpoint could not be saved`);
      if (!hostManagedAlias) {
        if (pending.provider === "claude") {
          await this.rewindAliases.load();
          const committed = this.rewindAliases.resolvedHistory("claude", newSessionFile);
          if (!committed || committed.sourcePath !== pending.oldSessionFile
            || committed.beforeTurnId !== pending.beforeTurnId
            || (committed.replacementPath && committed.replacementPath !== newSessionFile)) {
            throw new Error("Claude did not commit the selected native rewind cutpoint");
          }
        } else {
          await this.rewindAliases.link(pending.provider, pending.oldSessionFile, newSessionFile, { beforeTurnId: pending.beforeTurnId });
        }
      }
      const nextRecipient = this.sendQueue.rebindPrimarySession(this.chat, pending.oldSessionFile, newSessionFile);
      if (!nextRecipient) throw new Error(`${this.providerName()} changed the session but its queued messages could not be rebound`);
      this.primaryQueueRecipientId = nextRecipient;
      this.primaryQueueSessionFile = newSessionFile;
      this.primaryQueueBindingInitialized = true;
    }
    const cutTimestamp = rewindPointTimestampMs(pending.row?.value);
    const delegationOptions = cutTimestamp === null ? undefined : { cutTimestamp };
    await this.delegation?.rewindPrimarySession?.(newSessionFile, new Set(pending.keptAnchorIds), delegationOptions);
    const attachments = await this.restoreRewindAttachments(pending, cx);
    this.primarySessionFile = newSessionFile;
    this.rewindDraftScopeToken += 1;
    this.rewindDraftRequestedSessionFile = newSessionFile;
    this.rewindDraftKey = rewindDraftScopeKey(pending.provider, this.rewindAliases.resolve(pending.provider, newSessionFile));
    this.rewindDraftSaveToken = (this.rewindDraftSaveToken ?? 0) + 1;
    this.rewindDraftActive = false;
    this.rewindRequiresAttachments = attachments.missing > 0;
    this.composer.restoreDraft({ text: pending.preview.text, images: attachments.images, quotes: pending.preview.quotes ?? [] });
    this.rewindDraftActive = true;
    this.rewindDraftLastSnapshot = this.rewindDraftSnapshot();
    await this.rewindAliases.saveDraft(this.rewindDraftKey, {
      text: pending.preview.text,
      requiresAttachments: attachments.missing > 0,
      images: attachments.images,
      quotes: pending.preview.quotes ?? [],
    });
    if (pending.blockedDraftScopeKey && pending.blockedDraftScopeKey !== this.rewindDraftKey) {
      const cleared = await this.rewindAliases.saveDraft(pending.blockedDraftScopeKey, { text: "", images: [], quotes: [] });
      if (cleared === false) throw new Error("the old blocked rewind checkpoint could not be cleared");
    }
    this.rewindBlocked = null;
    pending.status = "done";
    this.rewindPending = null;
    if (attachments.missing && attachments.images.length) {
      this.flash("Some original attachments are unavailable. The available files stay on the editable draft.", cx, { level: "warning", key: "rewind" });
    } else if (attachments.missing) {
      this.flash("The original attachments are unavailable. The text draft stays editable.", cx, { level: "warning", key: "rewind" });
    } else if (attachments.images.length) {
      this.flash("Rewind complete. The selected attachments are ready in the editable draft.", cx, { level: "success", key: "rewind" });
    } else {
      this.flash("Rewind complete. Edit the restored message and send it when ready.", cx, { level: "success", key: "rewind" });
    }
    this.debug.mark();
    cx.notify();
  }

  confirmRewind(pending, cx) {
    if (this.rewindPending !== pending || pending.status !== "confirming") return;
    const reason = this.rewindUnavailableReason();
    if (reason || (this.store.state.sessionFile ?? null) !== pending.oldSessionFile) {
      this.cancelRewindPending(pending);
      this.picker = null;
      this.flash(reason ?? `The ${this.providerName()} session changed. Load the rewind list again.`, cx, { level: "warning" });
      cx.notify();
      return;
    }
    pending.status = "running";
    this.closePicker(cx, { keepRewindPending: true });
    cx.spawn(async (cx) => {
      try {
        pending.keptAnchorIds = await this.loadRewindAnchorIds(pending, cx);
        const sourceMatch = this.rewindSourceMatch(pending.rows, pending.sourceItem, pending);
        if (!sourceMatch || sourceMatch.value !== pending.row?.value) {
          pending.sourceItem = this.rewindTimelineItemForRow(pending.row, pending);
        }
        const nativeImageDetails = ["codex", "pi", "claude", "agy", "myflicker"].includes(pending.provider) ? rewindImageDetails(pending.row?.value) : null;
        pending.selectedImageFiles = nativeImageDetails
          ? nativeImageDetails.imageFiles
          : this.rewindItemAttachmentFiles(pending.sourceItem);
        pending.expectedAttachmentCount = nativeImageDetails
          ? nativeImageDetails.imageCount
          : Math.max(this.rewindItemAttachmentCount(pending.sourceItem), pending.preview.requiresAttachments ? 1 : 0);
        await this.savePreviousRewindDraft(pending);
      } catch (error) {
        if (this.rewindPending === pending) {
          pending.status = "confirming";
          this.cancelRewindPending(pending);
          this.picker = null;
          this.flash(`rewind: ${message(error)}`, cx, { level: "error" });
          this.debug.mark();
          cx.notify();
        }
        return;
      }
      try {
        const result = await this.req("send", {
          text: this.rewindControlText("apply", pending.row.value, pending.provider),
          mode: "auto",
        }, cx, { timeout: 90_000 });
        if (result?.disposition !== "handled") throw new Error(`${this.providerName()} did not confirm the rewind control request`);
        await this.req("switch_session", { path: pending.oldSessionFile }, cx, { timeout: 90_000 });
        const hostManagedAlias = pending.provider === "agy" || pending.provider === "myflicker";
        if (!hostManagedAlias) {
          const afterIds = await this.loadRewindTurnIds(cx, pending.provider);
          if (!this.sameRewindTurnIds(afterIds, pending.expectedTurnIds)) {
            throw new Error(`${this.providerName()} history did not match the selected cut. Sending is blocked until it is reloaded.`);
          }
        }
        await this.finishRewind(pending, this.store.state.sessionFile ?? pending.newSessionFile ?? pending.oldSessionFile, cx);
      } catch (error) {
        const detail = message(error);
        try {
          await this.req("switch_session", { path: pending.oldSessionFile }, cx, { timeout: 90_000 });
          const afterIds = await this.loadRewindTurnIds(cx, pending.provider);
          if (this.sameRewindTurnIds(afterIds, pending.expectedTurnIds)) {
            await this.finishRewind(pending, this.store.state.sessionFile ?? pending.newSessionFile ?? pending.oldSessionFile, cx);
            this.flash(`Rewind recovered after reload · ${detail}`, cx, { level: "success", key: "rewind" });
            return;
          }
          const stillOriginal = this.sameRewindTurnIds(afterIds, pending.snapshotTurnIds)
            || (pending.snapshotTurnIds.length > 0 && Array.isArray(afterIds)
              && afterIds.length > pending.snapshotTurnIds.length
              && this.sameRewindTurnIds(afterIds.slice(-pending.snapshotTurnIds.length), pending.snapshotTurnIds));
          if (stillOriginal) {
            await this.removePreviousRewindDraft(pending);
            pending.status = "confirming";
            this.cancelRewindPending(pending);
            this.picker = null;
            if (pending.provider === "agy" && pending.rewindMode === "exact"
              && (this.store.state.sessionFile ?? null) === pending.oldSessionFile) {
              this.flash("Agy exact rewind was not applied. Review a text-only rebuild.", cx, { level: "error" });
              this.openRewindPicker(cx, pending.draft, pending.sourceItem);
              return;
            }
            this.flash(`Rewind was not applied · ${detail}`, cx, { level: "error" });
            this.debug.mark();
            cx.notify();
            return;
          }
        } catch (reloadError) {
          this.log(`rewind verification failed: ${message(reloadError)}`);
        }
        const attachments = pending.attachmentRestore;
        this.rewindBlocked = { sessionFile: pending.oldSessionFile, pending, checking: false };
        this.rewindDraftActive = true;
        this.rewindRequiresAttachments = attachments?.missing > 0 || (!attachments && pending.preview.requiresAttachments);
        this.composer.restoreDraft({ text: pending.preview.text, images: attachments?.images ?? [], quotes: pending.preview.quotes ?? [] });
        let checkpointError = null;
        try {
          await this.saveBlockedRewindDraft(pending);
        } catch (saveError) {
          checkpointError = message(saveError);
        }
        pending.status = "blocked";
        this.flash(`${this.providerName()} rewind could not be verified. Sending is blocked; use /rewind to retry history verification. ${detail}${checkpointError ? ` The blocked draft checkpoint could not be saved: ${checkpointError}` : ""}`, cx, { level: "error" });
        this.debug.mark();
        cx.notify();
      }
    });
  }

  // ---- keys ---------------------------------------------------------------------

  action(a, cx) {
    this.log(`action ${a}`);
    const pk = this.picker;
    const m = this.composer.menu?.items?.length ? this.composer.menu : null;
    const dlg = this.store.state.dialog;
    // A permission or questions card, the composer empty: 1–9, ↑↓, Space, Enter, Esc answer it.
    if (!pk && !m && dlg && this.composer.askCard && !this.composer.value.trim() && this.askAction(a, dlg, cx)) {
      this.debug.mark();
      cx.notify();
      return;
    }
    if (!pk && !m && dlg && this.composer.dialogKeys && !this.composer.value.trim() && ["herdrchat_up", "herdrchat_down", "herdrchat_enter"].includes(a)) {
      const n = dlg.method === "select" ? (dlg.options ?? []).length : 2;
      if (a === "herdrchat_enter") {
        if (dlg.method === "select") this.answer("value", dlg.options[this.dialog.sel], cx);
        else this.answer("confirm", this.dialog.sel === 0, cx);
      } else if (n) this.dialog.sel = (this.dialog.sel + (a === "herdrchat_up" ? -1 : 1) + n) % n;
    } else if (pk) {
      if (a === "herdrchat_up") pk.move(-1);
      else if (a === "herdrchat_down") pk.move(1);
      else if (a === "herdrchat_enter") pk.choose(null, cx);
      else if (a === "herdrchat_tab") pk.tab(cx);
      else if (a === "herdrchat_escape") { if (!pk.back?.(cx)) this.closePicker(cx); }
    } else if (a === "herdrchat_up" && m) this.composer.moveSel(-1);
    else if (a === "herdrchat_down" && m) this.composer.moveSel(1);
    else if (a === "herdrchat_enter" && m) return this.pickMenu(null, cx);
    else if (a === "herdrchat_tab" && m) return this.pickMenu(null, cx, { complete: true });
    else if (a === "herdrchat_up") this.recallPrompt(-1, cx);
    else if (a === "herdrchat_down") this.recallPrompt(1, cx);
    else if (a === "herdrchat_enter") this.send(cx);
    else if (a === "herdrchat_stop") { if (!this.groupMode) this.abort(cx); }
    else if (a === "herdrchat_escape") {
      if (this.editingSendQueue) this.cancelSendQueueEdit(cx);
      // A Group Chat's Esc closes what is open (the menu, the Members popover,
      // Peek); it never bulk-stops the members working.
      else if (m) this.composer.menu = null;
      else if (this.groupMode) {
        if (this.membersOpen) this.membersOpen = false;
        else if (this.peekMode) return this.closePeek();
      }
      else if (this.store.state.dialog) this.answer("cancel", null, cx);
      else if (this.store.working()) this.abort(cx);
      else if (this.peekMode) return this.closePeek();
    }
    this.debug.mark();
    cx.notify();
  }

  askAction(a, d, cx) {
    const digit = /^herdrchat_digit_(\d)$/.exec(a);
    if (d.method === "permission") {
      const n = (d.choices ?? []).length;
      if (digit) return this.answer("choice", this.dialog.choiceFor(d, Number(digit[1])), cx), true;
      if (a === "herdrchat_enter") return this.answer("choice", this.dialog.choiceFor(d, "enter"), cx), true;
      if (a === "herdrchat_escape") {
        const deny = this.dialog.choiceFor(d, "escape");
        if (deny) this.answer("choice", deny, cx); else this.answer("cancel", null, cx);
        return true;
      }
      if ((a === "herdrchat_up" || a === "herdrchat_down") && n) { this.dialog.sel = (this.dialog.sel + (a === "herdrchat_up" ? -1 : 1) + n) % n; return true; }
      return false;
    }
    if (d.method === "questions") {
      const key = /^herdrchat_(up|down|space|enter)$/.exec(a)?.[1];
      if (a === "herdrchat_escape") this.answer("cancel", null, cx);
      else if (digit) this.dialog.form.digit(Number(digit[1]));
      else if (key) { const ans = this.dialog.form.key(key); if (ans) this.answer("answers", ans, cx); }
      else return false;
      return true;
    }
    return false;
  }

  answer(kind, value, cx) {
    const d = this.store.state.dialog;
    if (!d) return;
    let args;
    if (kind === "cancel") args = { dialog: d.id, cancelled: true };
    else if (kind === "confirm") args = { dialog: d.id, confirmed: Boolean(value) };
    else if (kind === "submit") args = { dialog: d.id, value: this.dialog.value() };
    else if (kind === "choice") { if (!value) return; args = { dialog: d.id, ...value }; }
    else if (kind === "answers") { if (!value) return; args = { dialog: d.id, answers: value }; }
    else args = { dialog: d.id, value };
    this.lastAnswer = { ...args, at: Date.now() };
    this.fire("dialog_answer", args, cx);
    this.composer.focus();
  }

  toggle(id, cx) {
    if (id.startsWith("g-")) {
      const rows = this.chatRows();
      const r = rows.find((x) => x.id === id) ?? rows.find((x) => x.processGroup?.id === id)?.processGroup;
      const now = this.groups.get(id) ?? (r ? defaultOpen(r) : false);
      this.groups.set(id, !now);
      this.animateGroup(id, now ? "close" : "open", cx);
    } else if (this.expanded.has(id)) this.expanded.delete(id);
    else this.expanded.add(id);
    if (id.startsWith("code:")) this.setCodeProps(id.slice(5), null, cx);
    else if (id.startsWith("src:")) this.setCodeProps(id.slice(4), null, cx);
    this.syncAgentScrolls();
    this.debug.mark();
    cx.notify();
  }

  // A group's cards slide open or shut: step 0 draws the start height, step
  // 1 the end one (the transition runs natively between them), then the
  // explicit height goes. `groupH` keeps each open group's natural height.
  animateGroup(id, target, cx) {
    const a = { target, step: 0, h: this.groupH.get(id) ?? null, at: Date.now() };
    this.groupAnims.set(id, a);
    cx.spawn(async (cx) => {
      if (target === "close" || a.h != null) {
        await cx.sleep(20);
        if (this.groupAnims.get(id) !== a) return;
        a.step = 1;
        cx.notify();
      }
      await cx.sleep(240);
      if (this.groupAnims.get(id) === a) { this.groupAnims.delete(id); cx.notify(); }
    });
  }

  // h: as on_size_change reports it (window pt); kept in layout px, the unit .h() takes.
  groupMeasured(id, pt, cx) {
    const h = pt / uiScale();
    if (Math.abs((this.groupH.get(id) ?? -1) - h) < 0.01) return;
    this.groupH.set(id, h);
    const a = this.groupAnims.get(id);
    if (a?.target === "open" && a.h == null) {
      a.h = h;
      a.step = 1;
      cx.notify();
    }
  }

  setGroupPage(id, page, pageCount, cx) {
    const next = Math.max(0, Math.min(pageCount - 1, page));
    if (next === pageCount - 1) this.groupPages.delete(id);
    else this.groupPages.set(id, next);
    const well = this.groupScrolls.get(id);
    if (well) {
      well.top = 0;
      well.contentH = null;
      well.follow = false;
    }
    cx?.notify?.();
  }

  revealGroupItem(group, itemId, children) {
    const page = groupPageForItem(group, itemId, children);
    if (page == null) return;
    const pageCount = Math.ceil(group.items.length / GROUP_PAGE_SIZE);
    this.setGroupPage(group.id, page, pageCount, null);
  }

  setHover(id, on, cx) {
    const next = on ? id : this.hover === id ? null : this.hover;
    if (next === this.hover) return;
    this.hover = next;
    this.debug.mark();
    cx.notify();
  }

  // The phase head under the pointer: its PhaseTile lends the fold chevron.
  setGroupHover(id, on, cx) {
    const next = on ? id : this.hoveredGroup === id ? null : this.hoveredGroup;
    if (next === this.hoveredGroup) return;
    this.hoveredGroup = next;
    this.debug.mark();
    cx.notify();
  }

  // The diagram under the pointer (rich.js shows its ⤢ enlarge hint).
  setSvgHover(key, on, cx) {
    const next = on ? key : this.svgHover === key ? null : this.svgHover ?? null;
    if (next === (this.svgHover ?? null)) return;
    this.svgHover = next;
    this.debug.mark();
    cx.notify();
  }

  // The status chips' popover (chrome.js), opened and closed by its trigger.
  setStatusesOpen(open, cx) {
    this.statusesOpen = open;
    this.debug.mark();
    cx.notify();
  }

  setContextDetailsOpen(open, cx) {
    this.contextDetailsOpen = Boolean(open);
    this.debug.mark();
    cx?.notify();
  }

  setChatActionsOpen(open, cx) {
    this.chatActionsOpen = Boolean(open);
    this.debug.mark();
    cx?.notify();
  }

  // Text selected in a code block (codeview.js), on ⌘C.
  copySelection(text, cx) {
    cx.write_to_clipboard(text);
    this.lastCopy = { id: "code-selection", len: text.length, text: text.slice(0, 500) };
    this.flash(`Copied ${text.length} character${text.length === 1 ? "" : "s"}`, cx, { level: "success", key: "copy" });
  }

  copy(id, text, cx) {
    cx.write_to_clipboard(text ?? "");
    this.copied = (text ?? "").length;
    this.copiedAt.set(id, Date.now());
    this.lastCopy = { id, len: (text ?? "").length };
    if (id.startsWith("code:")) this.setCodeProps(id.slice(5), null, cx);
    this.debug.mark();
    cx.notify();
  }

  stopDelegation(id, cx) {
    if (!this.guardRewindPending("stop a Delegation Run", cx)) return;
    cx.spawn(async (cx) => {
      try {
        await this.delegation.stop(id);
      } catch (e) {
        this.flash(`Stop new task: ${message(e)}`, cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // The card's Close: gracefully end this Delegated Session's warm host, drop
  // it from the `@` list, and keep its completed Delegation Run snapshots.
  closeDelegation(sessionId, cx) {
    if (!sessionId || !this.guardRewindPending("close a Delegated Session", cx)) return;
    cx.spawn(async (cx) => {
      try {
        await this.delegation.closeSession(sessionId);
      } catch (e) {
        this.flash(`Close session: ${message(e)}`, cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // The newest turn's Reopen on a Closed Delegated Session: cold open again, back
  // in `@`, on its saved conversation. Nothing is launched and Peek does not
  // open — the next Delegation Run wakes the host.
  reopenDelegation(sessionId, cx) {
    if (!sessionId || !this.guardRewindPending("reopen a Delegated Session", cx)) return;
    try {
      if (!this.delegation?.reopenSession(sessionId)) {
        this.flash("That Delegated Session has no saved conversation to reopen", cx, { level: "warning" });
      }
    } catch (e) {
      this.flash(`Reopen Delegated Session: ${message(e)}`, cx, { level: "error" });
    }
    this.debug.mark();
    cx.notify();
  }

  // Inline Allow / Deny on a blocked Delegation Run card: the choice travels
  // over the delegated host's own dialog-answer protocol.
  answerDelegation(sessionId, choice, cx) {
    if (!sessionId || !choice || !this.guardRewindPending("answer an approval", cx)) return;
    cx.spawn(async (cx) => {
      try {
        await this.delegation.answer(sessionId, { choice });
      } catch (e) {
        this.flash(`Answer approval: ${message(e)}`, cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // What a card may know about one Delegated Session (its warm terminal, and
  // whether it was promoted into a tab of its own).
  delegationSession(sessionId) {
    return sessionId ? this.delegation?.sessionState(sessionId) ?? null : null;
  }

  // Peek: the Delegated Session in Herdr's dialog over this Chat, attached to
  // its warm host, so the full multi-run history, tool logs and diffs show and
  // its footer controls tune the same session the next Delegation Run uses.
  // A restored (cold) session is lazily relaunched on its saved session file:
  // opening Peek never starts anything until the person asks for it.
  peekDelegation(sessionId, cx) {
    if (!sessionId || !this.guardRewindPending("open Peek", cx)) return;
    cx.spawn(async (cx) => {
      try {
        // A card whose session already lives in its own tab focuses that tab
        // (reopening it on the same conversation when it was closed), instead
        // of attaching a second Peek view to the same host.
        const state = this.delegation?.sessionState(sessionId);
        if (state?.promoted) {
          // The tab that already shows this session wins: focusing it never
          // starts a second host for the same chat id.
          let open = null;
          try {
            open = modPanes(await readDoc(), MOD).find((x) => x.props?.chat === sessionId
              && x.props?.subagent && panes().some((p) => p.pane === x.pane));
          } catch {}
          if (open) {
            run("tab.select", { id: open.tab });
            run("pane.focus", { pane: open.pane });
            this.lastPeek = { chat: sessionId, terminal: open.props.subagent };
            return;
          }
          // Its tab was closed, but the paneless host may still run: attach a
          // new tab to it instead of launching another one.
          const entry = await readRegistry(sessionId);
          const host = registeredHost(entry);
          if (host) {
            await this.openDelegationTab({
              chat: sessionId,
              terminal: host.address,
              provider: state.provider ?? entry?.provider ?? null,
              label: state.label,
            });
            this.lastPeek = { chat: sessionId, terminal: host.address };
            return;
          }
          // Both the tab and its host are gone: relaunch the saved conversation.
          this.flash("Reopening Delegated Session…", cx, { level: "info", key: "delegation-reopen", loading: true });
          const opened = await this.delegation.reopenPromoted(sessionId);
          if (!opened.ok) {
            this.flash(this.delegationOpenError(opened.reason), cx, { level: this.delegationOpenLevel(opened.reason), key: "delegation-reopen" });
            return;
          }
          await this.openDelegationTab(opened);
          this.lastPeek = opened;
          this.dismissToast("delegation-reopen", cx);
          return;
        }
        // A closed card is a snapshot, not a door: the person's Close stays
        // closed until they press Reopen (spec #34 story 17). A click on the
        // speaker header must never bring a session back by itself.
        if (state?.reopenable) {
          this.flash("This Delegated Session is closed · use Reopen to bring it back", cx, { level: "warning" });
          return;
        }
        // Relaunching a cold session takes a moment: say so before the wait.
        if (state && !state.terminal && state.resumable) this.flash("Reopening Delegated Session…", cx, { level: "info", key: "delegation-reopen", loading: true });
        const target = await this.delegation?.peek(sessionId);
        if (!target?.terminal) {
          const reason = target?.reason;
          this.flash(reason === "failed" ? this.delegationOpenError(reason)
            : reason === "unresumable" ? "That Delegated Session has no saved conversation to resume yet"
              : "That Delegated Session isn't running yet",
            cx, { level: this.delegationOpenLevel(reason), key: "delegation-reopen" });
          return;
        }
        const cwd = this.cwd ?? this.store.state.cwd;
        openOverlay({ mod: MOD, kind: "dialog", width: 0.8, height: 0.8, props: {
          chat: target.chat,
          peek: target.terminal,
          queueRecipientId: delegatedRecipientId(sessionId),
          queueRecipientTarget: { kind: "session", sessionId, provider: target.provider, label: target.label ?? state?.label ?? target.provider },
          queueOwnerChatId: this.chat,
          ...(target.provider ? { provider: target.provider } : {}),
          ...(cwd ? { cwd } : {}),
        } });
        this.lastPeek = target;
        this.dismissToast("delegation-reopen", cx);
      } catch (e) {
        this.flash(`Peek: ${message(e)}`, cx, { level: "error", key: "delegation-reopen" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  delegationOpenError(reason) {
    return reason === "unresumable" ? "That Delegated Session has no saved conversation to resume yet"
      : reason === "starting" ? "That Delegated Session is still starting"
        : reason === "failed" ? "That Delegated Session's host didn't start"
          : "That Delegated Session can't open as a tab";
  }

  delegationOpenLevel(reason) {
    return reason === "starting" || reason === "unresumable" || reason === "promoted" ? "warning" : "error";
  }

  // Open as Tab from a Delegation Run card. DelegationController.promote marks
  // the session promoted first, so the parent Chat's close never ends it. A
  // restored cold session is relaunched on its saved session file first.
  promoteDelegation(sessionId, cx) {
    if (!sessionId || !this.guardRewindPending("promote a Delegated Session", cx)) return;
    cx.spawn(async (cx) => {
      try {
        const state = this.delegation?.sessionState(sessionId);
        if (state && !state.terminal && state.resumable) this.flash("Reopening Delegated Session…", cx, { level: "info", key: "delegation-reopen", loading: true });
        const opened = await this.delegation.promote(sessionId);
        if (!opened.ok) {
          this.flash(opened.reason === "starting" ? "That Delegated Session is still starting"
            : opened.reason === "unresumable" ? "That Delegated Session has no saved conversation to resume yet"
              : opened.reason === "promoted" ? "That Delegated Session already lives in its own tab"
                : "That Delegated Session can't open as a tab", cx, { level: this.delegationOpenLevel(opened.reason), key: "delegation-reopen" });
          return;
        }
        this.dismissToast("delegation-reopen", cx);
      } catch (e) {
        this.flash(`Open as tab: ${message(e)}`, cx, { level: "error", key: "delegation-reopen" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // The tab a promoted Delegated Session lives in, next to this Chat: the tab
  // opens in the space that shows it, not in whatever happens to be focused.
  openDelegationTab({ chat, terminal, provider, label }) {
    const me = this.myPane();
    const space = spaces().find((sp) => sp.tabs.some((x) => x.id === me?.tab))?.id ?? null;
    return openChatTab({ chat, subagent: terminal, provider, cwd: this.cwd ?? this.store.state.cwd, name: label, space });
  }

  // Quote on a Primary Agent reply: a Quote Chip in the composer, never the
  // reply's full text pasted into the input.
  quoteReply(it, cx) {
    this.attachQuote(quoteChipFromReply(it), cx);
  }

  // Quote back on a Delegation Run: the run's result (or error) becomes a Quote
  // Chip the person sends to the Primary Agent or forwards into another
  // Delegation Run. Nothing is injected or dispatched here (ADR-0002).
  quoteDelegation(run, cx) {
    if (run?.result == null && run?.error == null) return;
    this.attachQuote(quoteChipFromDelegationRun(run), cx);
  }

  attachQuote(quote, cx) {
    if (!quote?.text) return false;
    this.composer.addQuote(quote);
    this.composer.focus();
    this.flash(`Quote attached · ${quote.source} ${quote.label}`, cx, { level: "success", key: "quote" });
    this.debug.mark();
    cx.notify();
    return true;
  }

  // The prompts ↑/↓ recall: the Group Chat's own, or this Chat's native history
  // with the context envelopes a member was sent stripped back to the person's
  // words (a member's Peek shows prompts the Group Chat dispatched).
  promptHistory() {
    if (this.groupMode) {
      return (this.group?.sentPrompts() ?? []).map((entry) => ({
        text: entry.text,
        memberId: entry.memberId,
        label: entry.label,
        // The member's pill comes back only while it can still take a prompt
        // (open and not promoted); a closed or promoted one gets the @ menu.
        target: this.group?.pill(entry.memberId) ?? null,
      }));
    }
    return this.store.sentPrompts().map(readableRunText);
  }

  // ↑/↓ in the Composer. A recalled Group Chat prompt keeps its member's pill
  // when that member is still active; otherwise the words come back alone and
  // the @ menu opens, so the prompt never falls through to nobody.
  recallPrompt(dir, cx) {
    if (!this.composer.recall(this.promptHistory(), dir)) return;
    if (!this.groupMode) return;
    const entry = this.composer.history?.entry ?? null;
    if (!entry || entry.target) return;
    // The `@` the person would type, caret right after it (editResendRun does
    // the same): picking a member replaces it with that member's pill.
    this.composer.set(`@${entry.text}`);
    this.composer.cursor = 1;
    this.composer.ta?.set_selected_range?.({ start: 1, end: 1 });
    this.composer.history.text = this.composer.value;
    this.updateMenu(cx);
    this.flash(`@${entry.label ?? entry.memberId} can't take this prompt · @ a member to resend`, cx, { level: "warning" });
  }

  // Edit and resend: the message's instruction back in the composer, with its
  // Quote Chips returned to the tray instead of their raw blocks.
  editResend(it, cx) {
    const env = /^\s*<hc from="[^"]*"[^>]*>([\s\S]*?)<\/hc>\s*$/.exec(it.text ?? "");
    const typed = readableRunText(env ? env[1] : typedText(it));
    const parsed = typed.includes(QUOTE_HEADER) ? parseQuotedMessage(typed) : null;
    this.composer.set(parsed?.quotes.length ? parsed.instruction : typed);
    for (const quote of parsed?.quotes ?? []) this.composer.addQuote(quote);
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // Edit and resend a past @member bubble: the pure instruction and its Quote
  // Chips go back to the Composer. The `@` target pill is restored only while
  // the Delegated Session can still take it; otherwise the `@` the person would
  // type opens the member menu, so this prompt never falls through to the
  // Primary Agent and never wakes a session they closed.
  editResendRun(run, cx) {
    if (!run) return;
    const prompt = envelopeText(run.text);
    const parsed = prompt.includes(QUOTE_HEADER) ? parseQuotedMessage(prompt) : null;
    const instruction = parsed?.quotes.length ? parsed.instruction : prompt;
    const session = run.sessionId
      ? (this.groupMode ? this.group?.sessionState(run.sessionId) ?? null : this.delegation?.sessionState(run.sessionId) ?? null)
      : null;
    // A warm host (its own address) or a saved conversation can take the prompt
    // again. A closed or promoted session gets pure text and the @ menu instead.
    const target = session && session.status === "open" && !session.promoted && (session.terminal || session.resumable)
      ? { kind: "session", sessionId: run.sessionId, provider: run.provider, label: run.label }
      : null;
    for (const quote of parsed?.quotes ?? []) this.composer.addQuote(quote);
    if (target) {
      // The pill leads the draft again: the same prompt, the same recipient as the
      // turn it is resending. Quote Chips stay attached.
      this.composer.set(`@${target.label}${instruction ? ` ${instruction}` : ""}`, target);
    } else {
      // The `@` the person would type, caret right after it: the Composer's own
      // member menu opens, and picking one replaces that `@` with the pill. The
      // prompt therefore has no route to the Primary Agent by accident.
      this.composer.set(`@${instruction}`);
      this.composer.cursor = 1;
      this.composer.ta?.set_selected_range?.({ start: 1, end: 1 });
      this.updateMenu(cx);
      const what = run.label ?? run.provider ?? (this.groupMode ? "That Group Member" : "That Delegated Session");
      this.flash(`${what} can't take this prompt · @ the member to resend`, cx, { level: "warning" });
    }
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  // An image or diagram, big, in a dialog over the window.
  enlarge(path, size, cx) {
    const rel = homeRel(path, appHome());
    if (!rel) return this.flash("Can't show a file outside the app's folder", cx, { level: "warning" });
    const w = Math.min(1400, Math.max(320, (size?.w ?? 900) + 48));
    const h = Math.min(1000, Math.max(240, (size?.h ?? 600) + 80));
    this.enlarged = path;
    openOverlay({ mod: MOD, kind: "dialog", width: 0.85, height: 0.85, props: { viewer: { path: rel, w: size?.w ?? null, h: size?.h ?? null, want: [w, h] } } });
    this.debug.mark();
  }

  // An SVG's natural size, from its viewBox / width / height (read once, off
  // render). Raster images come with theirs (items' `imageSizes`): the mod
  // can't read them (no fs.read grant), and a size read late would resize a drawn row.
  svgSize(path) {
    if (!path) return null;
    if (this.svgSizes.has(path)) return this.svgSizes.get(path);
    if (/\.svg$/i.test(path)) (this.svgWanted ??= new Set()).add(path);
    return null;
  }

  loadSizes(cx) {
    const want = [...this.svgWanted];
    this.svgWanted.clear();
    for (const p of want) this.svgSizes.set(p, null);
    cx.spawn(async (cx) => {
      for (const p of want) {
        try {
          const sz = await readSvgSize(p);
          if (sz) this.svgSizes.set(p, sz);
        } catch {}
      }
      cx.notify();
    });
  }

  // File links in Herdr Loom use the existing editor tabs.
  // quartz-chat-file-links
  followMarkdownLink(url, cx) {
    if (!isLoomLayout(shared("layout"))) return cx.open_url(url);
    return openChatMarkdownLink(url, { cwd: this.cwd ?? this.store.state.cwd, home: this.homeDir }, {
      openFile: (path, line, column) => this.openFile(path, line, cx, column),
      openUrl: (href) => cx.open_url(href),
    });
  }

  // A file a tool touched, in the Herdr Loom editor.
  openFile(path, line, cx, column = null) {
    if (isLoomLayout(shared("layout"))) {
      const spacesNow = spaces();
      const space = this.place?.space
        ? spacesNow.find((entry) => entry.id === this.place.space)
        : spacesNow.find((entry) => entry.active);
      if (!space) return;
      const cwd = this.cwd ?? this.store.state.cwd;
      const at = `${Date.now()}-${Math.random()}`;
      const request = quartzOpenRequest(path, line, column, { space, cwd, home: this.homeDir, at });
      if (!request) return;
      this.lastOpen = { path: request.path, line, at, how: "ide-editor" };
      setShared("ide.open", request);
      return;
    }
    const me = this.myPane();
    // Absolute: /…, or C:\… on Windows. A network path (\\server\…) is refused in openFile.
    const abs = /^(\/|[A-Za-z]:[\\/])/.test(path) ? path : `${this.cwd ?? this.store.state.cwd}/${path}`;
    this.lastOpen = { path: abs, line, at: Date.now(), how: null };
    cx.spawn(async (cx) => {
      try {
        const r = await openInExternalEditor({ path: abs, line, cwd: this.cwd ?? this.store.state.cwd, pane: me?.pane, tab: me?.tab, space: this.place?.space });
        this.lastOpen.how = r.how;
        if (r.terminal) {
          this.editorTerm = { address: r.terminal, at: Date.now(), seen: false };
        }
      } catch (e) {
        this.lastOpen.how = "failed";
        this.flash(`open ${path}: ${message(e)}`, cx, { level: "error" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // Extension statuses: the non-empty ones, minus those hidden from the footer.
  visibleStatuses() {
    if (this.caps()?.extensionUi === false) return []; // this agent has no extension UI
    const hidden = new Set(this.prefs.hiddenStatuses);
    return this.store.state.statuses.map((x) => ({ key: x.key, spans: x.spans, text: spansText(x.spans).trim() }))
      .filter((x) => x.text && !hidden.has(x.key));
  }

  hiddenStatuses() {
    const hidden = new Set(this.prefs.hiddenStatuses);
    return this.store.state.statuses.filter((x) => hidden.has(x.key) && spansText(x.spans).trim());
  }

  widgetOpen(key) {
    return Boolean(this.prefs.widgetsOpen[key]);
  }

  more(id, cx) {
    this.fire("tool_output", { item: id }, cx, (d) => {
      this.full.set(id, d?.text ?? "");
      this.debug.mark();
    });
  }

  // The click handlers' code, by name (also `chat.click:<name>`).
  control(name, cx) {
    if (this.groupMode) return this.groupControl(name, cx);
    const what = name;
    const d = this.store.state.dialog;
    switch (what) {
      case "chip:model": return this.openModelPicker(cx);
      case "chip:thinking": return this.openThinkingPicker(cx);
      case "chip:serviceTier": return this.activateServiceTier(cx);
      case "chip:permission": return this.openModePicker(cx);
      case "chip:context": return this.openModelPicker(cx);
      case "chip:runtime": return this.openProviderRuntimePicker(cx);
      case "chip:orchestrator": return this.openOrchestratorPicker(cx);
      case "chip:autoDelegate": return this.toggleAutoDelegation(!this.autonomous?.isEnabled(), cx);
      case "handoff:return": return this.returnToChat(cx);
      case "handoff:show": return this.showHandoff(cx);
      case "handoff:close": return this.closeTui(cx);
      case "handoff:cancel": this.confirmClose = null; break;
      case "conflict:go": return this.goToConflict(cx);
      case "conflict:take": return this.fire("take_over", {}, cx);
      case "rewind:retry": return this.retryBlockedRewind(cx);
      case "statuses": return this.setStatusesOpen(!this.statusesOpen, cx);
      case "chat-action:resume": this.setChatActionsOpen(false, cx); return this.openSessionsPicker(cx);
      case "chat-action:fork": this.setChatActionsOpen(false, cx); return this.openForkPicker(cx);
      case "chat-action:rewind": this.setChatActionsOpen(false, cx); return this.openRewindPicker(cx);
      case "update:restart": this.updater.want(); break;
      case "branch": {
        const what = this.store.state.git?.name;
        if (!what) return;
        cx.write_to_clipboard(what);
        this.copied = what.length;
        this.lastCopy = { id: "branch", len: what.length, text: what };
        return this.flash(`Copied ${what}`, cx, { level: "success", key: "copy" });
      }
      case "status:toggle-hidden": this.showHidden = !this.showHidden; break;
      case "plan": this.planOpen = !this.planOpen; break;
      case "latest": this.timeline.toBottom(); break;
      case "send": return this.send(cx);
      case "peek:tab": return this.openAsTab(cx);
      case "peek:close": return this.closePeek();
      case "stop": return this.abort(cx);
      case "restart":
        if (this.conn.status === "stopped" || this.conn.status === "failed") { this.byeAt = null; this.conn.restart(); }
        else this.fire("resume", {}, cx);
        break;
      case "dialog:submit": return this.answer("submit", null, cx);
      case "dialog:cancel": return this.answer("cancel", null, cx);
      default:
        if (what.startsWith("dialog:choice:")) {
          const ch = d?.choices?.find((x) => x.id === what.slice(14));
          if (ch) return this.answer("choice", this.dialog.choiceAnswer(ch), cx);
          break;
        }
        if (what.startsWith("dialog:reason:")) { this.dialog.field?.set_value?.(what.slice(14)); break; }
        if (what.startsWith("dialog:other:")) { // dialog:other:<question index>:<text>
          const [qi, ...rest] = what.slice(13).split(":");
          this.dialog.form?.setOther(Number(qi), rest.join(":"));
          break;
        }
        if (what.startsWith("picker:scope:")) return this.picker?.scope(Number(what.slice(13)), cx);
        if (what.startsWith("picker:")) return this.picker?.choose(Number(what.slice(7)), cx);
        if (what.startsWith("copy:")) {
          const it = this.store.get(what.slice(5));
          if (it) this.copy(`msg:${it.id}`, it.kind === "user" ? typedText(it) : it.text ?? "", cx);
          break;
        }
        if (what.startsWith("edit:")) {
          const it = this.store.get(what.slice(5));
          if (it) this.editResend(it, cx);
          break;
        }
        if (what.startsWith("enlarge:chip:")) {
          const ch = this.composer.chips[Number(what.slice(13))];
          if (ch) this.enlarge(ch.path, ch.size, cx);
          break;
        }
        if (what.startsWith("chip-x:")) {
          this.composer.removeChip(Number(what.slice(7)));
          break;
        }
        if (what.startsWith("enlarge:")) {
          const [, id, k] = what.split(":");
          const it = this.store.get(id);
          const svg = it?.blocks?.[Number(k)]?.svg;
          const img = svg ?? it?.images?.[Number(k)] ?? it?.imagePaths?.[Number(k)];
          if (img) this.enlarge(img, svg ? this.svgSize(svg) : it.imageSizes?.[Number(k)] ?? null, cx);
          break;
        }
        if (what.startsWith("open:")) {
          const it = this.store.get(what.slice(5));
          const d = it?.detail;
          if (d?.path) this.openFile(d.path, lineOf(d), cx);
          break;
        }
        if (what.startsWith("queue:")) {
          const [, op, id] = what.split(":");
          return this.queueRow(op, id, cx);
        }
        if (what.startsWith("pending:")) {
          const [, op, id, runId] = what.split(":");
          return this.pendingQueueControl(op, id, cx, runId ?? null);
        }
        if (what.startsWith("widget:")) {
          const k = what.slice(7);
          this.prefs.widgetsOpen[k] = !this.prefs.widgetsOpen[k];
          savePrefs(this.prefs);
          break;
        }
        if (what.startsWith("status:hide:") || what.startsWith("status:show:")) {
          const k = what.slice(12);
          const set = new Set(this.prefs.hiddenStatuses);
          if (what.startsWith("status:hide:")) set.add(k); else set.delete(k);
          this.prefs.hiddenStatuses = [...set];
          savePrefs(this.prefs);
          break;
        }
        this.log(`unknown control ${name}`);
    }
    this.debug.mark();
    cx.notify();
  }

  commands(cx) {
    const queue = [];
    let wake = null;
    cx.spawn(async () => {
      for (;;) {
        queue.push(await nextCommand());
        if (wake) wake();
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        if (!queue.length) await new Promise((r) => (wake = r));
        wake = null;
        const c = queue.shift();
        try {
          this.command(c, cx);
        } catch (e) {
          this.log(`command ${c}: ${message(e)}`);
        }
        this.debug.mark();
        cx.notify();
      }
    });
  }

  // The timeline as drawn: client directive envelopes are folded away before a
  // card sees the text, and in-memory notices (autonomous delegation warnings)
  // sit at the end. Neither is persisted to the sidecar nor injected into the
  // Primary Agent's history.
  timelineItems() {
    const items = this.store.items.map((item) => visibleItem(item));
    const notices = this.autonomous?.timelineNotices() ?? [];
    return notices.length ? [...items, ...notices] : items;
  }

  // The Primary Agent's newest top-level turn: what a Delegation Run dispatched
  // here is put behind, and where a turn continued in Peek lands.
  latestPrimaryItemId() {
    const items = this.store?.items ?? [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (!it.parent && it.kind !== "notice") return it.id;
    }
    return null;
  }

  // The Delegation Runs as the timeline, the find bar and Edit and resend read
  // them: their prompts with the Chat's own directive envelopes stripped.
  timelineRuns() {
    const runs = this.groupMode ? (this.group?.runs() ?? []) : (this.delegation?.runs ?? []);
    return runs.map((run) => {
      const text = readableRunText(run.text);
      return text === run.text ? run : { ...run, text };
    });
  }

  chatRows() {
    // The same runs the jump pill and Edit and resend read: one timeline for a
    // Chat, a Delegated Session or a Group Chat (spec #34 2A).
    return space(buildRows(this.groupMode ? [] : this.timelineItems(), this.store.state, this.timelineRuns()));
  }

  // The opt-in surface for this view: null on Peek overlays and promoted Chat
  // tabs (they carry `sub`), so structural depth stays 1.
  autoDelegateInfo() {
    return this.autonomous ? this.autonomous.snapshot() : null;
  }

  // Both entry points receive a synchronous GPUI Context. Cross every await
  // inside cx.spawn() so only its AsyncContext is used afterwards.
  runAutonomousWatch(cx) {
    if (!this.autonomous) return;
    cx.spawn(async (cx) => {
      await this.autonomous.run({ watchFolder: (dir) => watchFolder(dir), sleep: (ms) => cx.sleep(ms) });
    });
  }

  toggleAutoDelegation(on, cx) {
    if (!this.autonomous) return;
    cx.spawn(async (cx) => {
      if (on) {
        const result = await this.autonomous.enable();
        if (!result.ok) {
          this.flash(result.message || "Could not enable autonomous delegation", cx, { level: "error" });
          return;
        }
        this.runAutonomousWatch(cx);
        this.flash("Autonomous delegation on · active for later turns", cx, { level: "info", key: "auto-delegate" });
      } else {
        await this.autonomous.disable();
        this.flash("Autonomous delegation off", cx, { level: "info", key: "auto-delegate" });
      }
      this.debug.mark();
      cx.notify();
    });
  }

  openChatFind(cx) {
    const f = this.chatFind;
    if (!f.input) {
      f.input = InputState.new({ placeholder: "Find in chat" });
      f.input.on("change", (_e, cx) => {
        this.refreshChatFind(this.chatRows(), cx, { reset: true });
        this.syncAgentScrolls();
        cx.notify();
      });
      f.input.on("submit", (_e, cx) => this.stepChatFind(1, cx));
    }
    const wasOpen = f.open;
    f.open = true;
    this.refreshChatFind(this.chatRows(), cx, { reset: !wasOpen });
    this.syncAgentScrolls();
    this.focusInput();
    cx.timer.after(150, () => { if (f.open) this.focusInput(); });
    this.debug.mark();
    cx.notify();
  }

  closeChatFind(cx) {
    if (!this.chatFind.open) return;
    const match = this.chatFind.matches[this.chatFind.at];
    this.chatFind.open = false;
    this.chatFind.pending = match?.rowId ?? null;
    this.composer.focus();
    this.debug.mark();
    cx.notify();
  }

  refreshChatFind(rows, cx, { reset = false } = {}) {
    const f = this.chatFind;
    if (!f.open || !f.input) return;
    const previous = f.matches[f.at] ?? null;
    // Every Primary Agent item and every Delegation Run's prompt, reply and
    // error: a multi-agent timeline is searchable as one conversation.
    const matches = findMatches(f.input.value(), this.timelineItems(), rows, this.timelineRuns(), this.full);
    let at = -1;
    if (reset) at = matches.length ? 0 : -1;
    else if (previous) at = matches.findIndex((match) => match.itemId === previous.itemId && match.field === previous.field && match.offset === previous.offset);
    if (at < 0 && matches.length) at = 0;
    const active = at >= 0 ? matches[at] : null;
    const selectionChanged = active?.itemId !== previous?.itemId || active?.field !== previous?.field || active?.offset !== previous?.offset;
    const changed = matches.length !== f.matches.length || selectionChanged;
    f.matches = matches;
    f.at = at;
    if (active && (reset || selectionChanged)) this.activateChatFind(active, rows);
    else if (!active) f.pending = null;
    if (changed) this.debug.mark();
  }

  activateChatFind(match, rows) {
    for (const key of match.expandKeys ?? []) {
      if (rows.some((row) => row.kind === "group" && row.id === key)) {
        this.groups.set(key, true);
        this.groupAnims.delete(key);
        const group = rows.find((row) => row.kind === "group" && row.id === key);
        if (group) this.revealGroupItem(group, match.itemId, rows.children ?? this.children ?? new Map());
      } else if (key.startsWith("reply-folded:")) this.expanded.delete(key);
      else this.expanded.add(key);
    }
    // A hit that is already a whole row scrolls to that row: a Delegation Run's
    // prompt and reply are two rows, so a reply never lands on its prompt.
    const direct = !(match.expandKeys ?? []).length && rows.some((row) => row.id === match.rowId);
    this.chatFind.pending = direct ? match.rowId : match.itemId;
  }

  stepChatFind(direction, cx) {
    const f = this.chatFind;
    if (!f.open) return;
    f.at = stepMatch(f.matches, f.at, direction);
    const match = f.at >= 0 ? f.matches[f.at] : null;
    if (match) {
      this.activateChatFind(match, this.chatRows());
      this.syncAgentScrolls();
    } else f.pending = null;
    this.debug.mark();
    cx.notify();
  }

  positionChatFind(rows) {
    const f = this.chatFind;
    if (f.pending == null) return;
    const top = findRowTop(rows, f.pending, this.timeline);
    f.pending = null;
    if (top == null) return;
    this.timeline.sticky = false;
    this.timeline.top = Math.max(0, top - 48);
  }

  // What the pill above the Composer says now: the turn that asked for attention
  // while the person read further up (jumpNotice). It only ever appears; the
  // timeline moves when its click does.
  updateJump() {
    this.jump = jumpNotice(this.timelineRuns(), this.jumpState, {
      sticky: this.timeline.sticky,
      visible: (rowId) => this.rowVisible(rowId),
    });
    return this.jump;
  }

  // Whether a drawn row sits inside the timeline's viewport at this layout.
  rowVisible(rowId) {
    const laid = this.timeline.laid;
    if (!laid || !rowId) return false;
    const at = laid.items.findIndex((row) => row.id === rowId);
    if (at < 0) return false;
    const top = laid.offs[at];
    return top + this.timeline.h(laid.items[at]) > this.timeline.top && top < this.timeline.top + this.timeline.viewH;
  }

  // The jump pill's click: the turn it names, the same scroll a find hit gets,
  // and a short highlight so the eye lands on it.
  jumpToTurn(rowId, cx) {
    const rows = this.rows ?? this.chatRows();
    const top = rowId ? findRowTop(rows, rowId, this.timeline) : null;
    this.jump = null;
    this.jumpFlash = rowId ? { rowId, at: Date.now() } : null;
    if (rowId?.startsWith("reply-")) this.jumpState.arrived.delete(rowId.slice(6));
    if (top != null) {
      this.timeline.sticky = false;
      this.timeline.top = Math.max(0, top - 48);
    }
    this.debug.mark();
    cx.notify();
    cx.timer.after(1200, (later) => {
      if (this.jumpFlash?.rowId !== rowId) return;
      this.jumpFlash = null;
      later.notify();
    });
  }

  chatFindBar(t) {
    const f = this.chatFind;
    const query = f.input?.value() ?? "";
    const count = !query ? "" : f.matches.length ? `${f.at + 1} of ${f.matches.length}` : "No results";
    const button = (id, label, tip, action) => div().id(id).size(24).flex().items_center().justify_center().rounded(5)
      .cursor_pointer().text_color(t.dim).hover((e) => e.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => action(cx)).child(icon(label, 12));
    return div().id("chat-find-overlay").key_context("HerdrChatFind").absolute().top(8).left(0).right(0).flex().justify_center()
      .on_key_down((e, cx) => {
        if (e.key === "escape") this.closeChatFind(cx);
        else if (e.key === "enter" && e.modifiers?.shift) this.stepChatFind(-1, cx);
        else return;
        cx.stop_propagation();
      })
      .child(this.column(h_flex().id("chat-find-bar").w_full().h(40).px(8).gap(7).items_center().rounded(9)
        .border_1().border_color(t.input).bg(t.popover).text_color(t.foreground).shadow_md()
        .child(div().id("chat-find-input").flex_1().min_w(0).h(28).px(7).flex().items_center().rounded(5).bg(t.background)
          .child(Input.new(f.input).flex_1().h_full().text_size(12.5).text_color(t.foreground)))
        .child(div().id("chat-find-count").min_w(78).text_size(11.5).text_color(count && !f.matches.length ? t.ansi1 : t.dim).child(count))
        .child(button("chat-find-prev", "chevron-up", "Previous match (Shift+Enter)", (cx) => this.stepChatFind(-1, cx)))
        .child(button("chat-find-next", "chevron-down", "Next match (Enter)", (cx) => this.stepChatFind(1, cx)))
        .child(button("chat-find-close", "x", "Close (Esc)", (cx) => this.closeChatFind(cx)))));
  }

  command(c, cx) {
    this.log(`command ${c}`);
    if (c === "find") return this.openChatFind(cx);
    // codesel:<block key>:<line>:<col>:<line>:<col>: select in a code block, as a drag does (E2E).
    if (c.startsWith("codesel:")) {
      const [r0, c0, r1, c1] = c.split(":").slice(-4).map(Number);
      const key = c.slice(8).split(":").slice(0, -4).join(":");
      const v = this.codeSel.get(key);
      if (v) { v.sel = { a: { r: r0, c: c0 }, b: { r: r1, c: c1 } }; v.focus?.focus(); cx.notify(this.codeViews.get(key)?.entity); }
      else this.log(`codesel: no code block ${key}`);
      return;
    }
    if (c === "focus") this.focusInput(); else if (c.startsWith("toggle:")) this.toggle(c.slice(7), cx);
    else if (c.startsWith("click:")) this.control(c.slice(6), cx);
    else if (c.startsWith("scroll:by:")) {
      const dy = Number(c.slice(10));
      if (Number.isFinite(dy)) this.timeline.scrollBy(dy); else this.log(`scroll:by: not a number: ${c.slice(10)}`);
    }
    else if (c === "scroll:up") this.timeline.scrollBy(600);
    else if (c === "scroll:down") this.timeline.scrollBy(-600);
    else if (c.startsWith("key:")) this.action(`herdrchat_${c.slice(4)}`, cx);
    else if (c.startsWith("drop:")) this.drop(c.slice(5).split(","), cx);
    else if (c.startsWith("hover:")) this.setHover(c.slice(6) || this.hover, Boolean(c.slice(6)), cx);
    else if (c.startsWith("svghover:")) this.setSvgHover(c.slice(9) || this.svgHover, Boolean(c.slice(9)), cx);
    else if (c === "clear") this.composer.clear();
    else if (c.startsWith("wheel:")) this.wheel(Number(c.slice(6)), cx);
    else if (c === "outside") this.outside(cx);
    else if (c.startsWith("shortcut:")) this.shortcut(c.slice(9), cx);
    else if (c.startsWith("type:")) { this.composer.set(this.composer.value + c.slice(5), this.composer.delegationTarget() ?? {}); this.updateMenu(cx); } // E2E: when the window drops keys
  }

  // ---- terminal hand-offs ----------------------------------------------------------

  showTranscript(cx) {
    // The host's pane is hidden (a zoom can't show it): a peek over the tab.
    const term = this.conn.hostTerminal();
    if (!term) return this.flash("The chat's host isn't running", cx, { level: "warning" });
    run("terminal.peek", { terminal: term.address });
    this.transcript = "peek";
    this.debug.mark();
    cx.notify();
  }

  // mode "session": the chat's session in the agent's TUI (op handoff → its
  // argv, then resume); "utility": a built-in's own argv (/login, /settings),
  // in the chat's folder, then resume. Either runs in a terminal with no pane,
  // shown in a dialog over the chat (openTermDialog): the chat stays where it
  // is, and the dialog closes when the terminal ends. `input`: typed into the
  // terminal once the agent is idle ("/login"), so the person lands on that screen.
  startHandoff(mode, name, cx, utilityArgv, input) {
    if (!this.guardRewindPending(`open /${name}`, cx)) return;
    if (this.sub) return this.flash(`/${name} isn't available in a Delegated Session's chat: its parent drives this session (/transcript shows the host's terminal)`, cx, { level: "warning" });
    if (this.handoff) return this.flash(`${this.providerName()}'s terminal is already open`, cx, { level: "warning" });
    this.handoff = { mode, name, terminal: null, at: Date.now(), overlay: null };
    this.debug.mark();
    cx.spawn(async (cx) => {
      try {
        const cfg = await readConfig();
        // The TUI's command: the adapter's (e.g. `claude --resume <id>`). The
        // person's settings `<agent>.tui` replaces the program, keeping its arguments.
        const prog = cfg.agent(this.providerId()).tui;
        let argv;
        if (mode === "session") {
          const d = await this.req("handoff", {}, cx, { timeout: 20000 });
          if (!d?.argv?.length) throw new Error("this chat has no session yet");
          argv = prog ? withProgram(d.argv, prog) : [...d.argv];
        } else argv = prog ? withProgram(utilityArgv, prog) : [...utilityArgv];
        // No herdr.space/tab labels: no pane, so the layout and the chat's tab stay as they are.
        const r = await hc(["run", "--bg", "--json", "--no-parent", "--name", `chat-tui-${this.chat}`, "--cwd", this.cwd ?? this.store.state.cwd ?? "/",
          "--label", `herdr-chat.tui=${this.chat}`, "--", ...argv]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "hc run failed");
        this.handoff.terminal = JSON.parse(r.stdout).address;
        this.handoff.argv = argv;
        this.log(`handoff ${name}: ${argv.join(" ")} in ${this.handoff.terminal}`);
        this.openTermDialog();
        // The host owns the hand-off: it watches this terminal and resumes when it ends.
        if (mode === "session") this.req("handoff_started", { terminal: this.handoff.terminal }, cx)
          .then(() => { this.handoff && (this.handoff.reported = true); }, () => {});
        if (input) this.typeWhenIdle(this.handoff.terminal, input);
      } catch (e) {
        this.flash(`/${name}: ${message(e)}`, cx, { level: "error" });
        const wasSession = this.handoff?.mode === "session"; // (a utility never stopped the agent)
        this.handoff = null;
        if (wasSession && this.store.state.phase === "handoff") this.fire("resume", {}, cx);
      }
      this.debug.mark();
      cx.notify();
    });
  }

  // The hand-off's terminal in a dialog over the window, under termbar.js's bar.
  openTermDialog() {
    const h = this.handoff ?? (this.store.state.handoff?.terminal ? { mode: "session", name: "tui", terminal: this.store.state.handoff.terminal } : null);
    if (!h?.terminal) return;
    const agent = this.providerName();
    const termbar = { terminal: h.terminal, mode: h.mode, provider: this.providerId(), agent,
      title: h.name === "tui" ? `${agent} · terminal UI` : `${agent} · /${h.name}` };
    h.overlay = openOverlay({ kind: "dialog", modal: true, width: 0.86, height: 0.86, layout: { type: "column", children: [
      { type: "block", size: { px: 40 }, content: { mod: MOD, props: { termbar } } },
      { type: "block", content: { terminal: h.terminal } },
    ] } });
    if (!this.handoff) this.handoff = { ...h, at: Date.now(), seen: true, reported: true };
  }

  // Types `text` into a terminal once its agent is idle (`hc wait`, then `hc send --if idle`).
  typeWhenIdle(terminal, text) {
    hc(["wait", terminal, "--timeout", "30", "--json"])
      .then(() => hc(["send", terminal, text, "--if", "idle", "--json"]))
      .then((r) => this.log(`typed ${text} into ${terminal}: ${(r?.stdout ?? "").trim()}`), (e) => this.log(`typing ${text} into ${terminal}: ${message(e)}`));
  }

  // A host that owns the hand-off (state.handoff) resumes by itself; an older one is asked to.
  hostOwnsHandoff() {
    return "handoff" in this.store.state;
  }

  finishHandoff(cx) {
    const h = this.handoff;
    this.handoff = null;
    this.confirmClose = null;
    if (h.overlay) closeOverlay(h.overlay);
    this.log(`handoff ${h.name} finished`);
    if (h.mode === "utility" || !this.hostOwnsHandoff() || !h.reported) this.fire("resume", {}, cx);
    const me = this.myPane();
    if (me) run("pane.focus", { pane: me.pane });
    this.refocus(cx);
    this.debug.mark();
  }

  // The banner's Show it: the hand-off's terminal in its dialog again (closed, or
  // gone with an app restart), else its tab when Open as tab gave it one.
  showHandoff(cx) {
    const term = this.handoff?.terminal ?? this.store.state.handoff?.terminal ?? null;
    if (!term) return;
    const pane = panes().find((p) => p.terminal === term);
    if (pane) run("pane.focus", { pane: pane.pane });
    else this.openTermDialog();
    this.debug.mark();
    cx.notify();
  }

  // The banner's Return to chat: a TUI still running is closed first, after a confirm.
  returnToChat(cx) {
    const term = this.store.state.handoff?.terminal ?? this.handoff?.terminal ?? null;
    const live = term && terminals().some((t) => t.address === term && t.state === "live");
    if (live) {
      this.confirmClose = Date.now();
      this.debug.mark();
      cx.notify();
      return;
    }
    this.closeTui(cx);
  }

  closeTui(cx) {
    const term = this.store.state.handoff?.terminal ?? this.handoff?.terminal ?? null;
    this.confirmClose = null;
    if (term) run("terminal.kill", { terminal: term });
    if (this.handoff?.overlay) closeOverlay(this.handoff.overlay);
    this.log(`return to chat${term ? `: closed ${term}` : ""}`);
    this.handoff = null;
    this.fire("resume", {}, cx);
    const me = this.myPane();
    if (me) run("pane.focus", { pane: me.pane });
    this.refocus(cx);
    this.debug.mark();
    cx.notify();
  }

  // The conflict banner's Go to that chat: its own pane (the layout document), else its host's terminal.
  goToConflict(cx) {
    const c = this.store.state.conflict;
    if (!c) return;
    cx.spawn(async (cx) => {
      try {
        this.docPanes = modPanes(await readDoc(), MOD);
      } catch {}
      const other = this.docPanes?.find((x) => x.props?.chat === c.chat && panes().some((p) => p.pane === x.pane));
      if (other) {
        run("tab.select", { id: other.tab });
        run("pane.focus", { pane: other.pane });
      } else if (c.terminal) run("agent.focus", { terminal: c.terminal });
      else this.flash("The other chat isn't open in this window", cx, { level: "warning" });
      this.debug.mark();
      cx.notify();
    });
  }

  close(cx) {
    if (this.viewer || this.termbar) return;
    if (this.closingView) return this.closingView;
    if (this.editingSendQueue) {
      this.sendQueue?.cancelEdit(this.editingSendQueue.recipientId, this.editingSendQueue.id);
      this.editingSendQueue = null;
    }
    this.asyncQuestions?.release();
    if (this.groupMode) {
      // Closing the tab hibernates every unpromoted member (their host ends, the
      // conversation stays on disk), unregisters the group from the workbench at
      // once, and flushes the snapshot.
      for (const member of this.group?.members() ?? []) unregisterGroupMember(member.id);
      owners.delete(this.uid);
      this.groupCatalog?.close();
      this.memberContext?.close();
      this.group?.shutdown().catch((error) => this.log(`group shutdown: ${error?.message ?? error}`));
      this.contextPublisher?.close();
      this.groupScrolls.clear();
      return;
    }
    this.unregisterPromotedTab();
    this.contextPublisher?.close();
    owners.delete(this.uid);
    unregisterChatView(this.viewRegistration);
    this.autonomous?.shutdown?.().catch?.((error) => this.log(`autonomous delegation shutdown: ${error?.message ?? error}`));
    this.groupScrolls.clear();
    this.agentStepsScrolls.clear();
    this.toolBodyScrolls.clear();
    // Closing the view disconnects this client. A Primary Chat host watches its pane close.
    this.conn?.close();
    if (!this.delegation) return;
    if (!cx) return this.delegation.close();
    // A mod reload closes this copy while the Chat tab stays open: keep the
    // non-promoted Delegated Session hosts warm for the new build to reattach
    // to. The person closing the tab still hibernates them.
    this.closingView = (async () => {
      if (await closeKeepsHosts(cx, this.viewRegistration)) {
        this.log("reload: keeping Delegated Session hosts warm");
        return this.delegation.detachForReload();
      }
      return this.delegation.close();
    })();
    return this.closingView;
  }

  // ---- a sub-agent's chat ----------------------------------------------------------

  subTerm() {
    return this.sub ? terminals().find((t) => t.address === this.sub) ?? null : null;
  }

  subStatus() {
    return agents().find((a) => a.address === this.sub)?.status ?? this.subTerm()?.status ?? null;
  }

  subKey() {
    const k = this.subTerm();
    return `${k?.state}:${this.subStatus()}:${k?.name}:${k?.parent}`;
  }

  closePeek() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  // Open as tab: the chat in a tab of the parent's space (the one already open, if any). The host
  // stays paneless, under its parent: a tab closed (which ends its panes' terminals) leaves it running.
  openAsTab(cx) {
    // A Group Member's Peek promotes through its controller (relabel + persist +
    // a top-level Primary Chat), never as a `subagent` mirror of the group.
    if (this.groupMode) {
      const member = this.group?.memberByTerminal(this.sub);
      if (member) return this.promoteMember(member.id, cx);
    }
    // A Peek dialog is its own view (`groupMode` is false), so a Group Member's
    // `Open as tab` arrives by terminal address: route it back to the Group Chat
    // that owns the member, and close this Peek with the tab it opens.
    const owner = this.peekMode ? groupMemberOwner(this.sub) : null;
    if (owner) return owner.promote(owner.memberId, cx, () => this.closePeek());
    const k = this.subTerm();
    const all = terminals();
    const parent = k?.parent ? all.find((t) => t.address === k.parent) : null;
    const tabOf = (addr) => parent?.labels?.["herdr.tab"] ?? panes().find((p) => p.terminal === addr)?.tab ?? null;
    const ptab = parent ? tabOf(parent.address) : null;
    const space = parent?.labels?.["herdr.space"] ?? spaces().find((sp) => sp.tabs.some((x) => x.id === ptab))?.id ?? focused()?.space ?? null;
    // A delegated chat host is named by its Delegated Session label (`codex #1`), not by its id.
    const name = k?.labels?.["herdr-chat.session-label"] || k?.name || this.displayName();
    const provider = this.store.state.provider ?? this.conn.provider ?? this.provider ?? null;
    // A promoted Delegated Session detaches from its parent Chat: mark it before
    // the tab opens so the parent's close cleanup never ends it, and so it
    // leaves the parent's `@` list.
    if (this.sub) markDelegationPromoted(this.chat);
    cx.spawn(async (cx) => {
      const where = await openChatTab({ chat: this.chat, subagent: this.sub, provider, cwd: this.cwd ?? this.store.state.cwd, name, space });
      this.log(`open as tab: ${where}`);
      this.closePeek();
      this.debug.mark();
      cx.notify();
    });
  }

  // The bar on top of a sub-agent's chat, as the peek mod draws it: who, how it's doing, from whom.
  subBar(t) {
    const k = this.subTerm();
    const st = this.subStatus();
    const parent = k?.parent ? terminals().find((p) => p.address === k.parent) : null;
    const words = { working: "working", blocked: "needs you", done: "finished", idle: "idle", error: "error" };
    const color = st === "error" ? t.ansi1 : t[st] ?? t.dim;
    const button = (id, label, what) => div().id(id).flex_none().px(8).py(2).rounded(5).text_color(t.muted).cursor_pointer()
      .hover((x) => x.bg(t.hover).text_color(t.foreground)).on_click((_e, cx) => this.control(what, cx)).child(label);
    const ended = k?.state !== "live";
    return h_flex().id("sub-bar").flex_none().h(34).w_full().px(12).gap(8).items_center().bg(t.surface).border_b_1().border_color(t.border).text_size(12)
      .child(st === "working" && !ended ? spinner(11) : div().w(12).flex_none().text_color(color).child(ended ? "·" : st === "idle" ? "○" : "●"))
      .child(div().truncate().font_semibold().text_color(t.foreground).child(k?.labels?.["herdr-chat.session-label"] || k?.name || k?.template || this.displayName()))
      .child(div().flex_none().text_color(ended ? t.dim : color).child(ended ? "ended" : words[st] ?? st ?? ""))
      .when(Boolean(parent), (e) => e.child(div().truncate().text_color(t.dim).child(`from ${parent.name || parent.address}`)))
      .child(div().flex_1())
      .when(this.peekMode && !ended, (e) => e.child(button("sub-tab", "↗ Open as tab", "peek:tab")))
      .when(this.peekMode, (e) => e.child(button("sub-close", "✕", "peek:close")));
  }

  // ---- what the E2E reads -------------------------------------------------------

  dump() {
    if (this.groupMode) return this.groupDump();
    const s = this.store.state;
    const host = this.conn.hostTerminal();
    const me = this.myPane();
    const m = this.composer.menu;
    // Built here too, not taken from the last render: a window that isn't drawn (locked screen) doesn't render.
    const rows = buildRows(this.timelineItems(), s, this.timelineRuns());
    const latestTurns = new Set(rows.filter((r) => r.latest && r.run).map((r) => r.run.id));
    const group = (r) => {
      const open = this.groups.get(r.id) ?? defaultOpen(r);
      return { items: r.items.map((x) => x.id), open, cards: groupCards(r, open, rows.children).map((x) => x.id) };
    };
    return {
      chat: this.chat, cwd: this.cwd, props: props(), renders: this.renders ?? 0,
      sub: this.sub, peekMode: this.peekMode, subStatus: this.sub ? this.subStatus() : null, subState: this.subTerm()?.state ?? null,
      connection: { status: this.conn.status, error: this.conn.error, connects: this.conn.connects, autoStart: this.conn.autoStart, link: this.conn.link?.kind ?? null },
      seq: this.store.seq, snapshots: this.store.snapshots,
      provider: s.provider ?? this.conn.provider ?? this.provider ?? null, providerName: this.providerName(),
      capabilities: s.capabilities ?? null, permissionMode: s.permissionMode ?? null,
      phase: s.phase, error: s.error, model: s.model ? `${s.model.provider}/${s.model.id}` : null, thinking: s.thinking,
      sessionFile: s.sessionFile, sessionName: s.sessionName, usage: s.usage, queue: s.queue,
      plan: s.plan?.steps?.length ? { ...planProgress(s.plan), steps: s.plan.steps.map((x) => [x.text, x.status]), open: Boolean(this.planOpen) } : null,
      dialog: s.dialog ? { id: s.dialog.id, method: s.dialog.method, title: s.dialog.title, value: this.dialog.field ? this.dialog.value() : null, commandShown: this.dialog.commandShown ?? null,
        ...this.dialog.form?.debugState() } : null,
      statuses: s.statuses.map((x) => ({ key: x.key, text: x.spans.map((y) => y.text).join("") })),
      widgets: s.widgets.map((w) => w.key), commands: s.commands.length, commandNames: s.commands.map((c) => c.name),
      items: this.store.items.map((it) => ({ id: it.id, kind: it.kind, ...(it.parent ? { parent: it.parent } : {}), ...(it.status ? { status: it.status } : {}), ...(it.streaming ? { streaming: true } : {}),
        ...(it.detail?.type === "agent" ? { live: cardLive(it, rows.children).map((x) => x.id) } : {}),
        ...(it.kind === "user" ? { text: it.text.slice(0, 200), source: it.source, from: it.from ?? null, skills: skillsOf(it).map((s) => s.name) } : {}),
        ...(it.kind === "tool" ? { name: it.name, title: it.title, images: it.images ?? [] } : {}),
        ...(it.kind === "assistant" ? { len: it.text.length, stopReason: it.stopReason ?? null } : {}),
        ...(it.kind === "notice" ? { level: it.level, text: (it.text ?? "").slice(0, 200), source: it.source ?? null } : {}) })),
      hasOlder: this.store.hasOlder, held: this.store.held, loadingOlder: this.loadingOlder || Boolean(this.olderWanted),
      expanded: [...this.expanded], full: [...this.full.keys()],
      sticky: this.timeline.sticky, top: Math.round(this.timeline.top), viewH: this.timeline.viewH, scale: uiScale(), rowsAt: this.timeline.rowsAt(), shown: this.timeline.shown,
      composer: { text: this.composer.value, pills: this.composer.tokens().map((x) => ({ ...x.range, id: x.token.id, label: x.token.label ?? null })), cursor: this.composer.cursor, message: this.composer.message(), chips: this.composer.chips.map((c) => c.path), pending: this.composer.chips.filter((c) => c.pending).length, chipImages: this.composer.chips.map((c) => homeRel(c.path, appHome())), chipSizes: this.composer.chips.map((c) => c.size), recoveries: this.composer.recoveries.map(({ id, status, kind, provider, label, text, images }) => ({ id, status, kind, provider, label, text, images: images.map((im) => im.path) })), focused: this.composer.focused, context: this.composer.context(), history: this.composer.history ? this.composer.history.i : null },
      delegationRuns: (this.delegation?.runs ?? []).map((run) => delegationRunDump(run,
        run.sessionId ? this.delegation.sessionState(run.sessionId) : null,
        latestTurns.has(run.id))),
      jump: this.jump ? { ...this.jump } : null, jumpFlash: this.jumpFlash?.rowId ?? null, jumpWaiting: this.jumpState.arrived.size,
      delegationScope: this.delegation ? { ready: this.delegation.scopeReady, sessionFile: this.delegation.primarySessionFile } : null,
      autoDelegation: this.autonomous ? this.autonomous.snapshot() : null,
      autoDelegateNotices: this.autonomous?.timelineNotices().length ?? 0,
      lastPeek: this.lastPeek ?? null,
      menu: m ? { kind: m.kind, query: m.query, start: m.start ?? null, sel: m.sel, top: m.top ?? 0, count: m.items.length,
        items: m.items.slice(0, 12).map((x) => (typeof x === "string" ? x : x.kind === "provider" ? x.label : x.name)) } : null,
      picker: this.picker ? pickerDump(this.picker) : null,
      closedBy: this.closedBy ?? null, footerTier: this.footerTier ?? null, footerStatuses: this.footerStatuses ?? null, bottomH: this.bottomH ?? null, queueLabels: queueLabels(s).map((x) => x[0]), byeAt: this.byeAt ?? null,
      handoff: this.handoff, transcript: this.transcript, hostHandoff: s.handoff ?? null, conflict: s.conflict ?? null,
      confirmClose: Boolean(this.confirmClose),
      placeFrom: this.placeFrom, placeError: this.placeError ?? null, healed: this.healed ?? 0,
      hostHidden: this.hide?.hidden ?? null, hostNodePane: this.hide?.pane ?? null, hostNodeTab: this.hide?.tab ?? null, hideWrites: this.hide?.writes.length ?? 0, hideWaits: this.hide?.waits ?? 0, hidePhased: this.phased ?? 0, hideUnphased: this.unphased ?? 0,
      hideError: this.hide?.error ?? null, widths: this.widths ?? [],
      hostAgent: ((a) => (a ? { pane: a.pane, tab: a.tab, status: a.status, pinned: a.pinned } : null))(host && agents().find((x) => x.address === host.address)),
      windowActive: Boolean(appWindow()?.active), tabStatus: spaces().flatMap((sp) => sp.tabs).find((x) => x.id === me?.tab)?.status ?? null, fallback: this.fallback, redirects: this.redirects ?? 0, redirectsFromRender: this.redirectsFromRender ?? 0, seenSent: this.seenSent ?? null,
      hostTab: host?.labels?.["herdr.tab"] ?? null, tabPanes: panes().filter((p) => p.tab === me?.tab).map((p) => ({ pane: p.pane, terminal: p.terminal, mod: p.mod ?? null })),
      shortcuts: this.keysReady ? shortcuts() : null, keyErrors: keyErrors, lastShortcut: this.lastShortcut ?? null, lastNewChat: this.lastNewChat ?? null,
      reports: this.store.items.filter((it) => it.kind === "user" && isReport(it)).map((it) => it.id),
      place: this.place, zoomed: me?.zoomed ?? null, zoomedPane: panes().find((p) => p.tab === me?.tab && p.zoomed)?.pane ?? null, paneTitle: me?.title ?? null, name: this.displayName(),
      tabName: spaces().flatMap((sp) => sp.tabs).find((x) => x.id === me?.tab)?.name ?? null, host: host ? { address: host.address, status: host.status } : null,
      hostPane: this.hostPane()?.pane ?? null, focusedPane: focused()?.pane ?? null,
      flash: this.toasts?.newestText() ?? null, lastAnswer: this.lastAnswer ?? null, copied: this.copied ?? null,
      ops: this.ops.slice(-20).map((o) => ({ op: o.op, ok: o.ok, error: o.error, data: o.op === "send" || o.op === "abort" || o.op === "handoff" ? o.data : undefined })),
      log: this.logLines.slice(-30),
      // v2 view state
      width: this.width, colW: this.colW(), empty: this.isEmpty(),
      rows: space(rows).map((r) => ({ id: r.id, kind: r.kind, gap: r.gap, slot: r.slot, ...(r.kind === "group" ? group(r) : {}),
        ...(r.footer ? { footer: r.footer } : {}), ...(r.kind === "item" ? { item: r.item.kind } : {}),
        ...(r.kind === "delegation-prompt" || r.kind === "delegation-reply"
          ? { provider: r.run.provider, label: r.run.label, status: r.run.status, latest: r.latest } : {}) })),
      activity: this.activity(), lastCopy: this.lastCopy ?? null,
      codeBlocks: [...this.codeSel].map(([key, v]) => ({ key, linesW: Math.round(v.linesW), viewW: Math.round(v.viewW), sel: v.sel, focused: Boolean(v.focus?.is_focused?.()) })), lastOpen: this.lastOpen ?? null, editorTerm: this.editorTerm ?? null,
      statusesShown: this.visibleStatuses().map((x) => x.key), statusesHidden: this.prefs.hiddenStatuses, footerChips: this.footerChips ?? null, branch: this.branchShown ?? null,
      update: { ...this.updater.dump(this.conn.welcome), healing: this.healing ?? null },
      widgetsOpen: this.prefs.widgetsOpen, themeSent: Boolean(this.themeSent), themeOk: this.themeOk ?? null,
      enlarged: this.enlarged ?? null, svgHover: this.svgHover ?? null, svgSizes: Object.fromEntries(this.svgSizes),
      heightsSeen: this.timeline.heightsSeen?.dump() ?? null, thumbsSeen: this.thumbsSeen?.dump() ?? null,
      blocks: this.store.items.filter((it) => it.kind === "assistant" && it.blocks?.length).map((it) => ({ id: it.id, types: it.blocks.map((b) => b.type + (b.open ? "*" : "")) })),
      renderError: this.renderError ?? null,
      settings: { font_family: settings()?.font_family ?? null, font: settings()?.font ?? null, dark: settings()?.dark ?? null },
    };
  }

  // ---- view -------------------------------------------------------------------------

  banner(t) {
    if (this.groupMode) return this.groupBanner(t);
    const c = this.conn;
    const s = this.store.state;
    // buttons: [[id, label, control]] (the first is the main one)
    const row = (color, iconEl, text, buttons = []) => h_flex().w_full().px(12).py(8).gap(10).items_center().rounded(10).border_1()
      .border_color(alpha(color, 0.35)).bg(alpha(color, 0.08)).text_size(12.5).text_color(t.foreground)
      .child(iconEl.text_color(color)).child(div().flex_1().min_w(0).child(text))
      .children(buttons.map(([id, label, what], i) => h_flex().id(id).flex_none().h(26).px(10).items_center().rounded(6).cursor_pointer()
        .bg(i === 0 ? t.solid : t.raised).text_color(i === 0 ? t.solid_foreground : t.foreground)
        .border_1().border_color(i === 0 ? t.solid : t.input).text_size(12).hover((x) => x.opacity(0.85))
        .on_click((_e, cx) => this.control(what, cx)).child(label)));
    const restart = (label) => [["banner-btn", label, "restart"]];
    if (this.sub && (c.status === "stopped" || c.status === "failed")) return row(t.muted, icon("info", 13), "The sub-agent ended. Its parent started it and ends it; the session is kept.");
    if (c.status === "stopped" && this.byeAt) return row(t.muted, icon("info", 13), "This chat was closed: its session moved to another chat (Take over there).", restart("Reopen here"));
    if (c.status === "stopped") return row(t.blocked, icon("alert", 13), "The chat's host stopped. The session is kept.", restart("Restart"));
    if (c.status === "failed") return row(t.ansi1, icon("alert", 13), c.error ?? "Couldn't start the host", restart("Retry"));
    if (c.status === "starting") return row(t.muted, spinner(12), `Starting ${this.providerName()}…`);
    if (c.status === "connecting" && !this.store.loaded) return row(t.muted, spinner(12), c.error ? `Connecting… (${c.error})` : "Connecting…");
    if (c.status === "reconnecting" || c.status === "connecting") return row(t.blocked, spinner(12), "Reconnecting…");
    if (s.phase === "exited" || s.phase === "error") return row(t.ansi1, icon("alert", 13), s.error ?? `${this.providerName()} exited`, restart(`Restart ${this.providerName()}`));
    if (s.phase === "handoff") {
      if (this.confirmClose) return row(t.blocked, icon("terminal", 13), `Close ${this.providerName()}'s terminal UI? What it's doing there stops.`,
        [["handoff-close", "Close it", "handoff:close"], ["handoff-cancel", "Cancel", "handoff:cancel"]]);
      return row(t.muted, icon("terminal", 13), `${this.providerName()} is open in its terminal UI. Quit it there, or come back here.`,
        [["handoff-show", "Show it", "handoff:show"], ["handoff-return", "Return to chat", "handoff:return"]]);
    }
    if (s.phase === "conflict") {
      const k = s.conflict ?? {};
      const where = k.chat ? "another chat" : `another ${this.providerName()}${k.pid ? ` (pid ${k.pid})` : ""}`;
      if (!k.chat) return row(t.blocked, icon("alert", 13), `This session is open in ${where}. Quit it there, then check again.`,
        [["conflict-again", "Check again", "restart"]]);
      return row(t.blocked, icon("alert", 13), `This session is open in ${where}. Two writers would corrupt it.`,
        [["conflict-go", "Go to that chat", "conflict:go"], ["conflict-take", "Take over", "conflict:take"]]);
    }
    if (this.rewindBlocked) {
      return row(t.ansi1, icon("alert", 13),
        `${this.providerName()} history could not be verified. Sending is paused until history verification succeeds.`,
        [["banner-rewind-retry", this.rewindBlocked.checking ? "Verifying…" : "Retry /rewind", "rewind:retry"]]);
    }
    const u = this.updater.bar(c.welcome, this.providerName());
    if (u) return row(t.muted, icon("rotate", 13), u.text, u.button ? [["update-restart", "Restart", "update:restart"]] : []);
    return null;
  }

  // A new chat: nothing said yet (startup notices don't count).
  isEmpty() {
    if (this.groupMode) return !(this.group?.runs().length);
    return this.store.loaded && !this.store.hasOlder && !this.store.items.some((it) => it.kind !== "notice") && !this.store.working() && !(this.delegation?.runs.length);
  }

  // What the activity line says while Pi works or waits.
  activity() {
    const s = this.store.state;
    if (s.dialog) return { text: "Waiting for you", waiting: true, since: null };
    if (s.phase === "compacting") return { text: "Compacting…", since: null };
    if (s.phase !== "working") return null;
    const collab = [...(s.statuses ?? [])].reverse().find((status) => status.key.startsWith("codex-collab:"));
    const collabText = collab?.spans.map((span) => span.text ?? "").join("").trim();
    if (collabText) return { text: collabText, since: null };
    const items = this.store.items;
    for (let i = items.length - 1; i >= 0 && i >= items.length - 40; i--) {
      const it = items[i];
      if (it.kind === "tool" && (it.status === "running" || it.status === "pending")) {
        if (it.detail?.type === "agent") {
          if (it.detail.agentType === "wait") {
            let args = it.args;
            if (typeof args === "string") {
              try { args = JSON.parse(args); } catch { args = null; }
            }
            const targets = Array.isArray(args?.receiverThreadIds) ? args.receiverThreadIds
              : Array.isArray(args?.agents) ? args.agents : [];
            const n = targets.length;
            return { text: n ? `Waiting on ${n} agent${n === 1 ? "" : "s"}` : "Waiting on agents", since: it.ts };
          }
          const labels = {
            spawnAgent: "Starting agent", sendInput: "Messaging agent", sendMessage: "Messaging agent",
            followupTask: "Following up with agent", resumeAgent: "Resuming agent", closeAgent: "Closing agent",
            interruptAgent: "Interrupting agent", listAgents: "Checking agents",
          };
          return { text: labels[it.detail.agentType] ?? "Working with agents", since: it.ts };
        }
        return { text: `Running ${String(it.name ?? "").replace(/[\r\n\u2028\u2029]+/g, " ")}`, since: it.ts };
      }
      // Its row counts the seconds, or the live row of the folded card it's in (rows.js liveSteps).
      if (it.kind === "thinking" && it.streaming) return { text: "Working", since: null };
      if (it.kind === "assistant" && it.streaming) return { text: it.text ? "Writing" : "Working", since: null };
      if (it.kind === "user") break;
    }
    return { text: "Working", since: null };
  }

  wellState(map, id) {
    return map.get(id) ?? null;
  }

  wellMeasured(map, id, pt, maxH, cx, opts) {
    const onGroup = opts?.onGroup ?? null;
    const h = pt / uiScale();
    if (onGroup) this.groupMeasured(onGroup, Math.min(pt, maxH * uiScale()), cx);
    const state = map.get(id);
    if (!state) return;
    const prevH = state.contentH;
    const prevTop = state.top ?? 0;
    state.contentH = h;
    const maxTop = Math.max(0, h - maxH);
    if (state.active && state.follow) state.top = maxTop;
    else state.top = Math.max(0, Math.min(maxTop, prevTop));
    if (prevH == null || Math.abs(prevH - h) >= 0.5 || Math.abs(state.top - prevTop) >= 0.5) {
      cx?.notify?.();
    }
  }

  // A scroll well only takes the wheel while it still has room that way: at its
  // top or bottom the event passes through to the timeline (or outer well).
  wellWheel(map, id, event, maxH, cx) {
    const state = map.get(id);
    if (!state || !Number.isFinite(state.contentH)) return false;
    const maxTop = Math.max(0, state.contentH - maxH);
    if (maxTop <= 0.5) return false;
    const rawDy = event?.delta?.y ?? 0;
    if (!rawDy) return false;
    const scale = typeof uiScale === "function" ? uiScale() : 1;
    const dy = rawDy / scale;
    const before = state.top ?? 0;
    const next = Math.max(0, Math.min(maxTop, before - dy));
    const moved = Math.abs(next - before) > 0.01;
    if (!moved) {
      if (rawDy < 0 && state.active !== false && before >= maxTop - 0.5) state.follow = true;
      return false;
    }
    state.top = next;
    if (rawDy > 0) state.follow = false;
    else if (state.active !== false && next >= maxTop - 0.5) state.follow = true;
    else state.follow = false;
    cx?.stop_propagation?.();
    cx?.notify?.();
    return true;
  }

  // A soft background→transparent band for a live window's edge. The paint is
  // legal from render; a fake or missing window simply draws nothing.
  paintFade(angle, from, to) {
    const win = globalThis.window;
    if (!win?.paint_path) return null;
    return win.paint_path(FULL_RECT, Background.linear_gradient(angle, from, to));
  }

  pruneScrolls(map, keep) {
    for (const id of map.keys()) {
      if (!keep.has(id)) map.delete(id);
    }
  }

  syncAgentScrolls(rows = this.chatRows()) {
    const groups = new Map();
    const groupIds = new Set();
    const processGroups = rows.map((row) => row.processGroup).filter(Boolean);
    for (const row of [...rows.filter((row) => row.kind === "group"), ...processGroups]) {
      groupIds.add(row.id);
      const active = row.items.some((it) => it.kind === "thinking" ? it.streaming
        : it.kind === "assistant" ? Boolean(it.streaming)
          : it.kind === "tool" && (it.status === "running" || it.status === "pending"));
      const open = row.agentPhase || (this.groups.get(row.id) ?? defaultOpen(row));
      if (open) groups.set(row.id, active);
    }
    for (const id of this.groupPages.keys()) if (!groupIds.has(id)) this.groupPages.delete(id);
    const steps = new Map();
    const bodies = new Map();
    const processItems = processGroups.flatMap((group) => [...group.items, ...[...group.children.values()].flat()]);
    for (const it of [...this.store.items, ...processItems]) {
      if (it.kind !== "tool") continue;
      if (it.detail?.type === "agent") {
        if (this.expanded.has(`kids:${it.id}`)) {
          steps.set(it.id, it.status === "running" || it.status === "pending");
        }
      } else if (this.toolBodyScrolls && this.expanded.has(it.id)) {
        bodies.set(it.id, false);
      }
    }
    const syncMap = (map, targets) => {
      for (const [id, active] of targets) {
        const existing = map.get(id);
        if (!existing) {
          map.set(id, { top: 0, contentH: null, follow: active, active });
        } else {
          if (existing.active && !active) existing.follow = false;
          existing.active = active;
        }
      }
      this.pruneScrolls(map, targets);
    };
    syncMap(this.groupScrolls, groups);
    syncMap(this.agentStepsScrolls, steps);
    if (this.toolBodyScrolls) syncMap(this.toolBodyScrolls, bodies);
  }

  // The one column everything shares: centered, with a quiet gutter for its width handles.
  column(el) {
    return div().w_full().flex().justify_center().child(el.w_full().max_w(this.columnMax()).px(this.pad()));
  }

  // The widths the chat was laid out at, newest last (the E2E counts a split's reflows).
  sized(w) {
    (this.widths ??= []).push(Math.round(w));
    if (this.widths.length > 16) this.widths.shift();
    this.debug.mark();
  }

  // Layout px: the width as reported, at the zoom now (a zoom change needn't re-report it).
  get width() {
    return this.widthPt / uiScale();
  }

  pad() {
    return this.width && this.width < 600 ? 12 : 24;
  }

  colW() {
    return Math.max(0, this.columnMax() - 2 * this.pad());
  }

  // quartz-chat-width-ui
  columnMax() {
    const saved = shared(COL_WIDTH_KEY);
    const chosen = Number.isFinite(this.columnWidthPreview) ? this.columnWidthPreview
      : Number.isFinite(saved) && saved >= COL_WIDTH_MIN ? saved : COL_MAX;
    const pane = this.width || (COL_MAX + 2 * COL_WIDTH_HANDLE);
    return Math.max(0, Math.min(chosen, pane - COL_WIDTH_HANDLE));
  }

  columnWidthHandle(side, t) {
    const pane = this.width || (COL_MAX + 2 * COL_WIDTH_HANDLE);
    const width = COL_WIDTH_HANDLE;
    const pad = this.pad();
    if (pane < 2 * pad) return null;
    const inset = Math.max(0, (pane - this.columnMax()) / 2 + pad - width);
    const active = this.columnWidthHover === side || this.columnWidthDrag?.side === side;
    let lane = div().absolute().top(0).bottom(0).my_auto().w(width).h(40).flex().items_center().justify_center();
    lane = side === "left" ? lane.left(inset) : lane.right(inset);
    const target = div().id(`chat-width-${side}`).w(width).h(40).flex().items_center().justify_center().cursor_col_resize()
      .on_mouse_down("left", (event, cx) => this.startColumnWidthDrag(side, event, cx))
      .on_hover((hovered, cx) => {
        if (hovered && this.columnWidthHover !== side) { this.columnWidthHover = side; cx.notify(); }
        else if (!hovered && this.columnWidthHover === side) { this.columnWidthHover = null; cx.notify(); }
      })
      .child(div().w(1).h(28).rounded(1).bg(alpha(t.muted, active ? 0.55 : 0.18)));
    return lane.child(target);
  }

  columnWidthHandles(t) {
    return [this.columnWidthHandle("left", t), this.columnWidthHandle("right", t)].filter(Boolean);
  }

  startColumnWidthDrag(side, event, cx) {
    this.columnWidthDrag = { side, startX: event.position.x, startWidth: this.columnMax() };
    this.columnWidthPreview = this.columnWidthDrag.startWidth;
    cx.notify();
  }

  moveColumnWidthDrag(event, cx) {
    const drag = this.columnWidthDrag;
    if (!drag) return;
    if (event.pressed_button !== "left") return this.endColumnWidthDrag(cx);
    const pane = this.width || (COL_MAX + 2 * COL_WIDTH_HANDLE);
    const max = Math.max(0, pane - COL_WIDTH_HANDLE);
    const min = Math.min(COL_WIDTH_MIN, max);
    const delta = (event.position.x - drag.startX) / uiScale();
    const direction = drag.side === "left" ? -2 : 2;
    const next = Math.round(Math.max(min, Math.min(max, drag.startWidth + direction * delta)));
    if (next !== this.columnWidthPreview) { this.columnWidthPreview = next; cx.notify(); }
  }

  endColumnWidthDrag(cx) {
    const drag = this.columnWidthDrag;
    if (!drag) return;
    const width = this.columnMax();
    if (width !== drag.startWidth) setShared(COL_WIDTH_KEY, width);
    this.columnWidthDrag = null;
    this.columnWidthPreview = null;
    cx.notify();
  }

  ctx(t) {
    return {
      t, mono: monoFont(), expanded: this.expanded, full: this.full, cwd: this.cwd, colW: this.colW(), now: Date.now(),
      provider: this.providerId(), providerLabel: this.providerLabel(), userName: this.userName(),
      asyncQuestion: (id) => this.asyncQuestions?.get(id) ?? null,
      answerAsyncQuestion: (id, answers, cx) => this.answerAsyncQuestion(id, answers, cx),
      codeBg: t.background, line: alpha(t.border, 0.7), hover: this.hover, activity: this.activity(),
      codeView: (key) => this.codeViews.get(key)?.entity ?? null,
      toggle: (id, cx) => this.toggle(id, cx), more: (id, cx) => this.more(id, cx),
      copy: (id, text, cx) => this.copy(id, text, cx), copied: (id) => this.copiedAt.has(id),
      enlarge: (p, size, cx) => this.enlarge(p, size, cx), svgSize: (p) => this.svgSize(p), traceThumb: (p, w, h) => this.thumbsSeen?.add(p, w, h),
      openFile: (p, line, cx) => this.openFile(p, line, cx), openLink: (url, cx) => this.followMarkdownLink(url, cx), editResend: (it, cx) => this.editResend(it, cx),
      canRewindItem: (it) => this.canRewindItem(it), rewindItem: (it, cx) => this.openRewindForItem(it, cx),
      editResendRun: (run, cx) => this.editResendRun(run, cx),
      setHover: (id, on, cx) => this.setHover(id, on, cx), svgHover: this.svgHover ?? null,
      setSvgHover: (key, on, cx) => this.setSvgHover(key, on, cx), groupOpen: (id) => this.groups.get(id),
      groupHovered: (id) => this.hoveredGroup === id, setGroupHover: (id, on, cx) => this.setGroupHover(id, on, cx),
      groupPage: (id) => this.groupPages.get(id), setGroupPage: (id, page, count, cx) => this.setGroupPage(id, page, count, cx),
      fade: (angle, from, to) => this.paintFade(angle, from, to),
      // A Group Chat's Member Turns read the same rows: their "session" is the
      // Group Member, and every control acts on that member alone.
      stopDelegation: (id, cx) => (this.groupMode
        ? this.stopMember(this.group?.memberOfTurn(id)?.id ?? id, cx)
        : this.stopDelegation(id, cx)),
      closeDelegation: (id, cx) => (this.groupMode ? this.closeMember(id, cx) : this.closeDelegation(id, cx)),
      answerDelegation: (id, choice, cx) => (this.groupMode ? this.answerMember(id, choice, cx) : this.answerDelegation(id, choice, cx)),
      delegationSession: (id) => (this.groupMode ? this.group?.sessionState(id) ?? null : this.delegationSession(id)),
      peekDelegation: (id, cx) => (this.groupMode ? this.peekMember(id, cx) : this.peekDelegation(id, cx)),
      reopenDelegation: (id, cx) => (this.groupMode ? this.reopenMember(id, cx) : this.reopenDelegation(id, cx)),
      jumpToTurn: (rowId, cx) => this.jumpToTurn(rowId, cx),
      promoteDelegation: (id, cx) => (this.groupMode ? this.promoteMember(id, cx) : this.promoteDelegation(id, cx)),
      // No Quote Chips in a Group Chat (spec #34 2A): the actions do not exist.
      groupMode: this.groupMode,
      quoteReply: this.groupMode ? null : (it, cx) => this.quoteReply(it, cx), quoteDelegation: this.groupMode ? null : (run, cx) => this.quoteDelegation(run, cx),
      groupAnim: (id) => this.groupAnims.get(id) ?? null, groupMeasured: (id, h, cx) => this.groupMeasured(id, h, cx),
      groupWell: (id) => this.wellState(this.groupScrolls, id),
      groupWellMeasured: (id, pt, maxH, cx) => this.wellMeasured(this.groupScrolls, id, pt, maxH, cx, { onGroup: id }),
      groupWheel: (id, event, maxH, cx) => this.wellWheel(this.groupScrolls, id, event, maxH, cx),
      agentStepsWell: (id) => this.wellState(this.agentStepsScrolls, id),
      agentStepsMeasured: (id, pt, maxH, cx) => this.wellMeasured(this.agentStepsScrolls, id, pt, maxH, cx),
      agentStepsWheel: (id, event, maxH, cx) => this.wellWheel(this.agentStepsScrolls, id, event, maxH, cx),
      toolBodyWell: (id) => this.wellState(this.toolBodyScrolls, id),
      toolBodyMeasured: (id, pt, maxH, cx) => this.wellMeasured(this.toolBodyScrolls, id, pt, maxH, cx),
      toolBodyWheel: (id, event, maxH, cx) => this.wellWheel(this.toolBodyScrolls, id, event, maxH, cx),
      modelName: (m) => this.modelName(m), showCost: this.caps()?.cost !== false,
      children: this.children, color: (fg) => (fg?.startsWith("#") ? fg : theme()[fg] ?? null),
    };
  }

  modelName(m) {
    const s = this.store.state.model;
    if (s && (`${s.provider}/${s.id}` === m || s.id === m)) return s.name || s.id;
    // An alias resolved by the agent ("haiku" → "claude-haiku-5-5"): the current model's name.
    if (s?.id && s.name && String(m).toLowerCase().includes(String(s.id).toLowerCase())) return s.name;
    const known = this.modelNames?.get(m);
    return known ?? String(m).split("/").pop();
  }

  render(cx) {
    if (this.viewer) return this.viewer.render(cx);
    if (this.termbar) return this.termbar.render(cx);
    // The host's hidden pane took the focus (agent.focus, the agents list, cmd-]): a
    // focus change re-renders, so give it back now, not on the next tick.
    const fp = focused()?.pane;
    if (fp && fp === this.hide?.pane && !this.handoff) cx.spawn(async (cx) => { await cx.sleep(1); if (this.redirectFocus(cx)) { this.redirectsFromRender = (this.redirectsFromRender ?? 0) + 1; this.debug.mark(); cx.notify(); } });
    let el;
    try {
      el = this.renderChat(cx);
    } catch (e) {
      // A render that throws keeps the last frame: say why in the dump (and on screen).
      this.renderError = `${message(e)} ${String(e?.stack ?? "").split("\n").slice(0, 4).join(" | ")}`;
      this.debug.mark();
      return div().p(16).text_color(theme().ansi1).child(`render failed: ${this.renderError}`);
    }
    this.renderError = null;
    return el;
  }

  renderChat(cx) {
    this.renders = (this.renders ?? 0) + 1;
    const t = theme();
    const s = this.store.state;
    const rows = (this.rows = this.chatRows());
    if (this.chatFind.open) this.refreshChatFind(rows, cx);
    this.children = rows.children;
    const c = this.ctx(t);
    const activeFind = this.chatFind.open ? this.chatFind.matches[this.chatFind.at] ?? null : null;
    const timelineRows = activeFind ? space(projectFindRows(rows, this.children, activeFind)) : rows;
    const findBar = this.chatFind.open ? this.chatFindBar(t) : null;
    const empty = this.isEmpty();
    const banner = this.banner(t);
    const widgets = s.capabilities?.extensionUi === false ? [] : s.widgets;
    const above = widgets.filter((w) => w.placement !== "belowEditor");
    const below = widgets.filter((w) => w.placement === "belowEditor");
    // The open menu or picker: an overlay above the composer (a Popup anchored to it,
    // painted over the timeline), never in the flow.
    const menu = this.picker ? this.picker.view(t, (a, cx) => this.action(a, cx), { onOutside: (cx) => this.outside(cx), width: this.colW() })
      : menuView(this.composer.menu, t, { onPick: (i, cx) => this.pickMenu(i, cx), onWheel: (dy, cx) => this.wheel(dy, cx),
        onOutside: (cx) => this.outside(cx), keys: (name) => this.slashKey(name) });
    // A Group Chat draws everything as if nothing runs: its right-hand button
    // stays Send, and its footer is the roster, not the Primary Agent's chips.
    const working = this.groupMode ? false : this.store.working();
    const footer = this.groupMode ? groupFooter(this, t, { width: this.colW() - 50 }) : footerControls(this, t, { width: this.colW() - 50 });
    const keyName = (a, plain) => (chordOf(a) === "enter" ? plain : keyHint(a));
    const sendKey = keyName("steer", "Enter");
    const followKey = keyName("followUp", null);
    const queue = this.composerQueueState();
    const queueBusy = queue.busy || queue.waiting || queue.active;
    const pausedForStop = queue.paused?.status === "stopped";
    const queueHasPending = queue.hasPending && !pausedForStop;
    const queueHasWork = queueBusy || queueHasPending;
    const enterAction = queueHasWork ? "queues" : "sends";
    const groupHint = this.composer.focused && !this.composer.value
      ? [sendKey && `${sendKey} sends to the @member`, "⌥↩ after this turn", "@ a Group Member", "/ commands in Peek", "Esc closes"].filter(Boolean).join(" · ")
      : this.composer.delegationTarget() ? [sendKey && `${sendKey} ${enterAction}`, followKey && `${followKey} follows up`, "Esc closes the menu"].filter(Boolean).join(" · ") : "Enter opens @Group Members";
    const hintText = this.groupMode ? groupHint : (s.dialog ? (s.dialog.method === "permission" ? "Answer above · Esc denies" : "Answer above · Esc cancels") : working
      ? [sendKey && `${sendKey} ${enterAction}`, followKey && `${followKey} after this run`, "Esc stops"].filter(Boolean).join(" · ")
      : this.composer.focused && !this.composer.value ? [sendKey && `${sendKey} ${enterAction}`, "Shift+Enter new line", "/ commands", "@ tasks / files", this.peekMode && "Esc closes"].filter(Boolean).join(" · ") : null);
    const canSendNow = queue.busy && !queue.waiting && !queue.paused && queue.canSteer
      && (!queue.active || queue.active.phase === "running");
    const showSendNow = canSendNow || (queue.hasPending && !queue.paused && !queue.waiting);
    const sendNowLabel = canSendNow ? "Send now" : "Move to front";
    const composer = Popup.new("composer-anchor", this.composer.view(t, {
      ...c, working, footer, action: (a, cx) => this.action(a, cx),
      queueEditId: this.editingSendQueue?.id ?? null,
      cancelQueueEdit: (cx) => this.cancelSendQueueEdit(cx),
      queueBusy,
      queueHasPending,
      showSendNow,
      sendNowLabel,
      sendNow: (cx) => this.send(cx, "auto", { sendNow: true }),
      restoreRecovery: (id, cx) => this.restoreDelegationRecovery(id, cx),
      dismissRecovery: (id, cx) => this.dismissDelegationRecovery(id, cx),
    }))
      .anchor("bottom_left").w_full()
      .when(Boolean(menu), (e) => e.content(div().when(!this.picker?.isCompactMenu, (w) => w.w(this.colW())).pb(8).child(menu)));
    // Its height is in the dump: an open menu must not change it (an overlay, not the flow).
    const bottom = v_flex().id("chat-bottom").w_full().gap(8)
      .on_size_change((sz, cx) => { if (sz.height !== this.bottomH) { this.bottomH = sz.height; this.debug.mark(); } })
      .when(Boolean(s.dialog), (e) => e.child(this.dialog.view(s.dialog, s.dialogsPending, t, (k, v, cx) => this.answer(k, v, cx), c)))
      .children([widgetTray(this, above, t), queueChips(this, s, t), planStrip(this, s, t)].filter(Boolean))
      .child(composer)
      .children([widgetTray(this, below, t)].filter(Boolean))
      // The hint line, and the branch at its right end.
      .child(h_flex().h(16).px(6).gap(10).items_center()
        .child(div().flex_1().min_w(0).text_size(11).truncate().text_color(t.dim).child(hintText ?? ""))
        .children([branchChip(this, t, { width: this.colW() })].filter(Boolean)));
    let root = v_flex().id("herdr-chat").key_context("HerdrChat").size_full().min_h(0).relative().bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change((sz, cx) => { if (Math.abs(sz.width - this.widthPt) > 0.5) { this.widthPt = sz.width; this.sized(this.width); cx.notify(); } })
      .on_window_mouse_move((e, cx) => this.moveColumnWidthDrag(e, cx))
      .on_window_mouse_up("left", (_e, cx) => this.endColumnWidthDrag(cx))
      .on_drop((e, cx) => this.drop(e.paths ?? [], cx))
      .children(this.sub ? [this.subBar(t)] : [])
      .children(banner ? [div().flex_none().pt(10).child(this.column(div().child(banner)))] : []);
    for (const a of Object.keys(SHORTCUTS)) root = root.on_action(actionName(a), (_e, cx) => this.shortcut(a, cx));

    if (empty) {
      // A Group Chat's empty state names the Group Chat and where it runs; a
      // Primary Chat's names its agent.
      const groupHead = this.groupMode
        ? v_flex().items_center().gap(6).pb(20)
          .child(h_flex().id("group-title").gap(10).items_center().text_color(t.foreground).rounded(8).px(6).py(2)
            .child(icon("bot", 26)).child(div().text_size(28).font_semibold().child(this.groupTitleText())))
          .child(div().text_size(12.5).text_color(t.dim).child((groupEmptyStateText({ cwd: this.cwd, members: this.group?.members() ?? [] }) ?? "").replace(/^Group Chat · /, "")))
        : emptyState(this, t);
      // Startup notices (an extension's warning) don't end the empty state: they show under it.
      const notes = rows.filter((r) => r.kind === "item" && r.item.kind === "notice").slice(-3);
      const notices = v_flex().gap(2).children(notes.map((r) => row(r, c)));
      const emptyBody = v_flex().gap(18).child(groupHead).child(bottom)
        .when(notes.length > 0, (e) => e.child(notices));
      const emptyView = v_flex().flex_1().min_h(0).justify_center().pb(40).child(this.column(emptyBody));
      const overlay = this.toastOverlay(t);
      const content = div().relative().flex_1().min_h(0).flex().flex_col()
        .child(emptyView)
        .when(Boolean(overlay), (e) => e.child(overlay));
      let emptyRoot = root.child(content).children(this.columnWidthHandles(t));
      if (findBar) emptyRoot = emptyRoot.child(findBar);
      return this.hud(emptyRoot);
    }
    const projectionContext = activeFind ? { ...c, expanded: new Set([...this.expanded].filter((key) => !key.startsWith("kids:"))) } : c;
    this.positionChatFind(timelineRows);
    const flash = this.jumpFlash?.rowId ?? null;
    const timeline = this.timeline.view(timelineRows, (r) => {
      let content = row(r, r.findDepth == null ? c : projectionContext);
      if (r.findDepth > 0) content = div().pl(12 * r.findDepth).pr(8).child(content);
      // The turn a jump landed on: a soft band behind it for a moment.
      if (flash && r.id === flash) content = div().rounded(8).bg(alpha(t.accent, 0.14)).child(content);
      return this.column(content);
    }, {
      onNearTop: () => this.wantOlder(),
      thumb: alpha(t.muted, 0.35),
    });
    // Laid out above, so a turn that arrived while the person reads up is
    // measured at its real position: the pill never moves the timeline.
    const jump = this.updateJump();
    const timelineFrame = div().relative().flex_1().min_h(0).flex().flex_col()
      .child(timeline)
      // Scrolled up: a band of background at the bottom edge, so ↓ Latest sits on it, never on text.
      .when(!this.timeline.sticky, (e) => e.child(div().absolute().bottom(0).left(0).right(0).h(16).bg(alpha(t.background, 0.92))));
    const latest = h_flex().id("latest").h(26).px(11).gap(6).items_center()
      .rounded(13).bg(t.popover).border_1().border_color(t.input).text_size(12).text_color(t.foreground).cursor_pointer().shadow_md()
      .hover((x) => x.bg(t.hover)).on_click((_e, cx) => this.control("latest", cx))
      .child(icon("arrow-down", 12)).child("Latest");
    const latestOverlay = div().absolute().top(-14).left(0).right(0).flex().justify_center().child(latest);
    // Scrolled up, a turn that needs the person says so here, centered above the
    // Composer: a pending approval first, then a failure, then a finished reply.
    const jumpColor = jump?.kind === "blocked" ? t.blocked : jump?.kind === "error" ? t.ansi1 : t.accent;
    const jumpPill = jump ? h_flex().id("chat-jump-pill").h(26).px(11).gap(6).items_center()
      .rounded(13).bg(t.popover).border_1().border_color(alpha(jumpColor, 0.45)).shadow_md()
      .text_size(11.5).text_color(jumpColor).cursor_pointer().hover((x) => x.bg(t.hover))
      .tooltip("Jump to the turn waiting off screen")
      .on_click((_e, cx) => this.jumpToTurn(jump.rowId, cx))
      .child(icon("arrow-up", 12)).child(jumpLabel(jump)) : null;
    const bottomFrame = div().relative().flex_none().pt(20).pb(6).child(this.column(bottom))
      .when(!this.timeline.sticky, (e) => e.child(latestOverlay));
    const overlay = this.toastOverlay(t);
    const content = div().relative().flex_1().min_h(0).flex().flex_col()
      .child(timelineFrame)
      .when(Boolean(jumpPill), (e) => e.child(h_flex().id("chat-jump-bar").w_full().pb(6).flex().justify_center().child(jumpPill)))
      .child(bottomFrame)
      .when(Boolean(overlay), (e) => e.child(overlay));
    let chatRoot = root.child(content).children(this.columnWidthHandles(t));
    if (findBar) chatRoot = chatRoot.child(findBar);
    return this.hud(chatRoot);
  }

  // The in-pane floating toast stack (toast.js), anchored inside the relative
  // content wrapper below the Peek header bar and any top banner.
  toastOverlay(t) {
    return toastStack(this.toasts, t, {
      width: this.width,
      findOpen: Boolean(this.chatFind?.open),
      onChange: () => this.debug?.mark(),
    });
  }

  // The FPS HUD (debug/fps): on top of the chat, last child of the root.
  hud(el) {
    return this.debug?.fps ? el.relative().child(fps_monitor()) : el;
  }

  // From render: only notice; tick() fetches.
  wantOlder() {
    if (this.store.hasOlder && !this.loadingOlder && this.store.items.length) this.olderWanted = true;
  }

  fetchOlder(cx) {
    this.olderWanted = false;
    this.loadingOlder = true;
    const before = this.store.items[0]?.id;
    cx.spawn(async (cx) => {
      try {
        const d = await this.req("history", { before, limit: 100 }, cx);
        const older = d?.items ?? [];
        this.timeline.prepended();
        this.store.prepend(older, d?.hasOlder);
      } catch (e) {
        this.flash(`history: ${message(e)}`, cx, { level: "error" });
      } finally {
        this.loadingOlder = false;
        this.debug.mark();
        cx.notify();
      }
    });
  }
}

// The open picker in the debug dump: its first 12 rows.
function pickerDump(pk) {
  const items = pk.items();
  const top = items.slice(0, 12);
  const sections = pk.sections?.() ?? [];
  return {
    kind: pk.kind, sel: pk.sel, top: pk.top ?? 0, count: items.length, hint: pk.hint,
    items: top.map((x) => x.value), labels: top.map((x) => x.label), metas: top.map((x) => x.meta ?? null),
    scope: pk.scopes?.index ?? null, scopeLabels: pk.scopes?.labels ?? null, loading: pk.loading, stale: pk.stale, progress: pk.progress,
    ...(pk.isCompactMenu ? { pane: pk.getSubPane?.()?.id ?? "root" } : {}),
    ...(sections.length ? { sections: sections.map((sec) => ({ id: sec.id, selected: sec.options?.find((opt) => opt.selected)?.value ?? null })) } : {}),
  };
}

// A message on one line, for a picker row.
function oneLine(text) {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > 140 ? t.slice(0, 139).trimEnd() + "…" : t;
}

// A message another agent sent (cards.js draws it as a report card): an
// `hc send` report (source external, or queued as a steer first) with its sender.
function isReport(it) {
  return Boolean(it.from ?? unwrapHc(it.text).from);
}

// An argv with its program replaced (settings `<agent>.tui`), keeping an
// `env K=V…` prefix (Pi's hand-off: `env HERDR_CHAT_HANDOFF=… pi --session <f>`).
function withProgram(argv, prog) {
  let i = 0;
  if (/(^|\/)env$/.test(argv[0] ?? "")) {
    i = 1;
    while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i])) i++;
  }
  return [...argv.slice(0, i), ...prog, ...argv.slice(i + 1)];
}

// Per-key choices that outlive the chat: statuses hidden from the footer,
// widgets left open (localStorage, per mod copy).
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem("herdr-chat.prefs") ?? "{}");
    return {
      hiddenStatuses: Array.isArray(p.hiddenStatuses) ? p.hiddenStatuses : [],
      widgetsOpen: p.widgetsOpen ?? {},
      favoriteModels: normalizeFavorites(p.favoriteModels),
    };
  } catch {
    return { hiddenStatuses: [], widgetsOpen: {}, favoriteModels: [] };
  }
}

function savePrefs(p) {
  try {
    localStorage.setItem("herdr-chat.prefs", JSON.stringify(p));
  } catch {}
}
