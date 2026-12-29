import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const MYFLICKER_ICON = "mods/chat/icons/providers/myflicker.png";

// Objects built inside the vm realm carry another prototype; compare plain values.
const plain = (value) => JSON.parse(JSON.stringify(value));

function stripModules(source) {
  return source
    .replace(/^import\s[^;]*?from\s+["'][^"']+["'];?[ \t]*$/gm, "")
    .replace(/^export\s+/gm, "");
}

function herdrStub({ exec } = {}) {
  return {
    checking: () => false,
    home: () => "/tmp/home",
    appHome: () => "/tmp/herdr-app",
    exec: exec ?? (async () => ({ code: 0, stdout: "", stderr: "" })),
    readTextFile: async () => null,
    writeTextFile: async () => {},
  };
}

async function loadProviderModules(herdr) {
  const [actionsSrc, utilsSrc, customSrc] = await Promise.all([
    readFile(new URL("../mods/usage-meter/providers/actions.js", import.meta.url), "utf8"),
    readFile(new URL("../mods/usage-meter/providers/utils.js", import.meta.url), "utf8"),
    readFile(new URL("../mods/usage-meter/providers/custom.js", import.meta.url), "utf8"),
  ]);

  const context = { herdr, Buffer, console };
  vm.runInNewContext(
    [
      stripModules(actionsSrc),
      stripModules(utilsSrc),
      stripModules(customSrc),
      "globalThis.__providers = { resolveIconDescriptor, normalizeGroupPayload, mergeWarmGroup, fetchCustomProvider, safeActions };",
    ].join("\n"),
    context,
    { filename: "mods/usage-meter/providers/custom.js" },
  );
  return context.__providers;
}

function makeBuilder(kind, path = null) {
  const target = { kind, path, calls: [], childNodes: [] };
  let builder;
  builder = new Proxy(target, {
    get(node, property) {
      if (property === "then") return undefined;
      if (property === "child") {
        return (child) => {
          node.childNodes.push(child);
          return builder;
        };
      }
      if (property === "children") {
        return (children) => {
          node.childNodes.push(...children);
          return builder;
        };
      }
      if (property === "when") {
        return (condition, apply) => {
          if (condition) apply(builder);
          return builder;
        };
      }
      if (property in node) return node[property];
      if (typeof property === "symbol") return undefined;
      return (...args) => {
        node.calls.push({ method: property, args });
        return builder;
      };
    },
  });
  return builder;
}

async function loadLiveRouting() {
  const source = stripModules(
    await readFile(new URL("../mods/usage-meter/live-routing.js", import.meta.url), "utf8"),
  );

  const pathBuilder = {
    move_to() { return this; },
    line_to() { return this; },
    close() { return this; },
    build() { return {}; },
  };
  const context = {
    div: () => makeBuilder("div"),
    svg: (path) => makeBuilder("svg", path),
    image: (path) => makeBuilder("image", path),
    h_flex: () => makeBuilder("h_flex"),
    v_flex: () => makeBuilder("v_flex"),
    PathBuilder: { fill: () => pathBuilder },
    Background: {
      linear_gradient: () => ({ color_space() { return this; } }),
    },
    herdr: { settings: () => ({ zoom: 1 }) },
    window: { paint_path: () => makeBuilder("paint_path") },
    path,
    Buffer,
    console,
  };

  vm.runInNewContext(
    `${source}\nglobalThis.__LiveRouting = { LiveRouting, renderBrandIcon, agentColor, formatAgentName, canonicalAgentFamily };`,
    context,
    { filename: "mods/usage-meter/live-routing.js" },
  );
  return context.__LiveRouting;
}

function commandStub(stdout, code = 0) {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { code, stdout, stderr: code === 0 ? "" : "boom" };
  };
  return { exec, calls };
}

function warmGroupPayload() {
  return {
    available: true,
    title: "MyFlicker",
    badge: "Pro",
    cards: [
      {
        title: "you@example.com",
        badge: "Pro",
        readAt: "2026-01-01T12:00:00Z",
        rows: [
          {
            label: "Credits",
            rightText: "$12.00 / $20.00",
            pct: 60,
            resetsAt: "2026-02-01T00:00:00Z",
            subText: "monthly",
          },
        ],
      },
    ],
  };
}

