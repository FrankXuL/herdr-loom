import assert from "node:assert/strict";
import test from "node:test";

import {
  RewindSessionAliases,
  rewindPointRows,
  rewindPreview,
  resolveRewindSession,
} from "../mods/chat/rewind.js";

test("rewind choices distinguish repeated prompts by turn position and adjacent messages", () => {
  const points = [
    { id: "turn-6", text: "finish" },
    { id: "turn-4", text: "Continue" },
    { id: "turn-2", text: "Continue" },
    { id: "turn-1", text: "start" },
  ];

  const rows = rewindPointRows(points, (text) => text);

  assert.equal(rows[1].meta, "Turn 3 of 4");
  assert.match(rows[1].detail, /Before: Continue/);
  assert.match(rows[1].detail, /After: finish/);
  assert.notEqual(rows[1].value, rows[2].value);
});

test("rewind preview uses the selected round itself as the cut point", () => {
  const points = Array.from({ length: 6 }, (_, index) => ({ id: `turn-${6 - index}`, text: `prompt ${6 - index}` }));
  const rows = rewindPointRows(points, (text) => text);

  assert.deepEqual(rewindPreview(rows[2]), {
    turn: 4,
    total: 6,
    keep: 3,
    remove: 3,
    text: "prompt 4",
  });
  assert.deepEqual(rewindPreview(rows[0]), { turn: 6, total: 6, keep: 5, remove: 1, text: "prompt 6" });
  assert.deepEqual(rewindPreview(rows[5]), { turn: 1, total: 6, keep: 0, remove: 6, text: "prompt 1" });
});

test("an older rewind choice remains addressable in a 201-turn history", () => {
  const points = Array.from({ length: 201 }, (_, index) => ({ id: `turn-${201 - index}`, text: `prompt ${201 - index}` }));
  const rows = rewindPointRows(points, (text) => text);
  const second = rows.find((row) => row.value === "turn-2");

  assert.ok(second);
  assert.deepEqual(rewindPreview(second), { turn: 2, total: 201, keep: 1, remove: 200, text: "prompt 2" });
});

test("session alias chains resolve old Codex paths to the latest rewind and leave other providers alone", () => {
  const aliases = { version: 1, aliases: { codex: { "/old.jsonl": "/rewound-1.jsonl", "/rewound-1.jsonl": "/rewound-2.jsonl" } } };

  assert.equal(resolveRewindSession(aliases, "codex", "/old.jsonl"), "/rewound-2.jsonl");
  assert.equal(resolveRewindSession(aliases, "claude", "/old.jsonl"), "/old.jsonl");
});

test("persisted rewind aliases merge concurrent updates with compare-and-swap", async () => {
  let text = null;
  const io = {
    async readFile() { return text; },
    async write(_path, next, expected) {
      if (text !== expected) throw Object.assign(new Error("changed on disk"), { conflict: true });
      text = next;
    },
  };
  const first = new RewindSessionAliases({ path: "/state/rewinds.json", io });
  const second = new RewindSessionAliases({ path: "/state/rewinds.json", io });

  await first.link("codex", "/old.jsonl", "/rewound-1.jsonl");
  await second.link("codex", "/rewound-1.jsonl", "/rewound-2.jsonl");
  await first.load();

  assert.equal(first.resolve("codex", "/old.jsonl"), "/rewound-2.jsonl");
  assert.equal(first.resolve("codex", "/rewound-1.jsonl"), "/rewound-2.jsonl");
});
