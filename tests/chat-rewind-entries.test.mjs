import assert from "node:assert/strict";
import test from "node:test";

import { allNodes, loadCards } from "./helpers/chat-cards-fixture.mjs";

test("a hovered user message forwards its exact timeline item to the rewind picker", () => {
  const { actions } = loadCards({}, ["actions"]);
  const item = { id: "user-turn-4", kind: "user", source: "composer", text: "Continue" };
  const context = {
    t: { dim: "dim", foreground: "fg", hover: "hover" },
    hover: item.id,
    canRewindItem: (candidate) => candidate === item,
    rewindItem: (candidate, cx) => { context.opened = { candidate, cx }; },
  };

  const rendered = actions(item, null, context, { time: false });
  const button = allNodes(rendered).find((node) => node.idValue === "rewind-user-turn-4");
  assert.ok(button, "the rewind action appears on the hovered user message");
  assert.equal(button._props.tooltip[0], "Rewind to this turn…");

  const cx = { marker: "click-context" };
  button.click({}, cx);
  assert.equal(context.opened.candidate, item, "the click passes the item identity, not its text or visual row index");
  assert.equal(context.opened.cx, cx);
});

test("the card hides rewind for a user row that the View does not classify as rewindable", () => {
  const { actions } = loadCards({}, ["actions"]);
  const item = { id: "external-user", kind: "user", source: "external", text: "Continue" };
  const rendered = actions(item, null, {
    t: { dim: "dim", foreground: "fg", hover: "hover" },
    hover: item.id,
    canRewindItem: () => false,
    rewindItem() { assert.fail("an ineligible row must not open the picker"); },
  }, { time: false });
  assert.equal(allNodes(rendered).some((node) => node.idValue === "rewind-external-user"), false);
});
