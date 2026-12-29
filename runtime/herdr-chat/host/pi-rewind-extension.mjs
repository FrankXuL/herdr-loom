import { randomUUID } from "node:crypto";

const COMMAND = "herdr-pi-rewind";
const ENTRY_TYPE = "herdr-pi-rewind";

function activeEntryIds(entries) {
  const byId = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry?.id === "string" && entry.id) byId.set(entry.id, entry);
  }
  const leafId = [...byId.keys()].at(-1);
  if (!leafId) return [];
  const reversed = [];
  const seen = new Set();
  let currentId = leafId;
  while (currentId) {
    if (seen.has(currentId)) throw new Error("Pi session history contains a parent cycle");
    seen.add(currentId);
    const entry = byId.get(currentId);
    if (!entry) throw new Error("Pi session history has a missing parent entry");
    reversed.push(currentId);
    currentId = typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null;
  }
  return reversed.reverse();
}

export default function registerPiRewindExtension(pi) {
  const command = `${COMMAND}-${randomUUID().replaceAll("-", "")}`;
  const usedOperations = new Set();
  pi.registerCommand(command, {
    description: "Internal Loom Pi history control",
    handler: async (args, ctx) => {
      const parts = String(args ?? "").trim().split(/\s+/u);
      if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error("Invalid Loom Pi rewind request");
      let operationId;
      let targetId;
      try {
        operationId = decodeURIComponent(parts[0]);
        targetId = decodeURIComponent(parts[1]);
      } catch {
        throw new Error("Invalid Loom Pi rewind request");
      }
      if (!/^[a-f\d]{32}$/iu.test(operationId) || !targetId) throw new Error("Invalid Loom Pi rewind request");
      if (usedOperations.has(operationId)) throw new Error("This Loom Pi rewind request was already used");
      usedOperations.add(operationId);
      const entries = ctx.sessionManager.getEntries();
      const activeIds = activeEntryIds(entries);
      const target = entries.find((entry) => entry?.id === targetId);
      if (!activeIds.includes(targetId) || target?.type !== "message" || target.message?.role !== "user") {
        throw new Error("The requested Pi rewind target is not on the active session path");
      }
      await ctx.navigateTree(targetId, { summarize: false });
      pi.appendEntry(ENTRY_TYPE, { version: 1, operationId, targetId });
    },
  });
}
