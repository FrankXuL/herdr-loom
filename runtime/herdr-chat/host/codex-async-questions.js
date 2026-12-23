const enhancedAdapters = new WeakSet();
const TIMELINE_CUSTOM_TEXT_LIMIT = 256 * 1024;

export const CODEX_ASYNC_QUESTIONS_CUSTOM_TYPE = "codex-async-questions";

function asyncQuestionPayload(method, params) {
  if (method !== "item/completed" || !params || typeof params !== "object") return null;
  const item = params.item;
  if (!item || typeof item !== "object" || Array.isArray(item)
    || item.type !== "agentMessage" || item.delivery !== "async"
    || typeof item.id !== "string" || !item.id.trim()
    || typeof item.text !== "string" || !Array.isArray(item.questions) || !item.questions.length) {
    return null;
  }

  let hasOptions = false;
  const questions = [];
  for (const question of item.questions) {
    if (!question || typeof question !== "object" || Array.isArray(question)
      || typeof question.title !== "string" || !question.title.trim()) return null;
    if (question.options !== null && (!Array.isArray(question.options)
      || question.options.some((option) => typeof option !== "string" || !option.trim()))) return null;
    const options = question.options ?? [];
    if (options.length) hasOptions = true;
    questions.push({ title: question.title, options });
  }
  if (!hasOptions) return null;

  const payloadText = JSON.stringify({ id: item.id, text: item.text, questions });
  if (payloadText.length > TIMELINE_CUSTOM_TEXT_LIMIT) return null;
  return { item, payloadText };
}

/** Render Codex's structured async questions as one custom timeline entry. */
export function enhanceCodexAsyncQuestionsAdapter(adapter) {
  if (!adapter || typeof adapter.onNotification !== "function"
    || typeof adapter.emit !== "function" || enhancedAdapters.has(adapter)) return adapter;
  enhancedAdapters.add(adapter);

  const completedIds = new Set();
  const originalOnNotification = adapter.onNotification;
  adapter.onNotification = function wrappedOnNotification(method, params = {}) {
    const threadId = typeof params?.threadId === "string" ? params.threadId : "";
    const normalized = threadId && threadId === this.thread ? asyncQuestionPayload(method, params) : null;
    if (!normalized) return originalOnNotification.call(this, method, params);

    const { item, payloadText } = normalized;
    const key = `${threadId}\0${item.id}`;
    if (completedIds.has(key)) return;
    completedIds.add(key);

    // Let the native mapper close its streamed assistant block with an empty
    // value, so the question prompt appears only in the structured custom row.
    const result = originalOnNotification.call(this, method, {
      ...params,
      item: { ...item, text: "" },
    });
    this.emit({
      type: "custom",
      customType: CODEX_ASYNC_QUESTIONS_CUSTOM_TYPE,
      text: payloadText,
    });
    return result;
  };

  for (const lifecycleMethod of ["resetRun", "applyThread", "dispose", "kill"]) {
    if (typeof adapter[lifecycleMethod] !== "function") continue;
    const original = adapter[lifecycleMethod];
    adapter[lifecycleMethod] = function wrappedLifecycle(...args) {
      completedIds.clear();
      return original.apply(this, args);
    };
  }

  return adapter;
}
