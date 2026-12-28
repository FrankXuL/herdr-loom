export function fileTabLabel(entry, currentName) {
  if (entry.kind === "file" && entry.view === "rendered") return `${entry.path.split("/").pop()} (Preview)`;
  return currentName;
}
