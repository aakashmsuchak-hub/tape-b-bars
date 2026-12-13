#!/usr/bin/env node
// Fails if @tape-b-bars/core reaches for a platform global or imports anything
// outside itself. The TypeScript config already omits DOM types; this catches
// what types cannot: untyped globals, `globalThis` lookups, and stray imports.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("../packages/core/src/", import.meta.url).pathname;

const FORBIDDEN = [
  /\bwindow\b/,
  /\bdocument\b/,
  /\bnavigator\b/,
  /\bglobalThis\b/,
  /\bself\b\./,
  /\brequestAnimationFrame\b/,
  /\bsetTimeout\b/,
  /\bsetInterval\b/,
  /\bperformance\.now\b/,
  /\bDate\.now\b/,
  /\bMath\.random\b/,
  /\bIntl\b/,
  /\blocalStorage\b/,
  /\bfetch\s*\(/,
  /\bWebSocket\b/,
  /\bconsole\./,
  /\bprocess\./,
];

// Only relative imports inside core are allowed.
const IMPORT = /^\s*(?:import|export)\s[^'"]*?from\s+["']([^"']+)["']/gm;

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const problems = [];
for (const file of walk(ROOT)) {
  const code = stripComments(readFileSync(file, "utf8"));
  const rel = relative(process.cwd(), file);
  code.split("\n").forEach((line, i) => {
    for (const re of FORBIDDEN) {
      if (re.test(line)) problems.push(`${rel}:${i + 1}: forbidden platform reference ${re} -> ${line.trim()}`);
    }
  });
  for (const m of code.matchAll(IMPORT)) {
    if (!m[1].startsWith(".")) problems.push(`${rel}: non-relative import "${m[1]}" (core must stay dependency-free)`);
  }
}

if (problems.length) {
  console.error(`core purity check failed (${problems.length}):\n` + problems.join("\n"));
  process.exit(1);
}
console.log("core purity check passed");
