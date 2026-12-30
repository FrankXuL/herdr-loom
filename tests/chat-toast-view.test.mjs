import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
const toastSource = await readFile(new URL("../mods/chat/toast.js", import.meta.url), "utf8");

class FakeElement {
  constructor(kind = "element") {
    this._isFake = true;
    this.kind = kind;
    this.nodes = [];
    this.props = {};
    this.methods = [];
    this.parent = null;
    this.idValue = null;
    this.clickHandler = null;
    this.hoverHandler = null;
    this.sizeChangeHandler = null;
    this.keyHandler = null;
    this.iconName = null;
    this.iconSize = null;
    this.spinnerSize = null;
    this.spinnerColor = null;
    return new Proxy(this, {
      get(target, property, receiver) {
        if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
        if (typeof property !== "string" || property === "then" || property === "toJSON") return undefined;
        return (...args) => {
          target.methods.push([property, ...args]);
          switch (property) {
            case "id": target.idValue = args[0]; return receiver;
            case "child": {
              const value = args[0];
              if (value && typeof value === "object" && value._isFake) value.parent = receiver;
              target.nodes.push(value);
              return receiver;
            }
            case "children": {
              for (const value of args[0] ?? []) {
                if (value && typeof value === "object" && value._isFake) value.parent = receiver;
                target.nodes.push(value);
              }
              return receiver;
            }
            case "when": {
              const [condition, render] = args;
              if (!condition) return receiver;
              return render(receiver) ?? receiver;
            }
            case "on_click": target.clickHandler = args[0]; target.props[property] = args; return receiver;
            case "on_hover": target.hoverHandler = args[0]; target.props[property] = args; return receiver;
            case "on_size_change": target.sizeChangeHandler = args[0]; target.props[property] = args; return receiver;
            case "on_key_down": target.keyHandler = args[0]; target.props[property] = args; return receiver;
            default: target.props[property] = args; return receiver;
          }
        };
      },
    });
  }
}

const div = () => new FakeElement("div");
const v_flex = () => new FakeElement("v_flex");
const h_flex = () => new FakeElement("h_flex");
const icon = (name, size) => {
  const el = new FakeElement("icon");
  el.iconName = name;
  el.iconSize = size;
  return el;
};
const spinner = (size, color) => {
  const el = new FakeElement("spinner");
  el.spinnerSize = size;
  el.spinnerColor = color ?? null;
  return el;
};
const alpha = (color, amount) => `${color}@${amount}`;

const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

const toastBindings = { div, v_flex, h_flex, alpha, icon, spinner };
const { Toasts, toastStack } = new Function(
  ...Object.keys(toastBindings),
  `${moduleBody(toastSource)}\nreturn { Toasts, toastStack };`,
)(...Object.values(toastBindings));

const classSource = mainSource.slice(
  mainSource.indexOf("export default class HerdrChat extends View {"),
  mainSource.indexOf("\n}\n\n// The open picker in the debug dump"),
).replace("export default", "") + "\n}";

let currentNow = 1000;

const theme = {
  background: "background",
  foreground: "foreground",
  popover: "popover",
  muted: "muted",
  dim: "dim",
  hover: "hover",
  border: "border",
  input: "input",
  accent: "accent",
  ansi1: "red",
  ansi2: "green",
  blocked: "amber",
  solid: "solid",
  solid_foreground: "solid-fg",
};

