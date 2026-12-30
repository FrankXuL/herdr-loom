import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { moveSpace, ORDER_KEY, orderedSpaces } from "../mods/wb-projects/order.js";
import { spaceTitle } from "../mods/wb-projects/titles.js";

const space = (id, name = id) => ({ id, name, index: 1 });

test("saved Projects order follows Space IDs, drops stale and repeated IDs, and appends new spaces", () => {
  const spaces = [space("id-a", "same repo"), space("id-b", "same repo"), space("id-c")];
  const saved = ["id-b", "closed-space", "id-b", "id-a"];

  assert.deepEqual(orderedSpaces(spaces, saved).map(({ id }) => id), ["id-b", "id-a", "id-c"]);
  assert.deepEqual(spaces.map(({ id }) => id), ["id-a", "id-b", "id-c"], "view ordering does not change Herdr's native Space array");
});

test("moving onto a lower or higher row inserts after or before that target", () => {
  const ids = ["a", "b", "c", "d"];

  assert.deepEqual(moveSpace(ids, "a", "c"), ["b", "c", "a", "d"]);
  assert.deepEqual(moveSpace(ids, "d", "b"), ["a", "d", "b", "c"]);
  assert.deepEqual(moveSpace(ids, "d", "a"), ["d", "a", "b", "c"], "first row can be the landing target");
  assert.deepEqual(moveSpace(ids, "a", "d"), ["b", "c", "d", "a"], "last row can be the landing target");
  assert.equal(moveSpace(ids, "missing", "a"), null);
  assert.equal(moveSpace(ids, "a", "a"), null);
  assert.deepEqual(ids, ["a", "b", "c", "d"], "a preview never mutates the current order");
});


function element(kind, path = null) {
  const state = { kind, path, idValue: null, childNodes: [], calls: [], handlers: {} };
  let proxy;
  proxy = new Proxy(state, {
    get(node, property) {
      if (property === "then") return undefined;
      if (property === "child") return (child) => { node.childNodes.push(child); return proxy; };
      if (property === "children") return (children) => { node.childNodes.push(...children); return proxy; };
      if (property === "when") return (condition, apply) => { if (condition) apply(proxy); return proxy; };
      if (property === "on_mouse_down") return (button, handler) => { node.handlers[`mouse_down_${button}`] = handler; return proxy; };
      if (property === "on_mouse_up") return (button, handler) => { node.handlers[`mouse_up_${button}`] = handler; return proxy; };
      if (property === "on_window_mouse_move") return (handler) => { node.handlers.window_mouse_move = handler; return proxy; };
      if (property === "on_window_mouse_up") return (button, handler) => { node.handlers[`window_mouse_up_${button}`] = handler; return proxy; };
      if (property === "on_hover") return (handler) => { node.handlers.hover = handler; return proxy; };
      if (property === "on_click") return (handler) => { node.handlers.click = handler; return proxy; };
      if (property === "id") return (id) => { node.idValue = id; return proxy; };
      if (property in node) return node[property];
      if (typeof property === "symbol") return undefined;
      return (...args) => { node.calls.push({ method: property, args }); return proxy; };
    },
  });
  return proxy;
}