function myflickerSpec(extra = {}) {
  return {
    id: "myflicker",
    type: "command",
    isCustom: true,
    title: "MyFlicker",
    subtitle: "credits",
    icon: MYFLICKER_ICON,
    liveMatch: "myflicker",
    command: "${HOME}/bin/my-credits",
    args: ["--json"],
    ...extra,
  };
}

test("MyFlicker SVG resolves to a multi-color image descriptor, not a tinted svg", async () => {
  const { resolveIconDescriptor } = await loadProviderModules(herdrStub());

  assert.deepEqual(plain(resolveIconDescriptor(MYFLICKER_ICON)), {
    kind: "image",
    path: MYFLICKER_ICON,
  });
  // Legacy .svg paths normalize to the bundled PNG asset in full color.
  assert.deepEqual(plain(resolveIconDescriptor("/opt/loom/mods/chat/icons/providers/myflicker.svg")), {
    kind: "image",
    path: "/opt/loom/mods/chat/icons/providers/myflicker.png",
  });

  for (const brand of ["antigravity", "claude", "codex", "kimi", "kiro", "amp", "crush", "pig"]) {
    assert.equal(resolveIconDescriptor(`icons/${brand}.svg`).kind, "image", brand);
  }

  // Monochrome glyphs stay tinted, and the default probe glyph stays a svg.
  assert.deepEqual(plain(resolveIconDescriptor("icons/gemini.svg")), { kind: "svg", path: "icons/gemini.svg" });
  assert.deepEqual(plain(resolveIconDescriptor(undefined)), {
    kind: "svg",
    path: "mods/usage-meter/providers/relay.svg",
  });

  // An explicit descriptor still wins in both directions.
  assert.equal(resolveIconDescriptor({ kind: "svg", path: MYFLICKER_ICON }).kind, "svg");
  assert.equal(resolveIconDescriptor({ kind: "image", path: "icons/gemini.svg" }).kind, "image");

  // A brand glyph passed as the fallback keeps its multi-color treatment.
  assert.equal(resolveIconDescriptor(undefined, MYFLICKER_ICON).kind, "image");
});

test("live routing maps MyFlicker to its own bucket, label, and image glyph", async () => {
  const live = await loadLiveRouting();

  const icon = live.renderBrandIcon("myflicker", "", 14, "#ffffff");
  assert.equal(icon.kind, "image");
  assert.equal(icon.path, MYFLICKER_ICON);
  assert.equal(icon.calls.some((call) => call.method === "text_color"), false);

  assert.equal(live.canonicalAgentFamily("myflicker"), "myflicker");
  assert.equal(live.canonicalAgentFamily("my-flicker"), "myflicker");
  assert.equal(live.canonicalAgentFamily("myflicker2"), "myflicker");
  assert.equal(live.canonicalAgentFamily("mf"), "myflicker");
  assert.equal(live.canonicalAgentFamily("agentmux"), "myflicker");
  assert.equal(live.formatAgentName("myflicker"), "MyFlicker");
  assert.equal(live.agentColor("myflicker"), "#14b8a6");

  const agentmuxIcon = live.renderBrandIcon("agentmux", "", 14, "#ffffff");
  assert.equal(agentmuxIcon.kind, "image");
  assert.equal(agentmuxIcon.path, MYFLICKER_ICON);

  const routing = new live.LiveRouting();
  routing.syncHerdrPanes([{
    pane: "p-mf",
    terminal: "t-mf",
    status: "working",
    app: "agentmux",
    cwd: "/work/repo",
    title: "myflicker",
    program: { key: "agent", name: "agentmux", agent: true },
  }], []);
  const liveAgent = routing.paneAgentsMap.get("t-mf");
  assert.equal(liveAgent?.family, "myflicker");
  assert.equal(liveAgent?.displayModel, "MyFlicker");
  assert.equal(liveAgent?.iconSpec, null);

  // Other providers keep their own buckets.
  const claude = live.renderBrandIcon("claude", "", 14, "#ffffff");
  assert.equal(claude.kind, "image");
  assert.equal(claude.path, "icons/claude.svg");
});