function loadChatClass() {
  const bindings = {
    View: class {},
    div,
    v_flex,
    h_flex,
    Popup: { new: () => new FakeElement("popup") },
    alpha,
    icon,
    spinner,
    Toasts,
    toastStack,
    theme: () => theme,
    projectFindRows: (rows) => rows,
    space: (rows) => rows,
    menuView: () => null,
    groupFooter: () => new FakeElement("group-footer"),
    footerControls: () => new FakeElement("footer-controls"),
    chordOf: (action) => action === "steer" ? "enter" : "alt-enter",
    keyHint: (action) => action === "followUp" ? "⌥↩" : action,
    widgetTray: () => null,
    queueChips: () => null,
    planStrip: () => null,
    branchChip: () => {
      const el = new FakeElement("branch");
      el.id("branch");
      return el;
    },
    row: () => new FakeElement("row"),
    emptyState: () => new FakeElement("empty-state"),
    groupEmptyStateText: () => "Group Chat · /work",
    SHORTCUTS: {},
    actionName: (action) => action,
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [currentNow])); }
      static now() { return currentNow; }
    },
    panes: () => [],
    focused: () => null,
    terminals: () => [],
    run: () => {},
    props: () => ({}),
    buildRows: () => {
      const rows = [];
      rows.children = new Map();
      return rows;
    },
    defaultOpen: () => false,
    groupCards: () => [],
    planProgress: () => ({}),
    cardLive: () => [],
    skillsOf: () => [],
    delegationRunDump: () => ({}),
    queueLabels: () => [],
    pickerDump: () => ({}),
    agents: () => [],
    appWindow: () => ({ active: true }),
    spaces: () => [],
    isReport: () => false,
    uiScale: () => 1,
    settings: () => ({}),
    shortcuts: () => null,
    keyErrors: [],
    homeRel: () => null,
    appHome: () => "/app",
  };
  const keys = Object.keys(bindings);
  return new Function(...keys, `${classSource}\nreturn HerdrChat;`)(...keys.map((key) => bindings[key]));
}

const ChatClass = loadChatClass();

function makeView({
  groupMode = false,
  peek = false,
  empty = false,
  widthPt = 0,
  toasts = null,
  sub = null,
} = {}) {
  const view = Object.create(ChatClass.prototype);
  Object.assign(view, {
    chat: "c-test",
    cwd: "/work",
    renders: 0,
    provider: "codex",
    groupMode,
    peekMode: peek,
    sub: sub ?? (peek ? { id: "s-1" } : null),
    widthPt,
    bottomH: 100,
    toasts: toasts ?? new Toasts({ now: () => currentNow }),
    autonomous: null,
    delegation: null,
    handoff: null,
    editorTerm: null,
    picker: null,
    place: null,
    hide: null,
    confirmed: null,
    confirmClose: null,
    rewindBlocked: null,
    chatFind: { open: false, input: null, matches: [], at: -1, pending: null },
    store: {
      loaded: true,
      seq: 0,
      snapshots: [],
      hasOlder: false,
      held: null,
      items: [],
      working: () => false,
      state: {
        provider: "codex",
        capabilities: {},
        phase: "idle",
        error: null,
        dialog: null,
        queue: null,
        plan: null,
        model: null,
        permissionMode: null,
        thinking: null,
        sessionFile: null,
        sessionName: null,
        usage: null,
        handoff: null,
        conflict: null,
        statuses: [],
        widgets: [],
        commands: [],
      },
    },
    composer: {
      menu: null,
      focused: true,
      value: "",
      chips: [],
      quotes: [],
      recoveries: [],
      cursor: 0,
      history: null,
      tokens: () => [],
      message: () => "",
      context: () => null,
      delegationTarget: () => null,
      view: () => new FakeElement("composer"),
    },
    dialog: { view: () => new FakeElement("dialog") },
    timeline: {
      sticky: true,
      top: 0,
      viewH: 0,
      rowsAt: () => [],
      shown: [],
      heightsSeen: null,
      view: () => new FakeElement("timeline"),
    },
    group: { roster: () => [], runs: () => [], members: () => [] },
    debug: { mark() { this.marks = (this.marks ?? 0) + 1; }, fps: false, marks: 0 },
    prefs: { hiddenStatuses: [], widgetsOpen: false },
    updater: { dump: () => ({}) },
    conn: {
      status: "idle", error: null, connects: 0, autoStart: false, link: null, provider: null, welcome: null,
      hostTerminal: () => null,
    },
    keysReady: false,
    expanded: [],
    full: new Map(),
    groups: new Map(),
    codeSel: new Map(),
    svgSizes: new Map(),
    ops: [],
    logLines: [],
    widths: [],
    jumpState: { arrived: new Set() },
    copiedAt: new Map(),
    sweepOrphans() {},
    refreshGroupBranch() {},
    syncGroupMemberOwners() {},
    publishGroupContext() {},
    publishContext() {},
    keepPin() {},
    keepHostHidden() {},
    applyZoom() {},
    registerPromotedTab() {},
    healHost: () => false,
    updateTick: () => false,
    redirectFocus: () => false,
    clockTick: () => false,
    findPlace: () => true,
    syncGroupTitle: () => false,
    publishGroups: () => false,
    ctx: () => ({}),
    chatRows: () => {
      const rows = [];
      rows.children = new Map();
      return rows;
    },
    refreshChatFind() {},
    isEmpty: () => empty,
    banner: () => null,
    subBar: () => {
      const el = new FakeElement("sub-bar");
      el.id("sub-bar");
      return el;
    },
    colW: () => 800,
    composerQueueState: () => ({ busy: false, waiting: false, active: null, paused: null, hasPending: false, canSteer: false }),
    column: (el) => {
      const wrapper = new FakeElement("column");
      wrapper.child(el);
      return wrapper;
    },
    updateJump: () => null,
    positionChatFind() {},
    columnWidthHandles: () => [],
    groupTitleText: () => "Group Chat",
    displayName: () => "Test Chat",
    providerName: () => "Codex",
    hostPane: () => null,
    myPane: () => null,
    visibleStatuses: () => [],
    activity: () => null,
    timelineItems: () => [],
    timelineRuns: () => [],
  });
  return view;
}

