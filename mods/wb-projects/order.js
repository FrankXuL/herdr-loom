// The Projects rail keeps its own order without changing Herdr's Space order or indices.
export const ORDER_KEY = "wb.projects.order";

export function orderedSpaces(spaces, savedOrder) {
  const remaining = new Map(spaces.map((space) => [space.id, space]));
  const result = [];
  const savedIds = Array.isArray(savedOrder) ? savedOrder : [];
  for (const id of savedIds) {
    const space = remaining.get(id);
    if (!space) continue;
    result.push(space);
    remaining.delete(id);
  }
  return [...result, ...remaining.values()];
}

// Dropping a Space onto a lower row places it after that row; onto a higher row, before it.
export function moveSpace(spaceIds, sourceId, targetId) {
  if (!Array.isArray(spaceIds) || sourceId === targetId) return null;
  const from = spaceIds.indexOf(sourceId);
  const to = spaceIds.indexOf(targetId);
  if (from < 0 || to < 0) return null;

  const next = spaceIds.slice();
  next.splice(from, 1);
  next.splice(to, 0, sourceId);
  return next;
}
