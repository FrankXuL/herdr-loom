/**
 * Antigravity Orchestrator enhancement layer.
 *
 * Antigravity's Orchestrator model pairs a Planner model with an Executor model
 * inside a single Antigravity Chat session. The bundled `agy acp` process does
 * not expose planner/executor `configOptions`, and ADR-0001 keeps the bundled
 * host (`runtime/herdr-chat/host/main.js`) untouched, so this module wraps the
 * native `AgyAdapter` instance in `providers-loader.js`:
 *
 * - repairs live `usage_update` refreshes and model/mode catalog updates;
 * - clears stale thinking state and reports Orchestrator models accurately;
 * - bridges Planner/Executor selection through the user's Antigravity CLI
 *   `settings.json` with atomic writes and an idle ACP reconnect;
 * - publishes `capabilities.orchestrator` and handles `/orchestrator`;
 * - presents `exit_plan_mode` / `enter_plan_mode` / `update_steps` tools and
 *   synchronizes the plan strip.
 *
 * `Orchestrator`, `Planner`, and `Executor` are scoped strictly to Antigravity's
 * internal dual-model execution inside one Antigravity Chat.
 */
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { acpTurnResult, acpUserMessage } from "./acp-adapter.js";

const enhancedAdapters = new WeakSet();

const ORCHESTRATOR_DEFAULTS = {
  neon: {
    planner: { family: "neon", display: "Gemini Neon High" },
    executor: { family: "helium", display: "Gemini Helium High" },
  },
  carbon: {
    planner: { family: "carbon", display: "Gemini Carbon High" },
    executor: { family: "hydrogen", display: "Gemini Hydrogen High" },
  },
};

const ROLE_FAMILIES = {
  planner: {
    gemini: new Set(["neon", "carbon"]),
    claude: new Set(["opus"]),
  },
  executor: {
    gemini: new Set(["helium", "hydrogen", "neon"]),
    claude: new Set(["sonnet"]),
  },
};

const STEP_LIST_KEYS = [
  "steps", "Steps", "items", "Items", "entries", "Entries",
  "todos", "Todos", "tasks", "Tasks", "plan", "Plan",
];

let tempCounter = 0;

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const errText = (error) => (error instanceof Error ? error.message : String(error));

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionValues(option) {
  const values = [];
  const visit = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (Array.isArray(item?.options)) visit(item.options);
      else if (Array.isArray(item?.values)) visit(item.values);
      else if (typeof item?.value === "string") values.push(item);
    }
  };
  visit(option?.options);
  return values;
}

function settingsPath() {
  const override = text(process.env.AGY_SETTINGS_PATH);
  return override ?? join(homedir(), ".gemini", "antigravity-cli", "settings.json");
}

function readSettingsSync(file = settingsPath()) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { value: {}, raw: null };
    return { value: {}, raw: null, error };
  }
  try {
    const value = JSON.parse(raw);
    if (!isPlainObject(value)) return { value: {}, raw, error: new Error("the settings root is not a JSON object") };
    return { value, raw };
  } catch (error) {
    return { value: {}, raw, error };
  }
}

async function writeJsonAtomic(file, data) {
  const temporary = `${file}.${process.pid}.${++tempCounter}.tmp`;
  let mode = null;
  try {
    const info = await stat(file);
    if (info.isFile()) mode = info.mode & 0o777;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      ...(mode != null ? { mode } : {}),
    });
    if (mode != null) await chmod(temporary, mode);
    await rename(temporary, file);
  } catch (error) {
    try { await unlink(temporary); } catch {}
    throw error;
  }
}

/** Detect Orchestrator models by id or display name. */
export function isOrchestratorModel(value) {
  const candidate = text(value);
  if (!candidate) return false;
  return /^gemini-pro-orchestrator/i.test(candidate) || /\borchestrator\b/i.test(candidate);
}

function currentModelDescriptor(adapter) {
  const option = adapter.configOpt?.("model");
  const id = text(option?.currentValue) ?? text(adapter.currentModelId) ?? "";
  const optionMatch = optionValues(option).find((item) => item.value === id);
  const availableMatch = (Array.isArray(adapter.availableModels) ? adapter.availableModels : [])
    .find((model) => model?.modelId === id);
  const name = text(optionMatch?.name) ?? text(availableMatch?.name) ?? id;
  return { id, name };
}

function isOrchestratorActive(adapter) {
  const { id, name } = currentModelDescriptor(adapter);
  return isOrchestratorModel(id) || isOrchestratorModel(name);
}

function orchestratorVariant(adapter) {
  const { id, name } = currentModelDescriptor(adapter);
  const haystack = `${id} ${name}`;
  if (/carbon/i.test(haystack)) return "carbon";
  return "neon";
}

function catalogModels(adapter) {
  const byValue = new Map();
  for (const model of Array.isArray(adapter.availableModels) ? adapter.availableModels : []) {
    const value = text(model?.modelId);
    if (!value) continue;
    byValue.set(value, { value, label: text(model?.name) ?? value });
  }
  for (const item of optionValues(adapter.configOpt?.("model"))) {
    if (!byValue.has(item.value)) byValue.set(item.value, { value: item.value, label: text(item.name) ?? item.value });
  }
  return [...byValue.values()];
}

function matchesRole(model, role) {
  if (isOrchestratorModel(model.value) || isOrchestratorModel(model.label)) return false;
  const tokens = `${model.value} ${model.label}`.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  const families = ROLE_FAMILIES[role];
  if (!families) return false;
  for (let index = 0; index < tokens.length; index += 1) {
    const vendor = tokens[index];
    if (vendor !== "gemini" && vendor !== "claude") continue;
    const allowed = families[vendor];
    for (let next = index + 1; next < tokens.length; next += 1) {
      if (allowed.has(tokens[next])) return true;
    }
  }
  return false;
}