test("live routing defaults Pi to the bundled SVG while preserving explicit icon overrides", async () => {
  const live = await loadLiveRouting();

  for (const size of [12, 13]) {
    const icon = live.renderBrandIcon("pi", "", size, "#123456");
    assert.equal(icon.kind, "svg");
    assert.equal(icon.path, "mods/chat/icons/providers/pi.svg");
    assert.equal(icon.calls.find((call) => call.method === "size")?.args[0], size);
    assert.deepEqual(plain(icon.calls.find((call) => call.method === "text_color")), {
      method: "text_color",
      args: ["#123456"],
    });
  }

  const explicitBundledPath = live.renderBrandIcon("pi", "", 12, "#654321", {
    kind: "svg",
    path: "icons/pi.svg",
  });
  assert.equal(explicitBundledPath.kind, "svg");
  assert.equal(explicitBundledPath.path, "icons/pi.svg");
  assert.equal(explicitBundledPath.calls.find((call) => call.method === "size")?.args[0], 12);
  assert.deepEqual(plain(explicitBundledPath.calls.find((call) => call.method === "text_color")), {
    method: "text_color",
    args: ["#654321"],
  });

  const explicitCustom = live.renderBrandIcon("pi", "", 13, "#fedcba", {
    kind: "image",
    path: "custom/pi.webp",
  });
  assert.equal(explicitCustom.kind, "image");
  assert.equal(explicitCustom.path, "custom/pi.webp");
  assert.equal(explicitCustom.calls.find((call) => call.method === "size")?.args[0], 13);
  assert.equal(explicitCustom.calls.some((call) => call.method === "text_color"), false);
});

test("a command provider renders normalized cards with the MyFlicker icon and live match", async () => {
  const { exec, calls } = commandStub(JSON.stringify(warmGroupPayload()));
  const { fetchCustomProvider } = await loadProviderModules(herdrStub({ exec }));

  const group = await fetchCustomProvider(myflickerSpec());

  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "/tmp/home/bin/my-credits");
  assert.deepEqual(plain(calls[0].args), ["--json"]);

  assert.equal(group.available, true);
  assert.equal(group.isCustom, true);
  assert.equal(group.id, "myflicker");
  assert.equal(group.title, "MyFlicker");
  assert.equal(group.liveMatch, "myflicker");
  assert.deepEqual(plain(group.icon), { kind: "image", path: MYFLICKER_ICON });
  assert.equal(group.error, null);
  assert.equal(group.setupRequired, false);

  assert.equal(group.cards.length, 1);
  const card = group.cards[0];
  assert.equal(card.title, "you@example.com");
  assert.equal(card.badge, "Pro");
  assert.equal(card.liveMatch, "myflicker");
  assert.equal(card.rows.length, 1);
  assert.deepEqual(plain(card.rows[0]), {
    label: "Credits",
    rightText: "$12.00 / $20.00",
    pct: 60,
    resetsAt: "2026-02-01T00:00:00Z",
    subText: "monthly",
  });

  // The bundled glyph is picked up by id alone: no private icon wiring needed.
  const auto = await fetchCustomProvider(myflickerSpec({ icon: undefined }));
  assert.deepEqual(plain(auto.icon), { kind: "image", path: MYFLICKER_ICON });

  // Unrelated ids keep the monochrome relay probe.
  const unknown = await fetchCustomProvider({
    id: "local-billing",
    type: "command",
    command: "/tmp/home/bin/local-billing",
  });
  assert.deepEqual(plain(unknown.icon), {
    kind: "svg",
    path: "mods/usage-meter/providers/relay.svg",
  });
});

