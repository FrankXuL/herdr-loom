// The workbench's project rail: one row per Herdr Space, on screen beside the tool
// panel, so another project is one click away even with the tool panel collapsed.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, run, spaces, panes, shared, setShared, settings, home, openOverlay } from "herdr";
import { ROOTS } from "./common.js";
import { spaceDotStatus } from "./groups.js";
import { moveSpace, ORDER_KEY, orderedSpaces } from "./order.js";
import { spaceTitle } from "./titles.js";

const DRAG_THRESHOLD_PX = 5;

// The same tints the space switcher uses, so a space keeps its color in both places.
const TINTS = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
// Projects often share a first letter, so each space gets a stable mark by its id:
// different shapes read apart at a glance where two "K" chips would not.
const MARKS = ["tree", "folder-open", "worktree", "history", "diff", "command"];
const pick = (list, seed) => list[[...seed].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % list.length];
const tintOf = (s) => shared("space.colors")?.[s.id] ?? pick(TINTS, s.name);
const markOf = (s) => `mods/ide-explorer/icons/${pick(MARKS, s.id)}.svg`;

function insideBounds(position, bounds) {
  if (!position || !bounds) return false;
  return position.x >= bounds.x && position.x <= bounds.x + bounds.width
    && position.y >= bounds.y && position.y <= bounds.y + bounds.height;
}

export default class Projects extends View {
  init() {
    this.hoverSpace = null;
    this.spacePointer = null;
  }

  beginSpacePointer(spaceId, event, cx) {
    cx.stop_propagation();
    if (!event?.position) return;
    this.spacePointer = {
      spaceId,
      startX: event.position.x,
      startY: event.position.y,
      dragging: false,
      overSpaceId: spaceId,
    };
  }

