// Cross-build coordination for a Chat view's close().
//
// A mod reload (an install or update) replaces the script while the person's
// Chat tab is still open: Herdr closes the old copy and creates a new one. The
// old copy must not treat that as the person closing the tab and hibernate its
// Delegated Session hosts. Builds do not share module state, so the view
// registry and the transport build counter live on globalThis (transport.js
// uses the same symbols for links and builds).

const BUILDS = Symbol.for("herdr-chat.builds");
const VIEWS = Symbol.for("herdr-chat.views");
export const CLOSE_GRACE_MS = 300;

const buildNow = () => Number(globalThis[BUILDS] ?? 0);
const views = () => (globalThis[VIEWS] ??= new Map());

/** Register this build's Chat view for a chat id; the handle is opaque. */
export function registerChatView(chat) {
  const token = {};
  const build = buildNow();
  views().set(token, { chat, build });
  return { token, chat, build };
}

export function unregisterChatView(handle) {
  if (handle?.token) views().delete(handle.token);
}

/** Whether another build or another view of the same Chat has taken over. */
export function chatViewReplaced(handle) {
  if (!handle?.token) return false;
  if (buildNow() !== handle.build) return true;
  for (const [token, entry] of views()) {
    if (token !== handle.token && entry.chat === handle.chat) return true;
  }
  return false;
}

/**
 * Decide whether close() is a mod reload (keep child hosts warm) instead of the
 * person closing the tab (hibernate them). The short grace lets a reload swap
 * the build or mount the replacement view before we decide. A replaced build's
 * context refuses to sleep, which is itself the reload signal.
 */
export async function closeKeepsHosts(cx, handle, { graceMs = CLOSE_GRACE_MS } = {}) {
  if (chatViewReplaced(handle)) return true;
  if (typeof cx?.sleep !== "function") return false;
  try {
    await cx.sleep(graceMs);
  } catch {
    return true;
  }
  return chatViewReplaced(handle);
}