const walk = (node, out = []) => {
  if (!node || typeof node !== "object") return out;
  out.push(node);
  for (const child of node.nodes ?? []) walk(child, out);
  return out;
};
const byId = (root, id) => walk(root).find((node) => node.idValue === id);
const textIn = (node) => typeof node === "string" ? node : (node?.nodes ?? []).map(textIn).join("");
const ancestors = (node) => {
  const chain = [];
  let current = node?.parent ?? null;
  while (current) {
    chain.push(current);
    current = current.parent ?? null;
  }
  return chain;
};
const directChildOf = (root, node) => {
  let current = node;
  while (current?.parent && current.parent !== root) current = current.parent;
  return current?.parent === root ? current : null;
};
const cxStub = () => ({ notifies: 0, notify() { this.notifies++; }, write_to_clipboard() {} });

test("flash remains backward-compatible, defaults to warning, accepts semantic options, and clears on empty text", () => {
  currentNow = 1000;
  const view = makeView();
  const cx = cxStub();

  view.flash("Saved the draft", cx);
  assert.equal(view.toasts.items.length, 1);
  assert.equal(view.toasts.items[0].text, "Saved the draft");
  assert.equal(view.toasts.items[0].level, "warning", "unmigrated callers default to warning");
  assert.equal(cx.notifies, 1);
  assert.ok(view.debug.marks > 0, "flash marks the debug view dirty");

  view.flash("Copied the last answer", cx, { level: "success", key: "copy" });
  assert.equal(view.toasts.items.length, 2);
  assert.equal(view.toasts.items[0].text, "Copied the last answer");
  assert.equal(view.toasts.items[0].level, "success");
  assert.equal(view.toasts.items[0].key, "copy");
  assert.equal(cx.notifies, 2);

  view.flash("", cx);
  assert.equal(view.toasts.items.length, 0, "an empty flash clears the stack as before");
  assert.equal(cx.notifies, 3);
});

test("dismissing a rendered toast marks the view dirty through onChange", () => {
  currentNow = 1000;
  const view = makeView({ empty: false });
  view.flash("Dismiss me", null, { level: "info" });
  const before = view.debug.marks;
  const root = view.renderChat(cxStub());
  const item = view.toasts.items[0];
  const close = byId(root, `chat-toast-close-${item.id}`);
  assert.ok(close, "the rendered close button exists");

  close.clickHandler({}, cxStub());
  assert.equal(view.toasts.items.length, 0, "clicking close dismisses the rendered toast");
  assert.ok(view.debug.marks > before, "closing a toast marks the debug view dirty via onChange");
});