  moveSpacePointer(event, cx, overSpaceId) {
    const pointer = this.spacePointer;
    if (!pointer) return;
    if (event.pressed_button !== "left") {
      this.cancelSpacePointer(cx);
      return;
    }

    let changed = false;
    if (!pointer.dragging) {
      const zoom = Math.max(0.5, Number(settings()?.zoom) || 1);
      const dx = event.position.x - pointer.startX;
      const dy = event.position.y - pointer.startY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX * zoom) return;
      pointer.dragging = true;
      changed = true;
    }
    if (pointer.overSpaceId !== overSpaceId) {
      pointer.overSpaceId = overSpaceId;
      changed = true;
    }
    if (changed) cx.notify();
  }

  hoverSpaceRow(spaceId, hovered, cx) {
    const nextHover = hovered ? spaceId : this.hoverSpace === spaceId ? null : this.hoverSpace;
    const pointer = this.spacePointer;
    const nextTarget = pointer?.dragging
      ? hovered ? spaceId : pointer.overSpaceId === spaceId ? null : pointer.overSpaceId
      : pointer?.overSpaceId;
    if (nextHover === this.hoverSpace && nextTarget === pointer?.overSpaceId) return;

    this.hoverSpace = nextHover;
    if (pointer?.dragging) pointer.overSpaceId = nextTarget;
    cx.notify();
  }

  windowMouseMove(event, cx) {
    const pointer = this.spacePointer;
    if (!pointer) return;
    if (!spaces().some((space) => space.id === pointer.spaceId)) {
      this.cancelSpacePointer(cx);
      return;
    }
    const overSpaceId = insideBounds(event.position, event.bounds) ? this.hoverSpace : null;
    this.moveSpacePointer(event, cx, overSpaceId);
  }

  windowMouseUp(event, cx) {
    if (this.spacePointer && !insideBounds(event?.position, event?.bounds)) this.cancelSpacePointer(cx);
  }

  finishSpacePointer(spaceId, cx) {
    const pointer = this.spacePointer;
    if (!pointer) return;
    this.spacePointer = null;

    const all = spaces();
    if (pointer.dragging) {
      const ids = orderedSpaces(all, shared(ORDER_KEY)).map((space) => space.id);
      const next = moveSpace(ids, pointer.spaceId, spaceId);
      if (next) setShared(ORDER_KEY, next);
    } else {
      const target = all.find((space) => space.id === spaceId);
      if (target?.id === pointer.spaceId && !target.active) run("space.select", { id: target.id });
    }
    cx.notify();
  }

  cancelSpacePointer(cx) {
    if (!this.spacePointer) return;
    this.spacePointer = null;
    cx.notify();
  }

  row(s, t, shared_name, groups, allPanes, index, sourceIndex, knownTitles) {
    const root = shared(ROOTS)?.[s.id]?.path ?? s.folder ?? "";
    // Its agents' status, or its Group Chats' when that is more urgent (mods/wb-projects/groups.js).
    const status = spaceDotStatus(s, groups, allPanes);
    const shownName = spaceTitle(s, allPanes, knownTitles);
    const tip = [s.name, root ? root.replace(home(), "~") : "no folder", `⌃${s.index}`, s.machine ?? "this Mac"].filter(Boolean).join("\n");
    const hovered = this.hoverSpace === s.id;
    const pointer = this.spacePointer;
    const dragged = pointer?.dragging && pointer.spaceId === s.id;
    const landing = pointer?.dragging && pointer.overSpaceId === s.id && sourceIndex !== index;
    const dropBefore = landing && sourceIndex > index;
    const dropAfter = landing && sourceIndex < index;
    return h_flex().id(`wb-space-${s.id}`).relative().h(34).flex_none().px(8).gap(8).items_center().rounded(10)
      .cursor_grab().when(dragged, (e) => e.cursor_grabbing().border_1().border_color(t.accent))
      .when(s.active, (e) => e.bg(t.selected)).when(!s.active, (e) => e.hover((x) => x.bg(t.hover)))
      .on_hover((h, cx) => this.hoverSpaceRow(s.id, h, cx))
      .on_mouse_down("left", (event, cx) => this.beginSpacePointer(s.id, event, cx))
      .on_mouse_up("left", (_event, cx) => this.finishSpacePointer(s.id, cx))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "space", target: { id: s.id } } });
      })
      .tooltip(tip)
      .when(dropBefore, (e) => e.child(div().id(`wb-space-drop-before-${s.id}`).absolute().left(0).right(0).top(0).h(2).rounded(1).bg(t.accent)))
      .when(dropAfter, (e) => e.child(div().id(`wb-space-drop-after-${s.id}`).absolute().left(0).right(0).bottom(0).h(2).rounded(1).bg(t.accent)))
      .child(div().size(20).flex_none().flex().items_center().justify_center().rounded(8).bg(t[tintOf(s)])
        .child(svg(markOf(s)).size(12).text_color(t.background)))
      .child(div().flex_1().min_w(0).truncate().text_size(12.3).when(s.active, (e) => e.font_semibold()).child(shownName))
      // Two spaces can share a folder, and so a name: the number tells them apart.
      .when(shared_name, (e) => e.child(div().flex_none().px(4).rounded(7).bg(t.raised).text_size(9.5).text_color(t.muted).child(`#${s.index}`)))
      .when(Boolean(status) && status !== "idle", (e) => e.child(div().size(6).flex_none().rounded(3).bg(t[status])))
      .when(hovered, (e) => e.child(div().id(`wb-space-close-${s.id}`).size(16).flex_none().flex().items_center().justify_center().rounded(7)
        .text_color(t.dim).hover((x) => x.bg(t.raised).text_color(t.foreground)).tooltip("Close project")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); run("space.close", { id: s.id }); })
        .child(svg("mods/pane/close.svg").size(10))));
  }

  render() {
    const t = theme(), all = spaces();
    const ordered = orderedSpaces(all, shared(ORDER_KEY));
    const sourceIndex = this.spacePointer ? ordered.findIndex((space) => space.id === this.spacePointer.spaceId) : -1;
    const groups = shared("quartz.chat.groups"), allPanes = panes();
    const knownTitles = shared("wb.titles") ?? {};
    const names = new Map();
    for (const s of all) { const name = spaceTitle(s, allPanes, knownTitles); names.set(name, (names.get(name) ?? 0) + 1); }
    return v_flex().id("wb-projects").size_full().min_h(0).bg(t.chrome).text_color(t.foreground)
      .child(h_flex().h(34).flex_none().pl(12).pr(6).gap(2).items_center()
        .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child("PROJECTS"))
        .child(div().id("wb-projects-new").size(22).flex_none().flex().items_center().justify_center().rounded(8).text_color(t.dim).cursor_pointer()
          .hover((x) => x.bg(t.raised).text_color(t.foreground)).tooltip("New space from a folder (⌘N)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("wb-tabs.new_space"))
          .child(svg("mods/workspace-chrome/plus.svg").size(12))))
      .child(v_flex().id("wb-projects-list").flex_1().min_h(0).px(5).gap(2).overflow_y_scrollbar()
        .on_window_mouse_move((event, cx) => this.windowMouseMove(event, cx))
        .on_window_mouse_up("left", (event, cx) => this.windowMouseUp(event, cx))
        .on_mouse_up("left", (_event, cx) => this.cancelSpacePointer(cx))
        .children(ordered.map((s, index) => this.row(s, t, names.get(spaceTitle(s, allPanes, knownTitles)) > 1, groups, allPanes, index, sourceIndex, knownTitles))))
      .when(!all.length, (e) => e.child(div().px(10).pb(10).text_size(11.5).text_color(t.dim).child("No space yet")));
  }
}