function compactRoleLabel(label) {
  return String(label ?? "").replace(/^(?:Gemini|Google|Anthropic|Claude)\s+/i, "").trim();
}

function matchSavedModel(models, raw) {
  const wanted = text(raw);
  if (!wanted) return null;
  const lower = wanted.toLowerCase();
  const key = (value) => String(value ?? "").trim().toLowerCase();
  return models.find((model) => key(model.value) === lower)
    ?? models.find((model) => key(model.label) === lower)
    ?? models.find((model) => key(model.label).replace(/\s+/g, "-") === lower)
    ?? models.find((model) => key(model.value).replace(/[-_]+/g, "-") === lower)
    ?? null;
}

function defaultRoleOption(role, variant, models) {
  const defaults = ORCHESTRATOR_DEFAULTS[variant] ?? ORCHESTRATOR_DEFAULTS.neon;
  const spec = defaults[role];
  const family = new RegExp(spec.family, "i");
  const matches = models.filter((model) => matchesRole(model, role) && family.test(`${model.value} ${model.label}`));
  const preferred = matches.find((model) => /high/i.test(`${model.value} ${model.label}`)) ?? matches[0];
  return preferred ?? { value: spec.display, label: spec.display };
}

function resolveRole(role, raw, variant, models) {
  const matched = matchSavedModel(models, raw);
  if (matched) return matched;
  const custom = text(raw);
  if (custom) return { value: custom, label: custom };
  return defaultRoleOption(role, variant, models);
}

function roleOptions(role, models, current) {
  const options = models.filter((model) => matchesRole(model, role))
    .map((model) => ({ value: model.value, label: model.label }));
  if (current && !options.some((option) => option.value === current.value)) {
    options.push({ value: current.value, label: current.label });
  }
  return options;
}

function orchestratorCapability(adapter) {
  const settings = readSettingsSync().value;
  const configured = isPlainObject(settings?.orchestrator) ? settings.orchestrator : {};
  const models = catalogModels(adapter);
  const active = isOrchestratorActive(adapter);
  const variant = orchestratorVariant(adapter);
  const planner = resolveRole("planner", configured.planner, variant, models);
  const executor = resolveRole("executor", configured.executor, variant, models);
  return {
    active,
    planner: planner.value,
    executor: executor.value,
    label: `${compactRoleLabel(planner.label)} → ${compactRoleLabel(executor.label)}`,
    planners: roleOptions("planner", models, planner),
    executors: roleOptions("executor", models, executor),
  };
}

function thoughtLevels(adapter) {
  return optionValues(adapter.configOpt?.("thought_level"))
    .map((item) => item.value)
    .filter((value) => typeof value === "string" && value.length > 0);
}

function supportsBusySteering(version) {
  const match = typeof version === "string" && version.match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!match) return false;
  const actual = match.slice(1).map(Number);
  const minimum = [1, 5, 13];
  for (let index = 0; index < minimum.length; index += 1) {
    if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
  }
  return true;
}

function dynamicCapabilities(adapter, baseCapabilities, canSteer = false) {
  const active = isOrchestratorActive(adapter);
  const configLoaded = Array.isArray(adapter.configOptions) && adapter.configOptions.length > 0;
  const fallbackLevels = Array.isArray(baseCapabilities.thinkingLevels) ? baseCapabilities.thinkingLevels : [];
  const levels = active ? [] : configLoaded ? thoughtLevels(adapter) : fallbackLevels;
  return {
    ...baseCapabilities,
    // Agy versions before 1.5.13 may terminate the session when a prompt is
    // submitted during an active turn. Unknown versions stay on the safe path.
    steer: canSteer,
    thinkingLevels: levels,
    ...(Array.isArray(adapter.availableModes) && adapter.availableModes.length
      ? { permissionModes: adapter.availableModes }
      : {}),
    orchestrator: orchestratorCapability(adapter),
  };
}

function coerceArgs(args) {
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return { text: args };
    }
  }
  return isPlainObject(args) ? args : {};
}

function firstLineText(value, max = 80) {
  const line = String(value ?? "").split(/\r?\n/)[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function normalizeStepStatus(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (["completed", "complete", "done", "finished", "success", "succeeded"].includes(value)) return "completed";
  if (["in_progress", "in-progress", "in progress", "inprogress", "active", "running", "started"].includes(value)) return "in_progress";
  return "pending";
}

function stepFromString(value) {
  let stepText = String(value ?? "").trim();
  if (!stepText) return null;
  let status = "pending";
  if (/^[-*]\s*\[[xX]\]\s*/.test(stepText)) {
    status = "completed";
    stepText = stepText.replace(/^[-*]\s*\[[xX]\]\s*/, "");
  } else if (/^[-*]\s*\[\s*\]\s*/.test(stepText)) {
    stepText = stepText.replace(/^[-*]\s*\[\s*\]\s*/, "");
  }
  stepText = stepText.replace(/^\d+[.)]\s*/, "").replace(/^[-*•]\s*/, "").trim();
  return stepText ? { text: stepText, status } : null;
}

function normalizeStep(item) {
  if (typeof item === "string") return stepFromString(item);
  if (!isPlainObject(item)) return null;
  const stepText = text(item.text) ?? text(item.content) ?? text(item.title)
    ?? text(item.Description) ?? text(item.description)
    ?? text(item.Step) ?? text(item.step)
    ?? text(item.name) ?? text(item.Name)
    ?? text(item.Task) ?? text(item.task);
  if (!stepText) return null;
  let status;
  if (item.completed === true || item.done === true) status = "completed";
  else status = normalizeStepStatus(item.status ?? item.Status ?? item.state ?? item.State);
  return { text: stepText, status };
}

function extractSteps(rawArgs) {
  let value = rawArgs;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) || isPlainObject(parsed)) value = parsed;
    } catch {}
  }
  if (Array.isArray(value)) return value.map(normalizeStep).filter(Boolean);
  const args = coerceArgs(value);
  if (!isPlainObject(args)) return [];
  let hasListField = false;
  for (const key of STEP_LIST_KEYS) {
    const candidate = args[key];
    if (!Array.isArray(candidate)) continue;
    hasListField = true;
    const steps = candidate.map(normalizeStep).filter(Boolean);
    if (steps.length) return steps;
  }
  if (hasListField) return [];
  for (const key of ["plan", "Plan"]) {
    const candidate = args[key];
    if (typeof candidate === "string" && candidate.trim()) {
      const steps = candidate.split(/\r?\n/).map(stepFromString).filter(Boolean);
      if (steps.length) return steps;
    } else if (isPlainObject(candidate)) {
      const nested = extractSteps(candidate);
      if (nested.length) return nested;
    }
  }
  for (const key of ["text", "Text", "content", "Content", "summary", "Summary"]) {
    const candidate = args[key];
    if (typeof candidate === "string" && candidate.trim()) {
      const steps = candidate.split(/\r?\n/).map(stepFromString).filter(Boolean);
      if (steps.length) return steps;
    }
  }
  return [];
}

