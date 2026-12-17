// Where a Group Chat's snapshot lives (spec #34 2C).
//
// The Chat mod writes it and `wb-session-restore` reads it without importing that
// mod's store (which pulls `crypto`), so the file-name rule is its own tiny module.
// Pure: no herdr imports, no Node builtins.

const safePart = (value, max) => String(value ?? "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, max);

// One snapshot per Group Chat: reopening a `groupId` always lands on the same file.
export function groupFileName(groupId) {
  return `${safePart(groupId, 80) || "group"}.json`;
}