test("both Primary Chat tick and Group Chat groupTick advance toast expiry and copy-check resets", () => {
  for (const method of ["tick", "groupTick"]) {
    currentNow = 1000;
    const toasts = new Toasts({ now: () => currentNow });
    const view = makeView({ toasts });
    view.peekMode = true;
    view.sweptAt = currentNow;
    view.groupGitAt = currentNow;
    const cx = cxStub();

    view.flash("Warning message", cx);
    assert.equal(toasts.items.length, 1);
    currentNow = 6999;
    view[method](cx);
    assert.equal(toasts.items.length, 1, `${method} keeps a warning before 6 seconds`);
    currentNow = 7000;
    view[method](cx);
    assert.equal(toasts.items.length, 0, `${method} expires the warning after 6 seconds`);

    view.flash("Critical failure", cx, { level: "error" });
    const error = toasts.items[0];
    assert.ok(toasts.markCopied(error.id));
    assert.equal(toasts.items[0].copiedAt, 7000);
    currentNow = 8499;
    view[method](cx);
    assert.ok(toasts.items[0].copiedAt != null, `${method} keeps the copy check before 1.5 seconds`);
    currentNow = 8500;
    view[method](cx);
    assert.equal(toasts.items[0].copiedAt, null, `${method} clears the copy check after 1.5 seconds`);
    assert.equal(toasts.items.length, 1, "the persistent error remains after its copy check resets");
  }
});

test("dump().flash and groupDump().flash report the newest active toast text or null", () => {
  currentNow = 1000;
  const toasts = new Toasts({ now: () => currentNow });
  const view = makeView({ toasts });

  assert.equal(view.dump().flash, null);
  assert.equal(view.groupDump().flash, null);

  view.flash("Older message", null);
  view.flash("Newest message", null, { level: "success" });
  assert.equal(view.dump().flash, "Newest message");
  assert.equal(view.groupDump().flash, "Newest message");

  toasts.clear();
  assert.equal(view.dump().flash, null);
  assert.equal(view.groupDump().flash, null);
});

function mountedOverlay(view, cx = cxStub()) {
  const root = view.renderChat(cx);
  const overlay = byId(root, "chat-toasts");
  return { root, overlay };
}

function assertOverlayMounted(root, overlay) {
  assert.ok(root, "the Chat root renders");
  assert.ok(overlay, "the toast overlay mounts");
  assert.equal(root.idValue, "herdr-chat");
  const content = overlay.parent;
  assert.ok(content, "the overlay sits inside a content wrapper");
  assert.ok(content.props.relative, "the content wrapper is relative");
  assert.equal(content.parent, root, "the content wrapper is a direct root child");
  const bottom = byId(root, "chat-bottom");
  assert.ok(bottom, "chat-bottom is still present");
  assert.equal(walk(bottom).includes(overlay), false, "toasts never mount inside chat-bottom");
  return { content, bottom };
}

test("renderChat mounts toasts in a relative content wrapper below the banner in populated Primary Chat", () => {
  currentNow = 1000;
  const view = makeView({ empty: false, widthPt: 800 });
  view.banner = () => {
    const el = new FakeElement("banner");
    el.id("top-banner");
    return el;
  };
  view.flash("Delivered to Codex", null, { level: "success" });
  const cx = cxStub();
  const { root, overlay } = mountedOverlay(view, cx);
  const { content } = assertOverlayMounted(root, overlay);
  const banner = byId(root, "top-banner");
  assert.ok(banner, "the top banner renders");
  const bannerChild = directChildOf(root, banner);
  const contentIndex = root.nodes.indexOf(content);
  const bannerIndex = root.nodes.indexOf(bannerChild);
  assert.ok(bannerIndex >= 0 && contentIndex > bannerIndex, "the content wrapper sits below the top banner");
  assert.equal(overlay.props.top[0], 8);
  assert.equal(overlay.props.right[0], 16);
});