function extractPlanText(rawArgs) {
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) return "";
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object") return extractPlanText(parsed);
    } catch {}
    return trimmed;
  }
  if (Array.isArray(rawArgs)) {
    const steps = rawArgs.map(normalizeStep).filter(Boolean);
    if (steps.length) {
      return steps.map((step) => `${step.status === "completed" ? "- [x]" : "- [ ]"} ${step.text}`).join("\n");
    }
    return "";
  }
  const args = coerceArgs(rawArgs);
  for (const key of ["Plan", "plan", "PlanText", "planText", "Markdown", "markdown", "Content", "content", "Body", "body", "Summary", "summary", "text", "Text"]) {
    const candidate = args[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  const steps = extractSteps(args);
  if (steps.length) {
    return steps.map((step) => `${step.status === "completed" ? "- [x]" : step.status === "in_progress" ? "- [ ] (in progress)" : "- [ ]"} ${step.text}`).join("\n");
  }
  for (const key of ["plan", "Plan", "result", "Result"]) {
    if (isPlainObject(args[key])) {
      const nested = extractPlanText(args[key]);
      if (nested) return nested;
    }
  }
  return "";
}

function planReviewNote(rawArgs) {
  const args = coerceArgs(rawArgs);
  return text(args.Task) ?? text(args.task) ?? text(args.Prompt) ?? text(args.prompt)
    ?? text(args.Description) ?? text(args.description)
    ?? text(args.Title) ?? text(args.title)
    ?? text(args.Plan) ?? text(args.plan) ?? "";
}

function normalizeToolName(value) {
  return String(value ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function isUpdateStepsName(value) {
  const name = text(value);
  if (!name) return false;
  return normalizeToolName(name).replace(/_/g, "") === "updatesteps";
}

function stepProgress(args) {
  const steps = extractSteps(args);
  const done = steps.filter((step) => step.status === "completed").length;
  const current = steps.find((step) => step.status === "in_progress")
    ?? steps.find((step) => step.status === "pending")
    ?? steps[steps.length - 1]
    ?? null;
  return { steps, done, total: steps.length, summary: current?.text ?? "" };
}

function resolveRoleOption(capability, role, rawValue) {
  const options = role === "planner" ? capability.planners : capability.executors;
  const wanted = String(rawValue ?? "").trim().toLowerCase();
  const key = (value) => String(value ?? "").trim().toLowerCase();
  return options.find((option) => key(option.value) === wanted)
    ?? options.find((option) => key(option.label) === wanted)
    ?? options.find((option) => key(option.label).replace(/\s+/g, "-") === wanted)
    ?? null;
}

function parseOrchestratorCommand(raw) {
  const match = /^\/orchestrator(?:\s+([\s\S]*))?$/i.exec(raw);
  if (!match) return null;
  const rest = (match[1] ?? "").trim();
  if (!rest) return { kind: "show" };
  const pairMatch = /^pair(?:\s+([\s\S]+))?$/i.exec(rest);
  if (pairMatch) {
    const parts = (pairMatch[1] ?? "").split("|").map((part) => part.trim());
    if (parts.length !== 2 || !parts[0] || !parts[1]) return { kind: "invalid" };
    return { kind: "set_pair", planner: parts[0], executor: parts[1] };
  }
  const roleMatch = /^(planner|executor)(?:\s+([\s\S]+))?$/i.exec(rest);
  if (!roleMatch) return { kind: "invalid" };
  const role = roleMatch[1].toLowerCase();
  const value = (roleMatch[2] ?? "").trim();
  return value ? { kind: "set", role, value } : { kind: "picker", role };
}

async function persistOrchestratorSettings(adapter, updates) {
  const normalized = updates?.role
    ? { [updates.role]: { value: updates.value, label: updates.label } }
    : (updates ?? {});
  const file = settingsPath();
  const current = readSettingsSync(file);
  if (current.error) throw new Error(`${file}: ${errText(current.error)}`);
  const data = current.value;
  const orchestrator = isPlainObject(data.orchestrator) ? { ...data.orchestrator } : {};
  const active = isOrchestratorActive(adapter);
  if (normalized.planner) orchestrator.planner = normalized.planner.value;
  if (normalized.executor) orchestrator.executor = normalized.executor.value;
  data.orchestrator = orchestrator;
  if (active && normalized.planner) {
    const family = roleFamily(`${normalized.planner.value} ${normalized.planner.label}`);
    if (family) data.model = family === "carbon" ? "Orchestrator (Carbon)" : "Orchestrator (Neon)";
  }
  await writeJsonAtomic(file, data);
}

function liveModelId(adapter) {
  return text(adapter.configOpt?.("model")?.currentValue) ?? text(adapter.currentModelId) ?? null;
}

function liveModeId(adapter) {
  return text(adapter.configOpt?.("mode")?.currentValue) ?? text(adapter.currentModeId) ?? null;
}

function roleFamily(value) {
  const tokens = String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/);
  if (tokens.includes("neon")) return "neon";
  if (tokens.includes("carbon")) return "carbon";
  return null;
}

function roleLabel(capability, role, value) {
  const options = role === "planner" ? capability.planners : capability.executors;
  return options.find((option) => option.value === value)?.label ?? value ?? "";
}

function orchestratorModelIdForVariant(adapter, variant) {
  const models = catalogModels(adapter);
  const wantedName = variant === "carbon" ? "Orchestrator (Carbon)" : "Orchestrator (Neon)";
  const byName = models.find((model) => String(model.label).trim().toLowerCase() === wantedName.toLowerCase())
    ?? models.find((model) => String(model.value).trim().toLowerCase() === wantedName.toLowerCase());
  if (byName) return byName.value;
  const orchestratorModels = models.filter((model) => isOrchestratorModel(model.value) || isOrchestratorModel(model.label));
  const family = variant === "carbon" ? "carbon" : "neon";
  const byFamily = orchestratorModels.find((model) => new RegExp(`\\b${family}\\b`, "i").test(`${model.value} ${model.label}`));
  if (byFamily) return byFamily.value;
  const candidates = variant === "carbon"
    ? ["gemini-pro-orchestrator", "gemini-pro-orchestrator-carbon"]
    : ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"];
  for (const candidate of candidates) {
    if (models.some((model) => model.value === candidate)) return candidate;
  }
  return candidates[0];
}

function resolveTargetModelId(adapter, { role, nextPlannerValue, nextPlannerLabel, prevModelId }) {
  if (role === "planner") {
    const nextFamily = roleFamily(`${nextPlannerValue} ${nextPlannerLabel}`);
    if (nextFamily && nextFamily !== orchestratorVariant(adapter)) {
      return orchestratorModelIdForVariant(adapter, nextFamily);
    }
  }
  return prevModelId;
}

async function restoreLiveState(adapter, { targetModelId, prevModeId, prevSessionName, sessionId }) {
  if (targetModelId) {
    const currentId = liveModelId(adapter);
    if (String(currentId ?? "") !== String(targetModelId)) {
      try {
        await adapter.setModel?.("antigravity", targetModelId);
      } catch (error) {
        adapter.host?.log?.(`failed to restore Antigravity model ${targetModelId}: ${errText(error)}`);
      }
    }
  }
  if (prevModeId) {
    const currentMode = liveModeId(adapter);
    const modes = Array.isArray(adapter.availableModes) ? adapter.availableModes : [];
    if (currentMode !== prevModeId && (!modes.length || modes.some((mode) => mode?.id === prevModeId))) {
      try {
        await adapter.setPermissionMode?.(prevModeId);
      } catch (error) {
        adapter.host?.log?.(`failed to restore Antigravity permission mode ${prevModeId}: ${errText(error)}`);
      }
    }
  }
  if (prevSessionName) {
    if (sessionId && adapter.titles) adapter.titles.set(sessionId, prevSessionName);
    if (adapter.sessionId && adapter.titles) adapter.titles.set(adapter.sessionId, prevSessionName);
    adapter.emit?.({ type: "session", name: prevSessionName });
  }
}

async function reloadAfterSettingsChange(adapter, { hadExisting, sessionId, prevModeId, prevSessionName, targetModelId, setReloading, afterStopTimeout = false, lifecycleCall }) {
  const callLifecycle = lifecycleCall ?? ((method, ...args) => adapter[method](...args));
  const host = adapter.host;
  let emittedExited = false;
  const trackedHost = host && typeof host === "object"
    ? new Proxy(host, {
      get(target, prop, receiver) {
        if (prop === "emit") {
          return (event) => {
            if (event?.type === "exited") emittedExited = true;
            return target.emit(event);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    })
    : host;
  const beat = setInterval(() => adapter.emit?.({ type: "heartbeat" }), 2000);
  beat?.unref?.();
  setReloading?.(true);
  try {
    if (hadExisting && prevSessionName && sessionId && adapter.titles) adapter.titles.set(sessionId, prevSessionName);
    await callLifecycle("dispose");
    try {
      await callLifecycle("start", hadExisting ? sessionId : null, trackedHost);
    } catch (error) {
      adapter.host = host;
      const failedProc = adapter.proc;
      const stderrTail = typeof failedProc?.stderr === "string" ? failedProc.stderr : "";
      try { await callLifecycle("dispose"); } catch {}
      const message = afterStopTimeout
        ? `Antigravity did not respond after Stop and could not reconnect to the previous session (${errText(error)}). Use /reload to restart Antigravity, or open a new Chat tab.`
        : hadExisting
          ? `Orchestrator settings were saved, but Antigravity could not reload the previous session (${errText(error)}). Use /reload to restart Antigravity, or open a new Chat tab.`
          : `Orchestrator settings were saved, but Antigravity could not restart (${errText(error)}). Use /reload to restart Antigravity.`;
      adapter.emit({ type: "notice", level: "error", source: "host", text: message });
      if (!emittedExited && !adapter.alive) adapter.emit({ type: "exited", code: 1, signal: null, stderrTail });
      return { ok: false, error };
    }
    adapter.host = host;
    await restoreLiveState(adapter, { targetModelId, prevModeId, prevSessionName, sessionId });
    setReloading?.(false);
    adapter.emitConfigState?.();
    return { ok: true };
  } finally {
    setReloading?.(false);
    adapter.host = host;
    clearInterval(beat);
  }
}

async function handleOrchestratorCommand(adapter, raw, { sessionNames, setReloading } = {}) {
  const parsed = parseOrchestratorCommand(raw);
  if (parsed.kind === "invalid") {
    throw new Error("Usage: /orchestrator planner <model> | executor <model> | pair <planner> | <executor>");
  }
  if (parsed.kind === "show" || parsed.kind === "picker") {
    adapter.emitConfigState?.();
    return { disposition: "handled" };
  }
  const capability = orchestratorCapability(adapter);
  const targets = {};
  if (parsed.kind === "set_pair") {
    if (!capability.planners.length) throw new Error("Antigravity exposes no Orchestrator planner options.");
    if (!capability.executors.length) throw new Error("Antigravity exposes no Orchestrator executor options.");
    const plannerTarget = resolveRoleOption(capability, "planner", parsed.planner);
    if (!plannerTarget) {
      throw new Error(`Unknown Orchestrator planner "${parsed.planner}": choose ${capability.planners.map((option) => option.label).join(", ")}`);
    }
    const executorTarget = resolveRoleOption(capability, "executor", parsed.executor);
    if (!executorTarget) {
      throw new Error(`Unknown Orchestrator executor "${parsed.executor}": choose ${capability.executors.map((option) => option.label).join(", ")}`);
    }
    targets.planner = plannerTarget;
    targets.executor = executorTarget;
  } else {
    const options = parsed.role === "planner" ? capability.planners : capability.executors;
    if (!options.length) throw new Error(`Antigravity exposes no Orchestrator ${parsed.role} options.`);
    const target = resolveRoleOption(capability, parsed.role, parsed.value);
    if (!target) {
      throw new Error(`Unknown Orchestrator ${parsed.role} "${parsed.value}": choose ${options.map((option) => option.label).join(", ")}`);
    }
    targets[parsed.role] = target;
  }
  if (!adapter.alive || !adapter.proc) {
    throw new Error("Antigravity is not running. Use /reload to restart it.");
  }
  if (!adapter.sessionId) {
    throw new Error("Antigravity has no session open. Use /reload to restart it.");
  }
  if (adapter.activePrompt) {
    throw new Error("Antigravity is still working: send it after this run, or press Esc to stop.");
  }
  const updates = {};
  if (targets.planner && String(capability.planner) !== String(targets.planner.value)) updates.planner = targets.planner;
  if (targets.executor && String(capability.executor) !== String(targets.executor.value)) updates.executor = targets.executor;
  if (!updates.planner && !updates.executor) {
    adapter.emitConfigState?.();
    return { disposition: "handled" };
  }
  const prevWasOrchestrator = isOrchestratorActive(adapter);
  const prevModelId = liveModelId(adapter);
  const prevModeId = liveModeId(adapter);
  const sessionId = adapter.sessionId;
  const prevSessionName = text(sessionId ? sessionNames?.get(sessionId) : undefined)
    ?? text(sessionId ? adapter.titles?.get(sessionId) : undefined)
    ?? null;
  try {
    await persistOrchestratorSettings(adapter, updates);
  } catch (error) {
    adapter.emit({
      type: "notice",
      level: "error",
      source: "host",
      text: `Orchestrator settings could not be saved: ${errText(error)}. The previous settings are unchanged.`,
    });
    return { disposition: "handled" };
  }
  const updatedCapability = orchestratorCapability(adapter);
  if (!prevWasOrchestrator) {
    adapter.emit({ type: "capabilities", capabilities: { orchestrator: updatedCapability } });
    return { disposition: "handled" };
  }
  const hadExisting = Boolean(sessionId) && adapter.fresh !== true;
  const nextPlannerValue = updatedCapability.planner;
  const nextPlannerLabel = roleLabel(updatedCapability, "planner", nextPlannerValue);
  const role = updates.planner ? "planner" : "executor";
  const targetModelId = resolveTargetModelId(adapter, { role, nextPlannerValue, nextPlannerLabel, prevModelId });
  await reloadAfterSettingsChange(adapter, { hadExisting, sessionId, prevModeId, prevSessionName, targetModelId, setReloading });
  return { disposition: "handled" };
}

/**
 * Wrap the native `AgyAdapter` instance in place (mirroring `enhanceCodexAdapter`).
 */
export function enhanceAgyAdapter(adapter) {
  if (!adapter || typeof adapter !== "object"
    || typeof adapter.prompt !== "function"
    || typeof adapter.onNotification !== "function") {
    return adapter;
  }
  if (enhancedAdapters.has(adapter)) return adapter;
  enhancedAdapters.add(adapter);

  const baseCapabilities = isPlainObject(adapter.capabilities) ? { ...adapter.capabilities } : {};
  const sessionNames = new Map();
  let agyVersion = null;
  let logicalPrompt = null;
  const originalEmit = adapter.emit.bind(adapter);
  adapter.emit = function wrappedEmit(event) {
    if (event?.type === "version") agyVersion = text(event.version) ?? null;
    if (event?.type === "exited") {
      rejectPendingSteers(logicalPrompt, new Error("Antigravity exited before the steering prompt was accepted."));
      logicalPrompt = null;
    }
    if (event?.type === "session") {
      const id = text(event.id) ?? text(adapter.sessionId);
      if (id && typeof event.name === "string" && event.name.trim()) sessionNames.set(id, event.name.trim());
    }
    const result = originalEmit(event);
    if (event?.type === "version") {
      originalEmit({ type: "capabilities", capabilities: { steer: supportsBusySteering(agyVersion) } });
    }
    return result;
  };
  Object.defineProperty(adapter, "capabilities", {
    configurable: true,
    enumerable: true,
    get() { return dynamicCapabilities(adapter, baseCapabilities, supportsBusySteering(agyVersion)); },
  });

  const originalModelInfo = typeof adapter.modelInfo === "function" ? adapter.modelInfo.bind(adapter) : null;
  adapter.modelInfo = function wrappedModelInfo() {
    const info = originalModelInfo
      ? originalModelInfo()
      : { provider: "antigravity", id: adapter.currentModelId ?? "default", name: adapter.currentModelId ?? "default" };
    if (isOrchestratorActive(adapter)) return { ...info, reasoning: false };
    return info;
  };

  let reloadingOrchestrator = false;
  let stopRecovery = null;
  let stopRecoveryPromise = null;
  let stopRecoveryLifecycleDepth = 0;
  const clearStopRecovery = () => {
    if (stopRecovery?.timer) clearTimeout(stopRecovery.timer);
    stopRecovery = null;
  };
  const rejectPendingSteers = (turn, reason) => {
    if (!turn) return;
    for (const pending of turn.pendingSteers ?? []) {
      if (pending.acknowledged || pending.cancelled) continue;
      pending.cancelled = true;
      pending.rejectAck(reason);
    }
  };
  const commitSteer = (turn, pending) => {
    if (pending.acknowledged || pending.cancelled) return;
    if (logicalPrompt !== turn || turn.proc !== adapter.proc || turn.gen !== adapter.promptGen || adapter.aborting) return;
    pending.acknowledged = true;
    const index = turn.pendingSteers.indexOf(pending);
    if (index >= 0) turn.pendingSteers.splice(index, 1);
    if (adapter.mapper?.inAssistant) {
      adapter.emitAll(adapter.mapper.finishTurn({ stopReason: "stop", model: adapter.modelRef() }));
    }
    adapter.emit(acpUserMessage(pending.prompt));
    pending.resolveAck({ disposition: "started" });
  };
  const commitNextSteer = (turn) => {
    const pending = turn.pendingSteers.find((item) => !item.acknowledged && !item.cancelled);
    if (pending) commitSteer(turn, pending);
  };
  const sameStopPrompt = (left, right) => left?.proc === right.proc
    && left.gen === right.gen
    && left.sessionId === right.sessionId
    && left.host === right.host;
  const isCurrentAbortingPrompt = (recovery) => sameStopPrompt(recovery, {
    proc: adapter.proc,
    gen: adapter.promptGen,
    sessionId: adapter.sessionId,
    host: adapter.host,
  }) && adapter.activePrompt && adapter.aborting;
  const originalEmitConfigState = typeof adapter.emitConfigState === "function"
    ? adapter.emitConfigState.bind(adapter)
    : null;
  adapter.emitConfigState = function wrappedEmitConfigState() {
    if (originalEmitConfigState) originalEmitConfigState();
    const active = isOrchestratorActive(adapter);
    const capabilities = {
      thinkingLevels: active ? [] : thoughtLevels(adapter),
      permissionModes: Array.isArray(adapter.availableModes) ? adapter.availableModes : [],
      steer: supportsBusySteering(agyVersion),
    };
    if (!reloadingOrchestrator) capabilities.orchestrator = orchestratorCapability(adapter);
    adapter.emit?.({ type: "capabilities", capabilities });
    if (active) adapter.emit?.({ type: "thinking", level: null });
  };

  const originalListModels = typeof adapter.listModels === "function" ? adapter.listModels.bind(adapter) : null;
  adapter.listModels = async function wrappedListModels(...args) {
    const models = originalListModels ? await originalListModels(...args) : [];
    const capability = orchestratorCapability(adapter);
    return models.map((model) => {
      if (!isOrchestratorModel(model?.id) && !isOrchestratorModel(model?.name)) return model;
      return { ...model, reasoning: false, meta: capability.label || "Planner → Executor" };
    });
  };

  if (adapter.tools && typeof adapter.tools === "object") {
    const baseTools = adapter.tools;
    const basePresent = typeof baseTools.present === "function" ? baseTools.present.bind(baseTools) : null;
    adapter.tools = {
      ...baseTools,
      present(name, args, rel) {
        const normalized = normalizeToolName(name);
        const compact = normalized.replace(/_/g, "");
        if (compact === "exitplanmode") {
          const plan = extractPlanText(args);
          return { title: "Plan handoff", detail: { type: "plan_handoff", plan } };
        }
        if (compact === "enterplanmode") {
          const note = planReviewNote(args);
          return {
            title: `Plan review${note ? ` · ${firstLineText(note, 80)}` : ""}`,
            detail: { type: "plan_review", ...(note ? { note } : {}) },
          };
        }
        if (isUpdateStepsName(name)) {
          const progress = stepProgress(args);
          const title = progress.total
            ? `Steps ${progress.done}/${progress.total}${progress.summary ? ` · ${firstLineText(progress.summary, 60)}` : ""}`
            : "Steps";
          return { title, detail: { type: "step_progress", ...progress } };
        }
        return basePresent ? basePresent(name, args, rel) : null;
      },
    };
  }

  let sawPlanThisTurn = false;
  let lastStepsSignature = null;
  let orchestratorLock = false;
  const stepsArgsByCall = new Map();

  const resetTurnPlanTracking = () => {
    sawPlanThisTurn = false;
    lastStepsSignature = null;
    stepsArgsByCall.clear();
  };

  for (const methodName of ["newSession", "switchSession", "dispose"]) {
    const original = adapter[methodName];
    if (typeof original !== "function") continue;
    adapter[methodName] = async function wrappedLifecycle(...args) {
      if (!stopRecoveryLifecycleDepth && stopRecoveryPromise) {
        try { await stopRecoveryPromise; } catch {}
      }
      clearStopRecovery();
      rejectPendingSteers(logicalPrompt, new Error("Antigravity session changed before the steering prompt was accepted."));
      logicalPrompt = null;
      resetTurnPlanTracking();
      return original.apply(this, args);
    };
  }

  const originalStart = typeof adapter.start === "function" ? adapter.start.bind(adapter) : null;
  if (originalStart) {
    adapter.start = async function wrappedStart(...args) {
      if (!stopRecoveryLifecycleDepth && stopRecoveryPromise) {
        try { await stopRecoveryPromise; } catch {}
      }
      clearStopRecovery();
      rejectPendingSteers(logicalPrompt, new Error("Antigravity reconnected before the steering prompt was accepted."));
      agyVersion = null;
      logicalPrompt = null;
      resetTurnPlanTracking();
      return originalStart(...args);
    };
  }

  const originalSettle = typeof adapter.settle === "function" ? adapter.settle.bind(adapter) : null;
  if (originalSettle) {
    adapter.settle = function wrappedSettle(proc, gen, end, ownSteer = null) {
      const turn = logicalPrompt;
      const finish = (result) => {
        try { return originalSettle(proc, gen, result); }
        finally {
          if (stopRecovery?.proc === proc && stopRecovery.gen === gen) clearStopRecovery();
        }
      };
      if (turn && turn.proc === proc && turn.gen === gen && turn.sessionId === adapter.sessionId) {
        if (turn.outstanding < 1) return;
        if (adapter.aborting) {
          rejectPendingSteers(turn, new Error("Antigravity steering prompt was cancelled by Stop."));
          logicalPrompt = null;
          try { return finish(end); }
          finally { adapter.promptGen += 1; }
        }
        if (ownSteer && !ownSteer.acknowledged) commitSteer(turn, ownSteer);
        else commitNextSteer(turn);
        turn.outstanding -= 1;
        if (end?.error || end?.stopReason === "error") turn.lastError = end;
        if (turn.outstanding > 0) return;
        logicalPrompt = null;
        return finish(turn.lastError ?? end);
      }
      return finish(end);
    };
  }

  const originalAbort = typeof adapter.abort === "function" ? adapter.abort.bind(adapter) : null;
  if (originalAbort) {
    adapter.abort = function wrappedAbort(...args) {
      rejectPendingSteers(logicalPrompt, new Error("Antigravity steering prompt was cancelled by Stop."));
      const recovery = {
        proc: adapter.proc,
        gen: adapter.promptGen,
        sessionId: adapter.sessionId,
        host: adapter.host,
        targetModelId: liveModelId(adapter),
        prevModeId: liveModeId(adapter),
        prevSessionName: text(adapter.sessionId ? sessionNames.get(adapter.sessionId) : undefined)
          ?? text(adapter.sessionId ? adapter.titles?.get(adapter.sessionId) : undefined)
          ?? null,
      };
      const wasActive = Boolean(adapter.activePrompt && recovery.proc && recovery.sessionId && recovery.host);
      const result = originalAbort(...args);
      if (!wasActive || !isCurrentAbortingPrompt(recovery)) return result;
      if (sameStopPrompt(stopRecovery, recovery)) return result;
      clearStopRecovery();
      recovery.timer = setTimeout(() => {
        if (stopRecovery !== recovery || !isCurrentAbortingPrompt(recovery)) {
          if (stopRecovery === recovery) clearStopRecovery();
          return;
        }
        stopRecovery = null;
        const recoveryPromise = Promise.resolve().then(async () => {
          adapter.settle(recovery.proc, recovery.gen, { stopReason: "aborted" });
          const result = await reloadAfterSettingsChange(adapter, {
            hadExisting: true,
            sessionId: recovery.sessionId,
            prevModeId: recovery.prevModeId,
            prevSessionName: recovery.prevSessionName,
            targetModelId: recovery.targetModelId,
            setReloading: (value) => { reloadingOrchestrator = Boolean(value); },
            afterStopTimeout: true,
            lifecycleCall: (method, ...args) => {
              stopRecoveryLifecycleDepth++;
              try { return adapter[method](...args); }
              finally { stopRecoveryLifecycleDepth--; }
            },
          });
          if (!result.ok) throw result.error ?? new Error("Antigravity could not reconnect after Stop.");
        });
        stopRecoveryPromise = recoveryPromise;
        void recoveryPromise.catch((error) => {
          recovery.host?.log?.(`Antigravity recovery after Stop failed: ${errText(error)}`);
        }).finally(() => {
          if (stopRecoveryPromise === recoveryPromise) stopRecoveryPromise = null;
        });
      }, 5000);
      stopRecovery = recovery;
      return result;
    };
  }

  const originalPrompt = adapter.prompt.bind(adapter);
  adapter.prompt = async function wrappedPrompt(prompt) {
    if (stopRecoveryPromise) await stopRecoveryPromise;
    if (orchestratorLock) {
      throw new Error("Antigravity is still switching Orchestrator settings: wait for it to finish.");
    }
    const raw = typeof prompt?.text === "string" ? prompt.text.trim() : "";
    const hasImages = Array.isArray(prompt?.images) && prompt.images.length > 0;
    if (!hasImages && /^\/orchestrator(?:\s|$)/i.test(raw)) {
      orchestratorLock = true;
      try {
        return await handleOrchestratorCommand(adapter, raw, {
          sessionNames,
          setReloading: (value) => { reloadingOrchestrator = Boolean(value); },
        });
      } finally {
        orchestratorLock = false;
      }
    }
    const mode = prompt?.mode;
    const turn = logicalPrompt;
    const canJoinTurn = supportsBusySteering(agyVersion)
      && prompt?.busy === true
      && (mode === "auto" || mode === "steer")
      && adapter.activePrompt
      && !adapter.aborting
      && !(adapter.asks?.size > 0)
      && turn?.proc === adapter.proc
      && turn?.gen === adapter.promptGen
      && turn?.sessionId === adapter.sessionId
      && turn?.outstanding > 0;
    if (canJoinTurn) {
      const proc = turn.proc;
      const sessionId = turn.sessionId;
      const gen = turn.gen;
      const blocks = adapter.promptBlocks(prompt);
      if (!blocks.length) throw new Error("Nothing to send");
      let response;
      let resolveAck;
      let rejectAck;
      const acknowledgment = new Promise((resolve, reject) => {
        resolveAck = resolve;
        rejectAck = reject;
      });
      const pending = { prompt, resolveAck, rejectAck, acknowledged: false, cancelled: false };
      try {
        turn.outstanding += 1;
        response = proc.request("session/prompt", { sessionId, prompt: blocks }, 0);
      } catch (error) {
        turn.outstanding -= 1;
        throw error;
      }
      turn.pendingSteers.push(pending);
      Promise.resolve(response).then(
        (res) => {
          adapter.settle(proc, gen, acpTurnResult(res), pending);
        },
        (error) => {
          if (error?.agentExited) {
            if (!pending.acknowledged) {
              pending.cancelled = true;
              rejectAck(error);
            }
            return;
          }
          if (!pending.acknowledged) {
            pending.cancelled = true;
            const index = turn.pendingSteers.indexOf(pending);
            if (index >= 0) turn.pendingSteers.splice(index, 1);
            turn.outstanding -= 1;
            rejectAck(error);
            return;
          }
          adapter.settle(proc, gen, { stopReason: "error", error: errText(error) }, pending);
        },
      );
      return acknowledgment;
    }
    if (!adapter.activePrompt && adapter.alive && adapter.sessionId) resetTurnPlanTracking();
    if (adapter.activePrompt) return originalPrompt(prompt);
    const turnProc = adapter.proc;
    const turnGen = adapter.promptGen;
    const turnSessionId = adapter.sessionId;
    const nextTurn = turnProc && turnSessionId
      ? { proc: turnProc, gen: turnGen, sessionId: turnSessionId, outstanding: 1, lastError: null, pendingSteers: [] }
      : null;
    logicalPrompt = nextTurn;
    try {
      const result = await originalPrompt(prompt);
      if (result?.disposition !== "started" && logicalPrompt === nextTurn) logicalPrompt = null;
      return result;
    } catch (error) {
      if (logicalPrompt === nextTurn) logicalPrompt = null;
      throw error;
    }
  };

  const originalOnNotification = adapter.onNotification.bind(adapter);
  adapter.onNotification = function wrappedOnNotification(method, params = {}) {
    if (method !== "session/update") return originalOnNotification(method, params);
    const sid = text(params?.sessionId);
    if (adapter.sessionId && sid && sid !== adapter.sessionId) return;
    const update = params?.update;
    const kind = text(update?.sessionUpdate);
    if (kind === "user_message_chunk" && adapter.replayBuffer !== null && adapter.replayBuffer !== undefined) {
      resetTurnPlanTracking();
    }
    if (kind === "session_info_update") {
      const title = text(update?.title);
      if (title && adapter.sessionId) sessionNames.set(adapter.sessionId, title);
    }
    if (kind === "usage_update") {
      const previousUsed = adapter.contextUsed;
      const previousWindow = adapter.contextWindow;
      const result = originalOnNotification(method, params);
      const used = finite(update.used);
      const size = finite(update.size);
      const usedChanged = used !== undefined && adapter.contextUsed !== previousUsed;
      const sizeChanged = size !== undefined && size > 0 && adapter.contextWindow !== previousWindow;
      if (usedChanged || sizeChanged) adapter.emit?.({ type: "usage_update" });
      return result;
    }
    if (kind === "available_models_update") {
      adapter.emit?.({ type: "heartbeat" });
      if (Array.isArray(update.availableModels)) {
        const models = update.availableModels
          .filter((model) => typeof model?.modelId === "string")
          .map((model) => ({ modelId: model.modelId, name: text(model.name) ?? model.modelId }));
        adapter.availableModels = models;
        const modelOption = adapter.configOpt?.("model");
        if (modelOption) modelOption.options = models.map((model) => ({ value: model.modelId, name: model.name }));
      }
      if (typeof update.currentModelId === "string") {
        adapter.currentModelId = update.currentModelId;
        const modelOption = adapter.configOpt?.("model");
        if (modelOption) modelOption.currentValue = update.currentModelId;
      }
      adapter.emitConfigState?.();
      return;
    }
    if (kind === "available_modes_update") {
      adapter.emit?.({ type: "heartbeat" });
      if (Array.isArray(update.availableModes)) {
        adapter.availableModes = update.availableModes
          .filter((mode) => typeof mode?.id === "string")
          .map((mode) => ({
            id: mode.id,
            label: text(mode.name) ?? mode.id,
            ...(text(mode.description) ? { description: mode.description } : {}),
          }));
      }
      if (typeof update.currentModeId === "string") adapter.setModeCache?.(update.currentModeId);
      adapter.emitConfigState?.();
      return;
    }
    if (kind === "plan") sawPlanThisTurn = true;
    const result = originalOnNotification(method, params);
    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = text(update?.toolCallId);
      const known = callId ? stepsArgsByCall.get(callId) : undefined;
      const mapperName = callId ? text(adapter.mapper?.toolsSeen?.get(callId)?.name) : undefined;
      const name = text(update?.name) ?? known?.name ?? mapperName ?? text(update?.title);
      if (isUpdateStepsName(name)) {
        const providedArgs = update?.args ?? update?.rawInput;
        if (callId) {
          stepsArgsByCall.set(callId, {
            name,
            args: providedArgs !== undefined ? providedArgs : known?.args,
          });
        }
        const args = providedArgs !== undefined ? providedArgs : known?.args;
        const steps = extractSteps(args);
        if (steps.length && !sawPlanThisTurn) {
          const signature = JSON.stringify(steps);
          if (signature !== lastStepsSignature) {
            lastStepsSignature = signature;
            const event = { type: "plan", steps };
            if (adapter.replayBuffer !== null && adapter.replayBuffer !== undefined) adapter.replayBuffer.push(event);
            else adapter.emit?.(event);
          }
        }
      }
    }
    return result;
  };

  return adapter;
}
