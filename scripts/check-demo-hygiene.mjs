#!/usr/bin/env node
/**
 * Guards demo hygiene:
 *   1. Public-API-only: apps/demo/src and apps/demo/examples must never import
 *      package internals (../../packages/* or @tape-b-bars/<pkg>/src/*).
 *   2. Brand tokens (AC-BRAND-01): no ad-hoc hex colors in apps/demo/src/*.ts
 *      (all UI colors live in CSS token custom properties; chart colors live in
 *      packages/core/src/scene/theme.ts).
 *   3. Minimal integration example (AC-API-01): apps/demo/examples/esm.html
 *      renders data in <= 10 non-empty script lines.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const DEMO_SRC = new URL("../apps/demo/src/", import.meta.url).pathname;
const DEMO_EXAMPLES = new URL("../apps/demo/examples/", import.meta.url).pathname;

function walk(dir, exts) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p, exts);
    return exts.some((e) => p.endsWith(e)) ? [p] : [];
  });
}

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const problems = [];

const INTERNAL_IMPORT = /(?:from|import)\s+["']([^"']*(?:packages\/|@tape-b-bars\/[^/"']+\/src\/|\/src\/)[^"']*)["']/g;
const RAW_HEX = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;

for (const file of walk(DEMO_SRC, [".ts", ".js"])) {
  const code = stripComments(readFileSync(file, "utf8"));
  const rel = relative(process.cwd(), file);
  for (const m of code.matchAll(INTERNAL_IMPORT)) {
    problems.push(`${rel}: forbidden internal import "${m[1]}"`);
  }
  for (const m of code.matchAll(RAW_HEX)) {
    problems.push(`${rel}: raw hex color "${m[0]}" forbidden outside theme.ts and CSS token files`);
  }
}

for (const file of walk(DEMO_EXAMPLES, [".html", ".ts", ".js"])) {
  const code = readFileSync(file, "utf8");
  const rel = relative(process.cwd(), file);
  for (const m of code.matchAll(INTERNAL_IMPORT)) {
    problems.push(`${rel}: forbidden internal import "${m[1]}"`);
  }
}

const esmExample = join(DEMO_EXAMPLES, "esm.html");
if (existsSync(esmExample)) {
  const html = readFileSync(esmExample, "utf8");
  const scriptMatch = /<script\b[^>]*type=["']module["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!scriptMatch) {
    problems.push("apps/demo/examples/esm.html: missing <script type=\"module\"> block");
  } else {
    const lines = scriptMatch[1]
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("//"));
    if (lines.length > 10) {
      problems.push(`apps/demo/examples/esm.html: module script has ${lines.length} lines (budget <= 10 for AC-API-01)`);
    }
  }
}

if (problems.length) {
  console.error(`demo hygiene check failed (${problems.length}):\n` + problems.join("\n"));
  process.exit(1);
}
console.log("demo hygiene check passed");
