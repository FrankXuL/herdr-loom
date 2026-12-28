#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assembleFilePreview } from "./assemble-file-preview.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

export function parseAvoidTerms(glossaryMarkdown) {
  const terms = [];
  const seen = new Set();
  for (const line of String(glossaryMarkdown ?? "").split(/\r?\n/)) {
    const match = /^_Avoid_:\s*(.+)$/i.exec(line.trim());
    if (!match) continue;
    for (const raw of match[1].split(",")) {
      const term = raw.trim().toLowerCase();
      if (!term || seen.has(term)) continue;
      seen.add(term);
      terms.push(term);
    }
  }
  return terms;
}

const IDENTIFIER_AVOID_EXCLUSIONS = new Set(["room", "dispatch"]);
const PROTOCOL_IDENTIFIER_ALLOWLIST = new Set(["receiverThreadIds"]);

function splitIdentifierTokens(value) {
  return String(value ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function matchAvoidTerm(tokens, normalized, rawLower, avoidTerms, { skipGeneric = false } = {}) {
  for (const term of avoidTerms) {
    if (skipGeneric && IDENTIFIER_AVOID_EXCLUSIONS.has(term)) continue;
    const termTokens = term.split(/[^a-z0-9]+/).filter(Boolean);
    const slug = termTokens.join("-");
    const spaced = termTokens.join(" ");
    const matched = termTokens.length === 1
      ? tokens.includes(termTokens[0])
      : normalized.includes(spaced) || rawLower.includes(slug);
    if (matched) return term;
  }
  return null;
}

export function checkTestFilenames(filenames, avoidTerms) {
  const failures = [];
  for (const filename of filenames) {
    const normalizedPath = filename.replaceAll("\\", "/");
    const base = path.basename(normalizedPath).toLowerCase();
    const stem = base.replace(/\.(?:test\.)?(?:[mc]?js|py|ts)$/i, "");
    const tokens = stem.split(/[^a-z0-9]+/).filter(Boolean);
    const normalized = tokens.join(" ");
    for (const term of avoidTerms) {
      const termTokens = term.split(/[^a-z0-9]+/).filter(Boolean);
      const slug = termTokens.join("-");
      const spaced = termTokens.join(" ");
      const matched = termTokens.length === 1
        ? tokens.includes(termTokens[0])
        : normalized.includes(spaced) || stem.includes(slug);
      if (matched) {
        failures.push(`tests/${normalizedPath}: filename uses GLOSSARY.md _Avoid_ term "${term}"`);
      }
    }
  }
  return failures;
}

export function checkAvoidIdentifiers(relPath, source, avoidTerms) {
  const failures = [];
  const normalized = relPath.replaceAll("\\", "/");
  const withoutComments = stripComments(source);
  const seen = new Set();

  for (const match of withoutComments.matchAll(/\.id\(\s*(["'`])([^"'`$]+?)(?:\1|\$\{)/g)) {
    const idPrefix = match[2];
    const tokens = splitIdentifierTokens(idPrefix);
    const term = matchAvoidTerm(tokens, tokens.join(" "), idPrefix.toLowerCase(), avoidTerms, { skipGeneric: true });
    if (term) {
      const key = `id:${idPrefix}:${term}`;
      if (!seen.has(key)) {
        seen.add(key);
        failures.push(`${normalized}: element id "${idPrefix}" uses GLOSSARY.md _Avoid_ term "${term}"`);
      }
    }
  }

  const clean = stripCommentsAndStrings(source);
  for (const match of clean.matchAll(/\b(?:function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    const ident = match[1];
    if (PROTOCOL_IDENTIFIER_ALLOWLIST.has(ident)) continue;
    const tokens = splitIdentifierTokens(ident);
    const term = matchAvoidTerm(tokens, tokens.join(" "), ident.toLowerCase(), avoidTerms, { skipGeneric: true });
    if (term) {
      const key = `decl:${ident}:${term}`;
      if (!seen.has(key)) {
        seen.add(key);
        failures.push(`${normalized}: identifier "${ident}" uses GLOSSARY.md _Avoid_ term "${term}"`);
      }
    }
  }

  return failures;
}

export function modsToCheck(changedFiles, existingMods) {
  const available = new Set(existingMods.map((entry) => entry.replaceAll("\\", "/")));
  const selected = new Set();
  if (available.has("mods/chat")) selected.add("mods/chat");
  for (const file of changedFiles) {
    const normalized = String(file).replaceAll("\\", "/");
    if (available.has("mods/wb-file-preview")
      && (normalized.startsWith("mods/ide-editor/")
        || normalized.startsWith("runtime/mermaid/")
        || normalized === "scripts/assemble-file-preview.mjs")) {
      selected.add("mods/wb-file-preview");
    }
    const match = /^mods\/([^/]+)\//.exec(normalized);
    if (!match) continue;
    const modName = match[1];
    if (modName.startsWith("ide-")) continue;
    const modPath = `mods/${modName}`;
    if (available.has(modPath)) selected.add(modPath);
  }
  return [...selected].sort();
}

function advanceStringOrComment(source, index, { allowRegex = false } = {}) {
  const ch = source[index];
  const next = source[index + 1];
  if (ch === "/" && next === "/") {
    const end = source.indexOf("\n", index + 2);
    return end === -1 ? source.length : end + 1;
  }
  if (ch === "/" && next === "*") {
    const end = source.indexOf("*/", index + 2);
    return end === -1 ? source.length : end + 2;
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    for (let i = index + 1; i < source.length; i++) {
      if (source[i] === "\\") {
        i += 1;
        continue;
      }
      if (ch === "`" && source[i] === "$" && source[i + 1] === "{") {
        let depth = 1;
        for (i += 2; i < source.length && depth > 0; i++) {
          const inner = advanceStringOrComment(source, i, { allowRegex: true });
          if (inner > i) {
            i = inner - 1;
            continue;
          }
          if (source[i] === "{") depth += 1;
          else if (source[i] === "}") depth -= 1;
        }
        i -= 1;
        continue;
      }
      if (source[i] === ch) return i + 1;
    }
    return source.length;
  }
  if (allowRegex && ch === "/") {
    let inClass = false;
    for (let i = index + 1; i < source.length; i++) {
      const c = source[i];
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === "\n") return index + 1;
      if (c === "[") inClass = true;
      else if (c === "]" && inClass) inClass = false;
      else if (c === "/" && !inClass) return i + 1;
    }
    return source.length;
  }
  return index;
}

function canStartRegex(source, slashIndex) {
  let i = slashIndex - 1;
  while (i >= 0 && /\s/.test(source[i])) i -= 1;
  if (i < 0) return true;
  const prev = source[i];
  if ("([{:;,=!?&|^~+-*%<>".includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = i;
    while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1])) start -= 1;
    const word = source.slice(start, i + 1);
    return word === "return" || word === "throw" || word === "case" || word === "typeof" || word === "void" || word === "delete" || word === "await" || word === "yield";
  }
  return false;
}

export function extractMethodBodies(source, methodNames) {
  const bodies = [];
  const names = Array.isArray(methodNames) ? methodNames.join("|") : methodNames;
  const sigRe = new RegExp(`^\\s*(?:async\\s+)?(${names})\\s*\\([^)]*\\)\\s*\\{`, "gm");
  for (const match of source.matchAll(sigRe)) {
    const braceStart = source.indexOf("{", match.index);
    if (braceStart === -1) continue;
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < source.length; i++) {
      const ch = source[i];
      const next = advanceStringOrComment(source, i, { allowRegex: ch === "/" && canStartRegex(source, i) });
      if (next > i) {
        i = next - 1;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}" && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    if (end !== -1) {
      bodies.push({ name: match[1], body: source.slice(braceStart, end), index: match.index });
    }
  }
  return bodies;
}

function stripComments(source) {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = advanceStringOrComment(source, i, { allowRegex: ch === "/" && canStartRegex(source, i) });
    if (next > i) {
      if (ch === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) out += " ";
      else out += source.slice(i, next);
      i = next - 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function stripCommentsAndStrings(source) {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = advanceStringOrComment(source, i, { allowRegex: ch === "/" && canStartRegex(source, i) });
    if (next > i) {
      out += ch === "'" || ch === '"' || ch === "`" ? '""' : " ";
      i = next - 1;
    } else {
      out += ch;
    }
  }
  return out;
}

export function checkGpuiFile(relPath, source) {
  const failures = [];
  const normalized = relPath.replaceAll("\\", "/");

  // Every view builder named `render*` must respect the same rule, not just `render()`.
  const renderMethods = [...new Set([
    "render",
    ...[...source.matchAll(/^\s*(?:async\s+)?(render[A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{/gm)].map((match) => match[1]),
  ])];
  for (const { name, body } of extractMethodBodies(source, renderMethods)) {
    const code = stripCommentsAndStrings(body);
    if (/\b(?:VirtualList)?ScrollHandle\.new\s*\(/.test(code)) {
      failures.push(`${normalized}: allocates ScrollHandle inside ${name}()`);
    }
  }

  const clean = stripCommentsAndStrings(source);
  const asyncEventRe = /\.(on_click|on_mouse_down|on_mouse_up|on_key_down|on_hover)\(\s*async\b/g;
  for (const match of clean.matchAll(asyncEventRe)) {
    failures.push(`${normalized}: inline async handler passed to .${match[1]}(); wrap awaits in cx.spawn()`);
  }

  if (normalized === "mods/chat/main.js") {
    const asyncMethods = new Set();
    for (const match of source.matchAll(/^\s+async\s+([A-Za-z0-9_$]+)\s*\([^)]*\bcx\b[^)]*\)\s*\{/gm)) {
      asyncMethods.add(match[1]);
    }
    for (const { name, body } of extractMethodBodies(source, ["control", "clientCommand"])) {
      const code = stripCommentsAndStrings(body);
      for (const call of code.matchAll(/\bthis\.([A-Za-z0-9_$]+)\s*\(/g)) {
        if (asyncMethods.has(call[1])) {
          failures.push(`${normalized}: ${name}() calls async ${call[1]}() with sync Context; wrap awaits in cx.spawn()`);
        }
      }
    }
  }

  return failures;
}

function listJsFiles(dir, relBase, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.join(relBase, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      listJsFiles(full, rel, out);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      out.push({ full, rel });
    }
  }
  return out;
}

function gitLines(root, args) {
  try {
    const stdout = execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function listTestFiles(dir, relBase = "", out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "__pycache__") continue;
      listTestFiles(full, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function listModDirs(root) {
  const modsDir = path.join(root, "mods");
  if (!existsSync(modsDir)) return [];
  return readdirSync(modsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(modsDir, entry.name, "mod.json")))
    .map((entry) => `mods/${entry.name}`);
}

function changedRepoFiles(root) {
  const diffs = [
    ["diff", "--name-only"],
    ["diff", "--cached", "--name-only"],
    ["ls-files", "--others", "--exclude-standard"],
  ];
  for (const ref of ["origin/main", "main"]) {
    if (gitLines(root, ["rev-parse", "--verify", "--quiet", ref]).length) {
      diffs.push(["diff", "--name-only", `${ref}...HEAD`]);
      break;
    }
  }
  return [...new Set(diffs.flatMap((args) => gitLines(root, args)))];
}

export function runStaticChecks({ root = REPO_ROOT, staged = false, env = process.env } = {}) {
  const failures = [];

  if (env.ALLOW_UPSTREAM_HOST_MAIN !== "1") {
    const hostPath = "runtime/herdr-chat/host/main.js";
    const diffs = [
      ["diff", "--name-only", "--", hostPath],
      ["diff", "--cached", "--name-only", "--", hostPath],
    ];
    // A clean checkout has the change committed, which the working-tree diffs above miss.
    // Compare against the branch's base when a local main ref exists.
    for (const ref of ["origin/main", "main"]) {
      if (gitLines(root, ["rev-parse", "--verify", "--quiet", ref]).length) {
        diffs.push(["diff", "--name-only", `${ref}...HEAD`, "--", hostPath]);
        break;
      }
    }
    const changed = new Set(diffs.flatMap((args) => gitLines(root, args)));
    if (changed.size > 0) {
      failures.push("runtime/herdr-chat/host/main.js: bundled upstream artifact must remain unmodified (ADR-0001; set ALLOW_UPSTREAM_HOST_MAIN=1 to override intentionally)");
    }
  }

  if (env.ALLOW_DOCS_DEV !== "1") {
    const stagedDev = gitLines(root, ["diff", "--cached", "--name-only", "--", "docs/dev"]);
    for (const file of stagedDev) {
      failures.push(`${file}: working-draft notes in docs/dev/ must not be staged (set ALLOW_DOCS_DEV=1 to override intentionally)`);
    }
  }

  const glossaryPath = path.join(root, "GLOSSARY.md");
  const avoidTerms = existsSync(glossaryPath) ? parseAvoidTerms(readFileSync(glossaryPath, "utf8")) : [];

  for (const { full, rel } of listJsFiles(path.join(root, "mods"), "mods")) {
    const source = readFileSync(full, "utf8");
    failures.push(...checkGpuiFile(rel, source));
    if (avoidTerms.length && rel.replaceAll("\\", "/").startsWith("mods/chat/")) {
      failures.push(...checkAvoidIdentifiers(rel, source, avoidTerms));
    }
  }

  const testsDir = path.join(root, "tests");
  if (avoidTerms.length && existsSync(testsDir)) {
    failures.push(...checkTestFilenames(listTestFiles(testsDir), avoidTerms));
  }

  return { ok: failures.length === 0, failures };
}

function runCommand(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: "inherit" });
}

function findHerdrApp(env = process.env) {
  const candidates = [];
  if (env.HERDR_APP_BIN) candidates.push(env.HERDR_APP_BIN);
  for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, process.platform === "win32" ? "herdr-app.exe" : "herdr-app"));
  }
  candidates.push(path.join(os.homedir(), ".local", "bin", "herdr-app"));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function main(argv = process.argv.slice(2)) {
  const staged = argv.includes("--staged");
  const staticOnly = argv.includes("--static") || staged;

  const staticResult = runStaticChecks({ root: REPO_ROOT, staged });
  if (!staticResult.ok) {
    for (const failure of staticResult.failures) console.error(`ERROR: ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("Static checks passed.");
  if (staticOnly) return;

  const nodeTests = readdirSync(path.join(REPO_ROOT, "tests"))
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => path.join("tests", name));
  runCommand(process.execPath, ["--test", ...nodeTests], REPO_ROOT);
  runCommand("python3", ["-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"], REPO_ROOT);

  if (argv.includes("--no-native")) {
    console.log("Skipping `herdr-app check` (--no-native).");
    return;
  }

  const herdrApp = findHerdrApp();
  const targets = modsToCheck(changedRepoFiles(REPO_ROOT), listModDirs(REPO_ROOT));
  if (herdrApp) {
    for (const modDir of targets) {
      if (modDir === "mods/wb-file-preview") {
        const stage = mkdtempSync(path.join(os.tmpdir(), "herdr-file-preview-check-"));
        try {
          const assembled = assembleFilePreview(REPO_ROOT, path.join(stage, "wb-file-preview"));
          runCommand(herdrApp, ["check", assembled], REPO_ROOT);
        } finally {
          rmSync(stage, { recursive: true, force: true });
        }
      } else {
        runCommand(herdrApp, ["check", modDir], REPO_ROOT);
      }
    }
  } else {
    console.log(`Skipping \`herdr-app check\` for ${targets.join(", ")} (\`herdr-app\` binary not found).`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    if (typeof error?.status === "number") process.exitCode = error.status;
    else {
      console.error(error?.message ?? String(error));
      process.exitCode = 1;
    }
  }
}
