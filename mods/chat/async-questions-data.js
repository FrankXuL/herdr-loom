// Shared, UI-free decoding of the host's async-question timeline event.
export const ASYNC_QUESTIONS = "codex-async-questions";

export function parseAsyncQuestions(item) {
  if (item?.kind !== "custom" || item.customType !== ASYNC_QUESTIONS || typeof item.text !== "string") return null;
  let data;
  try { data = JSON.parse(item.text); } catch { return null; }
  if (!data || typeof data.id !== "string" || typeof data.text !== "string" || !Array.isArray(data.questions) || !data.questions.length) return null;
  if (data.questions.some((q) => !q || typeof q.title !== "string" || !q.title.trim()
    || !Array.isArray(q.options) || q.options.some((o) => typeof o !== "string"))) return null;
  return data;
}