function findNode(root, id) {
  if (!root || typeof root !== "object") return null;
  if (root.idValue === id) return root;
  for (const child of root.childNodes ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

async function projectHarness(spaces, initialShared = {}, zoom = 1) {
  let source = await readFile(new URL("../mods/wb-projects/main.js", import.meta.url), "utf8");
  source = source.replace(/^import .*;\s*$/gm, "").replace("export default class Projects", "class Projects");
  const values = new Map(Object.entries(initialShared));
  const writes = [];
  const runCalls = [];
  const overlayCalls = [];
  const context = {
    View: class View {},
    div: () => element("div"),
    svg: (path) => element("svg", path),
    h_flex: () => element("h_flex"),
    v_flex: () => element("v_flex"),
    theme: () => new Proxy({}, { get: (_target, key) => String(key) }),
    run: (name, args) => runCalls.push([name, JSON.parse(JSON.stringify(args))]),
    spaces: () => spaces,
    panes: () => [],
    shared: (key) => values.get(key),
    settings: () => ({ zoom }),
    orderedSpaces,
    moveSpace,
    ORDER_KEY,
    setShared: (key, value) => { values.set(key, value); writes.push([key, value]); },
    home: () => "/home/test",
    openOverlay: (options) => overlayCalls.push(JSON.parse(JSON.stringify(options))),
    ROOTS: "ide.roots",
    spaceDotStatus: () => null,
    spaceTitle,
  };
  vm.runInNewContext(`${source}\nglobalThis.__Projects = Projects;`, context, { filename: "mods/wb-projects/main.js" });
  const view = new context.__Projects();
  view.init();
  let tree = view.render();
  const render = () => { tree = view.render(); return tree; };
  return { view, get tree() { return tree; }, render, values, writes, runCalls, overlayCalls, row: (id) => findNode(tree, `wb-space-${id}`), list: () => findNode(tree, "wb-projects-list") };
}

const appSpace = (id, index, { name = id, folder = `/${id}`, active = false } = {}) => ({
  id, index, name, folder, machine: null, active, status: "idle", tabs: [],
});

test("a plain row click still selects by Space ID without changing native Space order", async () => {
  const spaces = [appSpace("space-a", 7), appSpace("space-b", 8)];
  const app = await projectHarness(spaces);
  const cx = { stop_propagation() {}, notify() {} };
  const click = { button: "left", click_count: 1, position: { x: 20, y: 20 }, local_position: { x: 10, y: 17 }, modifiers: {} };

  app.row("space-a").handlers.mouse_down_left(click, cx);
  app.row("space-a").handlers.mouse_up_left(click, cx);

  assert.deepEqual(app.runCalls, [["space.select", { id: "space-a" }]]);
  assert.deepEqual(app.writes, []);
  assert.deepEqual(spaces.map(({ id, index }) => [id, index]), [["space-a", 7], ["space-b", 8]]);
});

test("dragging from either end reorders only the Projects view and persists for a rebuilt view", async () => {
  const spaces = [
    appSpace("space-a", 7, { name: "same repo" }),
    appSpace("space-b", 8, { name: "same repo" }),
    appSpace("space-c", 9),
  ];
  const app = await projectHarness(spaces);
  const cx = { stop_propagation() {}, notify() {} };
  const listBounds = { x: 0, y: 0, width: 180, height: 140 };
  const down = (y) => ({ button: "left", click_count: 1, position: { x: 20, y }, local_position: { x: 10, y: 17 }, modifiers: {} });
  const move = (y, bounds) => ({ position: { x: 20, y }, local_position: { x: 10, y: 17 }, bounds, pressed_button: "left", modifiers: {} });

  app.row("space-a").handlers.hover(true, cx);
  app.row("space-a").handlers.mouse_down_left(down(20), cx);
  app.row("space-c").handlers.hover(true, cx);
  app.list().handlers.window_mouse_move(move(90, listBounds), cx);
  app.render();
  assert.ok(findNode(app.tree, "wb-space-drop-after-space-c"), "the live landing line shows after the lower target");
  app.row("space-c").handlers.mouse_up_left(down(90), cx);
  app.render();

  assert.deepEqual(app.values.get(ORDER_KEY), ["space-b", "space-c", "space-a"]);
  assert.match(app.row("space-b").calls.find(({ method }) => method === "tooltip").args[0], /⌃8/, "the reordered row keeps its native shortcut index after release");
  assert.ok(app.row("space-b").childNodes.some((node) => node?.childNodes?.includes("#8")), "duplicate names keep their original native indices");
  assert.deepEqual(app.runCalls, [], "a drag does not issue a native Space move or select command");
  assert.deepEqual(spaces.map(({ id, index }) => [id, index]), [["space-a", 7], ["space-b", 8], ["space-c", 9]]);

  const spacesAfterNew = [...spaces, appSpace("space-d", 10)];
  const rebuilt = await projectHarness(spacesAfterNew, Object.fromEntries(app.values));
  assert.deepEqual(rebuilt.tree.childNodes[1].childNodes.filter((node) => node?.idValue?.startsWith("wb-space-"))
    .map((node) => node.idValue), ["wb-space-space-b", "wb-space-space-c", "wb-space-space-a", "wb-space-space-d"],
  "a new Space appends after persisted IDs when the view is rebuilt");

  rebuilt.row("space-a").handlers.hover(true, cx);
  rebuilt.row("space-a").handlers.mouse_down_left(down(90), cx);
  rebuilt.list().handlers.window_mouse_move(move(20, listBounds), cx);
  rebuilt.row("space-b").handlers.hover(true, cx);
  rebuilt.row("space-b").handlers.mouse_up_left(down(20), cx);
  assert.deepEqual(rebuilt.values.get(ORDER_KEY), ["space-a", "space-b", "space-c", "space-d"],
    "dragging a later row onto the first row places it before that row");
  assert.deepEqual(rebuilt.runCalls, []);
});

test("drag cancellation outside the list, in a gap, or after losing the left button never selects or saves", async () => {
  const spaces = [appSpace("space-a", 4), appSpace("space-b", 5)];
  const cx = { stop_propagation() {}, notify() {} };
  const bounds = { x: 0, y: 0, width: 180, height: 100 };
  const down = { button: "left", click_count: 1, position: { x: 20, y: 10 }, local_position: { x: 10, y: 17 }, modifiers: {} };
  const move = (position, pressed = "left") => ({ position, local_position: { x: 10, y: 17 }, bounds, pressed_button: pressed, modifiers: {} });

  const outside = await projectHarness(spaces);
  outside.row("space-a").handlers.hover(true, cx);
  outside.row("space-a").handlers.mouse_down_left(down, cx);
  outside.list().handlers.window_mouse_move(move({ x: 220, y: 120 }), cx);
  outside.list().handlers.window_mouse_up_left({ button: "left", position: { x: 220, y: 120 }, bounds, modifiers: {} }, cx);
  assert.deepEqual(outside.writes, []);
  assert.deepEqual(outside.runCalls, []);

  const gap = await projectHarness(spaces);
  gap.row("space-a").handlers.hover(true, cx);
  gap.row("space-a").handlers.mouse_down_left(down, cx);
  gap.list().handlers.window_mouse_move(move({ x: 20, y: 80 }), cx);
  gap.row("space-a").handlers.hover(false, cx);
  gap.list().handlers.mouse_up_left({ button: "left", position: { x: 20, y: 80 }, bounds, modifiers: {} }, cx);
  assert.deepEqual(gap.writes, []);
  assert.deepEqual(gap.runCalls, []);

  const lost = await projectHarness(spaces);
  lost.row("space-a").handlers.hover(true, cx);
  lost.row("space-a").handlers.mouse_down_left(down, cx);
  lost.list().handlers.window_mouse_move(move({ x: 80, y: 80 }, null), cx);
  lost.row("space-b").handlers.mouse_up_left({ ...down, position: { x: 80, y: 80 } }, cx);
  assert.deepEqual(lost.writes, []);
  assert.deepEqual(lost.runCalls, []);
});


test("row hover and window move order both retain the destination drop target", async () => {
  const spaces = [appSpace("space-a", 4), appSpace("space-b", 5), appSpace("space-c", 6)];
  const bounds = { x: 0, y: 0, width: 180, height: 120 };
  const down = { button: "left", click_count: 1, position: { x: 20, y: 10 }, local_position: { x: 10, y: 17 }, modifiers: {} };
  const move = { position: { x: 20, y: 50 }, local_position: { x: 10, y: 17 }, bounds, pressed_button: "left", modifiers: {} };

  for (const hoverFirst of [true, false]) {
    const app = await projectHarness(spaces);
    const cx = { stop_propagation() {}, notify() {} };
    app.row("space-a").handlers.hover(true, cx);
    app.row("space-a").handlers.mouse_down_left(down, cx);

    const hoverTarget = () => app.row("space-b").handlers.hover(true, cx);
    const moveWindow = () => app.list().handlers.window_mouse_move(move, cx);
    if (hoverFirst) {
      hoverTarget();
      moveWindow();
    } else {
      moveWindow();
      hoverTarget();
    }

    app.render();
    assert.ok(findNode(app.tree, "wb-space-drop-after-space-b"), "drop target remains visible when hoverFirst=" + hoverFirst);
    app.row("space-b").handlers.mouse_up_left({ ...down, position: move.position }, cx);
    assert.deepEqual(app.values.get(ORDER_KEY), ["space-b", "space-a", "space-c"]);
    assert.deepEqual(app.runCalls, []);
  }
});

test("a missing source or destination at release does not select or persist an invalid order", async () => {
  for (const missing of ["source", "destination"]) {
    const spaces = [appSpace("space-a", 4), appSpace("space-b", 5), appSpace("space-c", 6)];
    const app = await projectHarness(spaces);
    const cx = { stop_propagation() {}, notify() {} };
    const bounds = { x: 0, y: 0, width: 180, height: 120 };
    const down = { button: "left", click_count: 1, position: { x: 20, y: 10 }, local_position: { x: 10, y: 17 }, modifiers: {} };
    const move = { position: { x: 20, y: 50 }, local_position: { x: 10, y: 17 }, bounds, pressed_button: "left", modifiers: {} };
    app.row("space-a").handlers.hover(true, cx);
    app.row("space-a").handlers.mouse_down_left(down, cx);
    app.row("space-b").handlers.hover(true, cx);
    app.list().handlers.window_mouse_move(move, cx);

    const oldDestinationRow = app.row("space-b");
    if (missing === "source") spaces.splice(0, 1);
    else spaces.splice(1, 1);
    oldDestinationRow.handlers.mouse_up_left({ ...down, position: move.position }, cx);

    assert.deepEqual(app.writes, [], missing + " disappearing cancels persistence");
    assert.deepEqual(app.runCalls, [], missing + " disappearing does not select a Space");
  }
});

test("a small move at zoom two remains a click, while right-click and Close do not start a drag", async () => {
  const spaces = [appSpace("space-a", 4), appSpace("space-b", 5)];
  const app = await projectHarness(spaces, {}, 2);
  const cx = { stop_propagation() {}, notify() {} };
  const down = { button: "left", click_count: 1, position: { x: 20, y: 20 }, local_position: { x: 10, y: 17 }, modifiers: {} };
  app.row("space-a").handlers.hover(true, cx);
  app.row("space-a").handlers.mouse_down_left(down, cx);
  app.list().handlers.window_mouse_move({ position: { x: 20, y: 29 }, bounds: { x: 0, y: 0, width: 180, height: 100 }, pressed_button: "left" }, cx);
  app.row("space-a").handlers.mouse_up_left({ ...down, position: { x: 20, y: 29 } }, cx);
  assert.deepEqual(app.runCalls, [["space.select", { id: "space-a" }]]);
  assert.deepEqual(app.writes, []);

  const stops = { count: 0 };
  const rightCx = { stop_propagation() { stops.count += 1; }, notify() {} };
  app.row("space-a").handlers.mouse_down_right({ ...down, button: "right" }, rightCx);
  assert.equal(stops.count, 1, "the right-click handler stops propagation");
  assert.deepEqual(app.overlayCalls, [{ mod: "menu", kind: "popup", width: 200, props: { tab: "space", target: { id: "space-a" } } }]);
  app.row("space-a").handlers.hover(true, cx);
  app.render();
  const close = findNode(app.tree, "wb-space-close-space-a");
  const stopsBeforeClose = stops.count;
  close.handlers.mouse_down_left(down, rightCx);
  assert.equal(stops.count, stopsBeforeClose + 1, "the Close press stops before the row's drag handler");
  const stopsBeforeCloseClick = stops.count;
  close.handlers.click({}, rightCx);
  assert.equal(stops.count, stopsBeforeCloseClick + 1, "the Close click stops propagation");
  assert.deepEqual(app.runCalls, [
    ["space.select", { id: "space-a" }],
    ["space.close", { id: "space-a" }],
  ]);
  assert.deepEqual(app.writes, []);
});
