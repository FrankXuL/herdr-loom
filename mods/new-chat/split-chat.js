const HELLO = '{"jsonrpc":"2.0","id":1,"method":"hello","params":{"generation":1}}';
const RPC_ID = 2;
const q = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

// A dialog can change keyboard focus, so keep the pane selected when ⌘I opened.
export function captureSplitOrigin({ focused, panes, spaces }) {
  const f = focused();
  if (!f?.pane) return null;
  const pane = panes().find((p) => p.pane === f.pane && p.tab === f.tab);
  if (!pane) return null;
  const space = spaces().find((s) => s.id === f.space) ?? spaces().find((s) => s.tabs.some((t) => t.id === pane.tab));
  return {
    pane: pane.pane,
    tab: pane.tab,
    space: f.space ?? space?.id ?? null,
    cwd: f.cwd || null,
    machine: space?.machine ?? null,
  };
}

function chatPaneNode(doc, { space: spaceId, tab: tabId, pane: paneId, chat }) {
  const space = (doc?.spaces ?? []).find((s) => s.id === spaceId);
  const tab = (space?.tabs ?? []).find((t) => t.id === tabId);
  let found = null;
  const walk = (node) => {
    if (!node || found) return;
    const exactPane = paneId && node.id === paneId;
    const exactChat = chat && node.content?.props?.chat === chat;
    if (node.content?.mod === "chat" && (exactPane || exactChat)) found = node;
    for (const child of node.children ?? []) walk(child);
  };
  walk(tab?.root);
  return found;
}

function exactChatPaneCwd(doc, origin) {
  const found = chatPaneNode(doc, origin);
  const cwd = found?.content?.props?.cwd;
  return typeof cwd === "string" && cwd ? cwd : null;
}

function parseDocResponse(stdout) {
  const response = String(stdout ?? "").trim().split("\n").map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).find((value) => value?.id === RPC_ID);
  if (!response) throw new Error("the Herdr layout document returned no answer");
  if (response.error) throw new Error(response.error.message ?? "the Herdr layout document could not be read");
  return response.result?.value ?? null;
}

// Read the same `herdr-app` document the Chat view uses to map a pane to its
// props. This deliberately looks up only this pane id in its captured tab/space.
async function readLayoutDoc(api) {
  if (api.readLayoutDoc) return api.readLayoutDoc();
  const request = JSON.stringify({ jsonrpc: "2.0", id: RPC_ID, method: "doc.get", params: { name: "herdr-app" } });
  if (!api.win) {
    const result = await api.exec("/bin/sh", ["-c", `{ printf '%s\\n' ${q(HELLO)}; printf '%s\\n' ${q(request)}; } | hc connect`]);
    if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `hc connect exited ${result.code}`);
    return parseDocResponse(result.stdout);
  }

  const configPath = `${api.appHome()}/mods/chat/config.json`;
  let config;
  try { config = JSON.parse((await api.readTextFile(configPath)) ?? "{}"); }
  catch { throw new Error("mods/chat/config.json could not be read"); }
  if (!config.host) throw new Error("mods/chat/config.json names no host (install again)");
  const directory = `${api.appHome()}/data/herdr-chat/rpc`;
  const file = `${directory}/${api.hexId(16)}.jsonl`;
  await api.fs.mkdir(directory, { recursive: true });
  await api.fs.writeFile(file, `${HELLO}\n${JSON.stringify({ jsonrpc: "2.0", id: RPC_ID, method: "doc.get", params: { name: "herdr-app" } })}\n`);
  try {
    const result = await api.exec(config.node || "node", [config.host, ...(config.hc ? [`HERDR_CHAT_HC=${config.hc}`] : []), "core-rpc", "--lines-file", file]);
    if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `Chat core-rpc exited ${result.code}`);
    return parseDocResponse(result.stdout);
  } finally {
    await api.fs.unlink(file).catch(() => {});
  }
}

async function chatPaneCwd(origin, api) {
  try {
    return exactChatPaneCwd(await readLayoutDoc(api), origin);
  } catch {
    // Fall back to the captured focus/pane and then the source space folder.
    return null;
  }
}

const normalizeDirection = (direction) => (direction === "down" ? "down" : "right");