test("setupRequired carries its onboarding message and only safe copy/url recovery actions", async () => {
  const { exec } = commandStub(
    JSON.stringify({
      available: true,
      setupRequired: true,
      setupMessage: "Sign in to your local credits CLI, then refresh.",
      actions: [
        { id: "copy-login", kind: "copy", label: "Copy login command", text: "my-credits login" },
        { id: "open-usage", kind: "url", label: "Open usage", url: "https://example.com/account/usage" },
        { id: "bad-url", kind: "url", label: "Bad", url: "javascript:alert(1)" },
        { id: "sneaky", kind: "paste_token_file", label: "Run", command: "/bin/sh" },
      ],
    }),
  );
  const { fetchCustomProvider } = await loadProviderModules(herdrStub({ exec }));

  const group = await fetchCustomProvider(myflickerSpec());

  assert.equal(group.setupRequired, true);
  assert.equal(group.setupExpired, false);
  assert.equal(group.setupMessage, "Sign in to your local credits CLI, then refresh.");
  assert.equal(group.cards.length, 0);

  // Output may offer copy/url but never a program to run; unsafe URLs are dropped.
  assert.deepEqual(plain(group.actions.map((action) => action.id)), ["copy-login", "open-usage"]);
  assert.deepEqual(plain(group.actions.map((action) => action.kind)), ["copy", "url"]);
  assert.equal(group.actions[0].text, "my-credits login");
  assert.equal(group.actions[1].url, "https://example.com/account/usage");
});

test("setupExpired keeps onboarding buttons declared only in custom-providers.json", async () => {
  const { exec } = commandStub(JSON.stringify({ available: true, setupExpired: true }));
  const { fetchCustomProvider } = await loadProviderModules(herdrStub({ exec }));

  const group = await fetchCustomProvider(
    myflickerSpec({
      actions: [{ id: "refresh", kind: "copy", label: "Copy refresh command", text: "my-credits refresh" }],
    }),
  );

  assert.equal(group.setupExpired, true);
  assert.equal(group.setupRequired, false);
  assert.equal(group.cards.length, 0);
  assert.equal(group.actions.length, 1);
  assert.equal(group.actions[0].id, "refresh");
  assert.equal(group.actions[0].kind, "copy");
  assert.equal(group.actions[0].text, "my-credits refresh");
});

test("transient command failures keep the last warm card with the new error", async () => {
  const warmExec = commandStub(JSON.stringify(warmGroupPayload()));
  const warm = await (await loadProviderModules(herdrStub({ exec: warmExec.exec }))).fetchCustomProvider(
    myflickerSpec(),
  );
  assert.equal(warm.cards.length, 1);

  const failedExec = commandStub("", 2);
  const providers = await loadProviderModules(herdrStub({ exec: failedExec.exec }));
  const failed = await providers.fetchCustomProvider(myflickerSpec());

  assert.equal(failed.available, true);
  assert.match(failed.error, /boom|exited with code 2/);
  assert.equal(failed.cards.length, 0);

  const merged = providers.mergeWarmGroup(warm, failed);
  assert.equal(merged.cards.length, 1);
  assert.equal(merged.cards[0].rows[0].pct, 60);
  assert.equal(merged.error, failed.error);
  // The age label keeps reporting the last real reading, not the failed attempt.
  assert.equal(merged.fetchedAt, warm.fetchedAt);

  // Invalid JSON and setup states are failures of a different kind.
  const { exec: badJsonExec } = commandStub("not json at all");
  const badJson = await (await loadProviderModules(herdrStub({ exec: badJsonExec }))).fetchCustomProvider(
    myflickerSpec(),
  );
  assert.equal(badJson.error, "Custom command did not return valid JSON");
  assert.equal(providers.mergeWarmGroup(warm, badJson).cards.length, 1);

  const setup = providers.normalizeGroupPayload({ available: true, setupRequired: true }, myflickerSpec());
  assert.equal(providers.mergeWarmGroup(warm, setup), setup);
  assert.equal(providers.mergeWarmGroup(null, failed), failed);
});

test("usage popover reconciles warm cards and owns setup drawers", async () => {
  const usageSrc = await readFile(new URL("../mods/usage-meter/usage.js", import.meta.url), "utf8");

  // Custom command providers always reconcile; built-ins only on non-forced refreshes.
  assert.match(usageSrc, /mergeWarmGroup\(this\.groups\.get\(id\), group\)/);
  assert.match(usageSrc, /!force \|\| id === "antigravity" \? mergeWarmGroup\(prev, group\) : group/);
  // setupRequired/setupExpired show the onboarding drawer even without cards.
  assert.match(
    usageSrc,
    /const showActionDrawer =\s*hasOnboarding && \(group\.setupRequired \|\| group\.setupExpired \|\| isExpanded\);/,
  );
});
