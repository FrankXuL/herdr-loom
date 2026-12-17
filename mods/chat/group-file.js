// Shared by the Chat mod and wb-session-restore. Each folder carries an identical
// copy of this file: Herdr resolves a mod's imports inside its own folder only.
// tests/chat-group-rules.test.mjs keeps the copies byte-identical.
const safePart = (value, max) => String(value ?? "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, max);

// One snapshot per Group Chat: reopening a `groupId` always lands on the same file.
export function groupFileName(groupId) {
  return `${safePart(groupId, 80) || "group"}.json`;
}