test("renderChat mounts toasts in empty state, Group Chat, and Peek views", () => {
  currentNow = 1000;
  const cases = [
    { name: "empty Primary Chat", options: { empty: true }, text: "Enter sends" },
    { name: "Group Chat", options: { groupMode: true, empty: true }, text: "Enter sends to the @member" },
    { name: "Peek view", options: { peek: true, empty: false }, text: "Esc closes" },
  ];
  for (const entry of cases) {
    const view = makeView(entry.options);
    view.flash(`Notice from ${entry.name}`, null, { level: "info" });
    const { root, overlay } = mountedOverlay(view);
    const { bottom } = assertOverlayMounted(root, overlay);
    assert.ok(textIn(bottom).includes(entry.text), `${entry.name} keeps its static shortcut hint`);
    assert.equal(textIn(bottom).includes(`Notice from ${entry.name}`), false, `${entry.name} keeps toast text out of the hint row`);
  }

  const peek = makeView({ peek: true, empty: false });
  peek.flash("Peek notice", null, { level: "info" });
  const root = peek.renderChat(cxStub());
  const subBar = byId(root, "sub-bar");
  const overlay = byId(root, "chat-toasts");
  assert.ok(subBar, "Peek renders its header bar");
  const content = overlay.parent;
  assert.ok(root.nodes.indexOf(content) > root.nodes.indexOf(subBar), "the toast content wrapper sits below the Peek header bar");
});

test("the bottom hint row stays static while toasts are active and bottomH never changes", () => {
  currentNow = 1000;
  const view = makeView({ empty: false });
  view.flash("An active warning that must not hijack the hints", null, { level: "warning" });
  const first = view.renderChat(cxStub());
  const bottom = byId(first, "chat-bottom");
  const hint = "Enter sends · Shift+Enter new line · / commands · @ tasks / files";
  assert.ok(textIn(bottom).includes(hint), "static Primary Chat shortcuts stay in the hint row");
  assert.equal(textIn(bottom).includes("An active warning"), false, "toast text never replaces the hint row");
  assert.ok(byId(bottom, "branch"), "the branch chip remains at the end of the hint row");

  bottom.sizeChangeHandler({ height: 180 }, cxStub());
  assert.equal(view.bottomH, 180);

  view.flash("Another confirmation", null, { level: "success" });
  const second = view.renderChat(cxStub());
  assert.equal(view.bottomH, 180, "toast activity never changes the measured composer bottom height");
  const secondBottom = byId(second, "chat-bottom");
  assert.equal(textIn(secondBottom).includes("Another confirmation"), false);
  assert.equal(walk(secondBottom).includes(byId(second, "chat-toasts")), false);
});

test("the toast stack shifts down with the find bar open and adapts its width to the pane", () => {
  currentNow = 1000;
  const view = makeView({ empty: false, widthPt: 900 });
  view.chatFindBar = () => {
    const el = new FakeElement("find-bar");
    el.id("chat-find-overlay");
    return el;
  };
  view.flash("A long notice that should wrap cleanly across multiple lines in a narrow split pane", null, { level: "warning" });

  const closed = view.renderChat(cxStub());
  const closedOverlay = byId(closed, "chat-toasts");
  assert.equal(closedOverlay.props.top[0], 8);
  const cardWide = byId(closed, `chat-toast-${view.toasts.items[0].id}`);
  assert.equal(cardWide.props.max_w[0], 360);

  view.chatFind.open = true;
  const open = view.renderChat(cxStub());
  const openOverlay = byId(open, "chat-toasts");
  assert.equal(openOverlay.props.top[0], 56, "the toast stack clears the find bar");
  assert.ok(byId(open, "chat-find-overlay"));

  view.chatFind.open = false;
  view.widthPt = 260;
  const narrow = view.renderChat(cxStub());
  const cardNarrow = byId(narrow, `chat-toast-${view.toasts.items[0].id}`);
  assert.equal(cardNarrow.props.max_w[0], 228, "narrow panes shrink toast cards to fit");
  assert.equal(textIn(cardNarrow).includes(view.toasts.items[0].text), true, "long toast text stays complete");
});
