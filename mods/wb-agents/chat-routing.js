export function routeSubagentClick(terminal, chatEnabled, hasPane, promotedTab = null) {
  const chat = terminal?.labels?.["herdr-chat.chat"];
  if (chatEnabled && chat) {
    // A Delegated Session already promoted into its own Chat tab is focused
    // there: a Peek overlay would attach a second view to the same host.
    if (promotedTab?.tab && promotedTab?.pane) return { kind: "focusTab", tab: promotedTab.tab, pane: promotedTab.pane };
    const provider = terminal.labels["herdr-chat.provider"];
    return {
      kind: "chat",
      overlay: {
        mod: "chat",
        kind: "dialog",
        width: 0.8,
        height: 0.8,
        props: { chat, peek: terminal.address, ...(provider ? { provider } : {}) },
      },
    };
  }

  return { kind: hasPane ? "focus" : "peek", terminal: terminal.address };
}