/** The source pane and folder split actions share, from the captured origin. */
async function splitTarget(origin, api, { allowRemote = false, direction = "right" } = {}) {
  const dir = normalizeDirection(direction);
  if (!origin?.pane || !origin.tab) {
    throw new Error(`Focus a pane in a tab before choosing Split ${dir}.`);
  }

  let source = api.panes().find((p) => p.pane === origin.pane && p.tab === origin.tab);
  if (!source) {
    throw new Error("The source pane closed before the chat could be split. Reopen ⌘I and try again.");
  }

  const space = api.spaces().find((s) => s.id === origin.space);
  const remote = space?.machine ?? origin.machine ?? null;
  if (!allowRemote && remote) throw new Error(`This space is on ${remote}: chats run on this computer only.`);

  const chatCwd = !remote && source.mod === "chat" ? await chatPaneCwd(origin, api) : null;
  source = api.panes().find((p) => p.pane === origin.pane && p.tab === origin.tab);
  if (!source) {
    throw new Error("The source pane closed while its folder was being read. Reopen ⌘I and try again.");
  }

  // A mod pane has no cwd in panes(); read Chat's own props by this exact pane
  // id, otherwise use the captured terminal cwd, live pane cwd, then space folder.
  return { source, space, remote, chatCwd, cwd: chatCwd || origin.cwd || source.cwd || space?.folder || null };
}

// One Chat mod pane split right or down from the captured source pane, its props made from the folder that
// pane (or its space) is in. Focused once it appears, in the source's own tab.
async function splitPane(origin, api, propsFor, { direction = "right" } = {}) {
  const dir = normalizeDirection(direction);
  const { source, cwd } = await splitTarget(origin, api, { direction: dir });
  const props = propsFor(cwd);
  api.run("pane.split", {
    direction: dir,
    pane: source.pane,
    mod: "chat",
    props,
  });

  let created = null;
  for (let i = 0; i < 50 && !created; i++) {
    try {
      const node = chatPaneNode(await readLayoutDoc(api), { space: origin.space, tab: source.tab, chat: props.chat });
      created = node ? api.panes().find((p) => p.pane === node.id && p.tab === source.tab && p.mod === "chat") ?? null : null;
    } catch {}
    if (!created) await api.sleep(100);
  }
  if (!created) throw new Error("The new chat pane did not appear beside the source pane.");

  api.run("pane.focus", { pane: created.pane });
  return { chat: props.chat, pane: created.pane };
}

/** Create a distinct Chat mod pane right or down from the captured source pane. */
export async function splitNewChat(provider, origin, api, options = {}) {
  const made = await splitPane(origin, api, (cwd) => ({ chat: `c-${api.hexId(8)}`, provider, ...(cwd ? { cwd } : {}) }), {
    direction: options?.direction,
  });
  await api.rememberLast(provider);
  return made;
}

/**
 * The same for a Group Chat: one more peer Chat pane beside the source, `mode: "group"` and no
 * provider (it has no Primary Agent). The id is the Group Chat store's (`g-<8hex>`,
 * mods/chat/groups.js newGroupId), so the pane and `<stateDir>/groups/<id>.json` name the same group.
 */
export async function splitNewGroup(origin, api, options = {}) {
  const made = await splitPane(origin, api, (cwd) => ({ chat: api.newGroupId(), mode: "group", ...(cwd ? { cwd } : {}) }), {
    direction: options?.direction,
  });
  await api.rememberLast("group");
  return made;
}

/** Split a terminal or provider CLI right or down from the captured source pane. */
export async function splitNewTerminal(origin, api, { direction = "right", argv = null, rememberId = "terminal" } = {}) {
  const dir = normalizeDirection(direction);
  const { source, remote, chatCwd } = await splitTarget(origin, api, { allowRemote: true, direction: dir });
  const cmd = Array.isArray(argv) && argv.length ? argv.map(String) : null;
  if (!remote && source.mod === "chat" && chatCwd) {
    api.run("terminal.open", { place: dir, folder: chatCwd, ...(cmd ? { argv: cmd } : {}) });
  } else {
    api.run("pane.split", { direction: dir, pane: source.pane, ...(cmd ? { argv: cmd } : {}) });
  }
  await api.rememberLast(rememberId);
  return { pane: source.pane, direction: dir, ...(cmd ? { argv: cmd } : {}) };
}
