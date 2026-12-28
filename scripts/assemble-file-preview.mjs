#!/usr/bin/env node

import {
  cpSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const EDITOR_FILES = ["main.js", "common.js", "links.js", "symbols.js"];

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function requireDirectory(fullPath, description) {
  let info;
  try {
    info = lstatSync(fullPath);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`${description} is missing: ${fullPath}`);
    throw error;
  }
  if (!info.isDirectory()) throw new Error(`${description} is not a directory: ${fullPath}`);
}

export function assembleFilePreview(repoRoot, destination) {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) throw new Error("repository path is required");
  if (typeof destination !== "string" || !destination.trim()) throw new Error("output path is required");

  const root = realpathSync(path.resolve(repoRoot));
  const outputPath = path.resolve(destination);
  const outputParent = realpathSync(path.dirname(outputPath));
  const output = path.join(outputParent, path.basename(outputPath));
  if (isWithin(root, output)) throw new Error("assembly output must be outside the repository");
  try {
    lstatSync(output);
    throw new Error(`assembly output already exists: ${output}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  requireDirectory(path.join(root, "mods", "wb-file-preview"), "wb-file-preview source");
  requireDirectory(path.join(root, "mods", "ide-editor"), "ide-editor source");
  requireDirectory(path.join(root, "runtime", "mermaid"), "offline Mermaid renderer source");

  const previewSource = path.join(root, "mods", "wb-file-preview");
  const editorSource = path.join(root, "mods", "ide-editor");
  const rendererSource = path.join(root, "runtime", "mermaid");
  if (!lstatSync(path.join(rendererSource, "render.mjs")).isFile()) {
    throw new Error(`offline Mermaid renderer entry is not a regular file: ${path.join(rendererSource, "render.mjs")}`);
  }
  const baseDestination = path.join(output, "base");
  const rendererDestination = path.join(output, "renderer");

  for (const name of EDITOR_FILES) {
    const file = path.join(editorSource, name);
    if (!lstatSync(file).isFile()) throw new Error(`editor dependency is not a regular file: ${file}`);
  }

  cpSync(previewSource, output, { recursive: true, errorOnExist: true, force: false });
  mkdirSync(baseDestination);
  for (const name of EDITOR_FILES) {
    cpSync(path.join(editorSource, name), path.join(baseDestination, name), { errorOnExist: true, force: false });
  }
  cpSync(rendererSource, rendererDestination, { recursive: true, errorOnExist: true, force: false });
  return output;
}

function main(argv = process.argv.slice(2)) {
  if (argv.length !== 2) {
    throw new Error("usage: node scripts/assemble-file-preview.mjs <repo-root> <output-mod-dir>");
  }
  console.log(assembleFilePreview(argv[0], argv[1]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
