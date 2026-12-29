import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { AcpAdapter } from "./acp-adapter.js";
import { enhanceAcpRewindAdapter } from "./acp-rewind.js";
import { enhanceAgyAdapter } from "./agy-orchestrator.js";
import { enhanceCodexAsyncQuestionsAdapter } from "./codex-async-questions.js";
import { enhanceCodexRewindAdapter } from "./codex-rewind.js";
import { enhanceCodexAdapter } from "./codex-subagents.js";
import { enhanceClaudeRewindAdapter } from "./claude-rewind.js";
import { enhancePiRewindAdapter } from "./pi-rewind.js";
import { enhanceAgyRewindAdapter } from "./agy-rewind.js";

const CODEX_ASYNC_QUESTIONS_ENV = "HERDR_CHAT_CODEX_ASYNC_QUESTIONS";

function defaultAppHome() {
  return process.env.HERDR_APP_HOME || join(homedir(), ".config", "herdr-app");
}

export function appHomeFromArgs(argv = process.argv.slice(2)) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") break;
    if (arg.startsWith("--app-home=")) return arg.slice("--app-home=".length);
    if (arg === "--app-home" && typeof argv[index + 1] === "string" && argv[index + 1] !== "--") return argv[index + 1];
  }
  return undefined;
}

function registryModuleUrl(appHome) {
  const sourceModule = fileURLToPath(new URL("../../providers/registry.mjs", import.meta.url));
  if (existsSync(sourceModule)) return pathToFileURL(sourceModule);

  const installedModule = join(appHome ?? defaultAppHome(), "data", "quartz", "providers", "registry.mjs");
  if (existsSync(installedModule)) return pathToFileURL(installedModule);
  throw new Error(`Cannot find the shared provider registry at ${sourceModule} or ${installedModule}`);
}

function rewindModuleUrl(configHome) {
  const sourceRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const sourceLoader = join(sourceRoot, "runtime", "herdr-chat", "host", "providers-loader.js");
  const sourceModule = join(sourceRoot, "mods", "chat", "rewind.js");
  if (existsSync(sourceLoader) && existsSync(sourceModule)) return pathToFileURL(sourceModule).href;

  const installedModule = join(configHome, "mods", "chat", "rewind.js");
  if (existsSync(installedModule)) return pathToFileURL(installedModule).href;
  return null;
}

function commandName(executable) {
  return basename(executable).replace(/\.(exe|cmd)$/i, "");
}

function spawnCommand(requested, matchName, executable) {
  return requested == null || requested === matchName ? executable : requested;
}

function readJsonObject(file) {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function hasSettingsCommand(settings, providerId) {
  const command = settings[providerId]?.command;
  return typeof command === "string" && Boolean(command);
}

/** Load registry metadata and create native or external ACP host factories. */
export async function loadProviderFactories({ appHome, nativeHooks = {} } = {}) {
  // The Primary Chat host consumes this one-shot marker before it launches any
  // provider or delegated host, so neither can inherit the opt-in accidentally.
  const codexAsyncQuestionsEnabled = process.env[CODEX_ASYNC_QUESTIONS_ENV] === "1";
  delete process.env[CODEX_ASYNC_QUESTIONS_ENV];
  const registryUrl = registryModuleUrl(appHome);
  const { autoDiscoveredCommand, effectiveProviderCommand, loadProviderRegistry } = await import(registryUrl.href);
  const providers = loadProviderRegistry(appHome === undefined ? {} : { appHome });
  const configHome = appHome ?? defaultAppHome();
  const rewindHelpersUrl = rewindModuleUrl(configHome);
  const rewindAliasesFile = join(configHome, "data", "herdr-chat", "rewind-session-aliases.json");
  const installedConfig = readJsonObject(join(configHome, "mods", "chat", "config.json"));
  const settings = readJsonObject(join(configHome, "data", "herdr-chat", "settings.json"));
  const providerDocument = readJsonObject(join(configHome, "data", "quartz", "providers.json"));
  const userProviders = new Map((Array.isArray(providerDocument.providers) ? providerDocument.providers : [])
    .filter((provider) => provider && typeof provider === "object" && !Array.isArray(provider) && typeof provider.id === "string")
    .map((provider) => [provider.id, provider]));
  const factories = {};
  for (const provider of providers) {
    const discovered = autoDiscoveredCommand(provider);
    const executable = discovered ?? effectiveProviderCommand(provider);
    const command = commandName(executable);
    const installedCommand = typeof installedConfig[provider.id] === "string" && installedConfig[provider.id]
      ? installedConfig[provider.id]
      : null;
    const settingsCommand = hasSettingsCommand(settings, provider.id);
    const userProvider = userProviders.get(provider.id);
    const hasUserExecutableOverride = Boolean(userProvider && Object.hasOwn(userProvider, "command"))
      || typeof provider.commandEnv === "string" && Boolean(process.env[provider.commandEnv]?.trim())
      || Boolean(discovered);
    const createCommand = (requested) => {
      if (!settingsCommand && hasUserExecutableOverride && installedCommand
        && requested === installedCommand && executable !== installedCommand) return executable;
      // When a user-local executable (such as MyFlicker 2.x at ~/.myflicker/bin/myflicker)
      // is auto-discovered and no explicit settings/env/registry override exists, upgrade
      // any same-name PATH path passed by an older client cache instead of spawning legacy CLI.
      if (!settingsCommand && discovered && requested && commandName(requested) === command
        && executable !== requested) return executable;
      return spawnCommand(requested, command, executable);
    };
    const hook = nativeHooks[provider.id];

    if (hook) {
      factories[provider.id] = {
        ...provider,
        command,
        executable,
        create: (opts = {}) => {
          const adapter = hook.create({ ...opts, command: createCommand(opts.command) });
          adapter.id = provider.id;
          adapter.name = provider.label;
          if (provider.id === "codex") {
            const enhanced = enhanceCodexAdapter(adapter);
            const withQuestions = codexAsyncQuestionsEnabled ? enhanceCodexAsyncQuestionsAdapter(enhanced) : enhanced;
            return enhanceCodexRewindAdapter(withQuestions);
          }
          if (provider.id === "claude") {
            return enhanceClaudeRewindAdapter(adapter, {
              stateFile: rewindAliasesFile,
              rewindModuleUrl: rewindHelpersUrl,
            });
          }
          if (provider.id === "pi") return enhancePiRewindAdapter(adapter);
          if (provider.id === "agy") {
            const enhanced = enhanceAgyAdapter(adapter);
            enhanceAgyRewindAdapter(enhanced);
            return enhanceAcpRewindAdapter(enhanced, {
              provider: "agy",
              stateFile: rewindAliasesFile,
              rewindModuleUrl: rewindHelpersUrl,
            });
          }
          return adapter;
        },
        tuiSession: hook.tuiSession,
      };
      continue;
    }

    if (provider.transport !== "acp") continue;
    const tuiSession = (query) => {
      if (typeof query?.label === "string" && query.label) return { session: query.label };
      throw new Error(`The ${provider.label} terminal does not report an ACP session reference.`);
    };
    factories[provider.id] = {
      ...provider,
      command,
      executable,
      create: (opts = {}) => {
        const adapter = new AcpAdapter({
          ...provider,
          ...opts,
          id: provider.id,
          name: provider.label,
          command: createCommand(opts.command),
        });
        if (provider.id === "myflicker") {
          return enhanceAcpRewindAdapter(adapter, {
            provider: "myflicker",
            stateFile: rewindAliasesFile,
            rewindModuleUrl: rewindHelpersUrl,
          });
        }
        return adapter;
      },
      tuiSession,
    };
  }
  return factories;
}
