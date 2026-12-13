#!/usr/bin/env node
/**
 * Lean esbuild + tsc build chain for Tape B Bars (ADR 0008):
 *   1. Library ESM (dist/tape-b-bars.esm.js) + TypeScript declarations (dist/types/)
 *   2. Library IIFE global TapeBBars (dist/tape-b-bars.iife.js + .min.js)
 *   3. AC-PERF-04 gate: core + canvas IIFE min+gzip <= 40 KB (40,960 bytes)
 *   4. Demo build (apps/demo/dist/) including static sim fallback & 4 embed examples
 *   5. Relay build (apps/relay/dist/index.mjs)
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const DEMO_DIR = path.join(ROOT, "apps/demo");
const DEMO_DIST = path.join(DEMO_DIR, "dist");
const RELAY_DIST = path.join(ROOT, "apps/relay/dist");

const BUNDLE_BUDGET_BYTES = 40 * 1024; // 40 KB min+gzip (AC-PERF-04)

function copyIfExists(src, dest) {
  if (!existsSync(src)) return false;
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
  return true;
}

async function main() {
  const startMs = Date.now();
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });

  const alias = {
    "@tape-b-bars/core": path.join(ROOT, "packages/core/src/index.ts"),
    "@tape-b-bars/canvas": path.join(ROOT, "packages/canvas/src/index.ts"),
  };

  // 1. Library ESM + IIFE bundles (unminified + minified)
  const canvasEntry = path.join(ROOT, "packages/canvas/src/index.ts");
  await esbuild.build({
    entryPoints: [canvasEntry],
    outfile: path.join(DIST, "tape-b-bars.esm.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    alias,
    sourcemap: true,
    minify: false,
  });

  await esbuild.build({
    entryPoints: [canvasEntry],
    outfile: path.join(DIST, "tape-b-bars.esm.min.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    alias,
    minify: true,
  });

  await esbuild.build({
    entryPoints: [canvasEntry],
    outfile: path.join(DIST, "tape-b-bars.iife.js"),
    bundle: true,
    format: "iife",
    globalName: "TapeBBars",
    platform: "browser",
    target: "es2022",
    alias,
    sourcemap: true,
    minify: false,
  });

  await esbuild.build({
    entryPoints: [canvasEntry],
    outfile: path.join(DIST, "tape-b-bars.iife.min.js"),
    bundle: true,
    format: "iife",
    globalName: "TapeBBars",
    platform: "browser",
    target: "es2022",
    alias,
    minify: true,
  });

  // 2. TypeScript .d.ts declarations
  const tscBin = path.join(ROOT, "node_modules/.bin/tsc");
  execFileSync(
    tscBin,
    ["-b", "packages/core/tsconfig.build.json", "packages/canvas/tsconfig.build.json"],
    { cwd: ROOT, stdio: "inherit" },
  );

  // Check bundle budget (AC-PERF-04)
  const esmMin = readFileSync(path.join(DIST, "tape-b-bars.esm.min.js"));
  const iifeMin = readFileSync(path.join(DIST, "tape-b-bars.iife.min.js"));
  const esmGzip = gzipSync(esmMin, { level: 9 }).byteLength;
  const iifeGzip = gzipSync(iifeMin, { level: 9 }).byteLength;

  console.log(
    `[build] Library ESM:  ${esmMin.byteLength} B min (${(esmGzip / 1024).toFixed(2)} KB gzip)`,
  );
  console.log(
    `[build] Library IIFE: ${iifeMin.byteLength} B min (${(iifeGzip / 1024).toFixed(2)} KB gzip / budget 40.00 KB)`,
  );

  if (iifeGzip > BUNDLE_BUDGET_BYTES || esmGzip > BUNDLE_BUDGET_BYTES) {
    throw new Error(
      `Bundle size budget exceeded! iife=${iifeGzip}B, esm=${esmGzip}B, budget=${BUNDLE_BUDGET_BYTES}B`,
    );
  }

  // 3. Build Demo (when apps/demo/src exists)
  rmSync(DEMO_DIST, { recursive: true, force: true });
  mkdirSync(path.join(DEMO_DIST, "lib"), { recursive: true });
  cpSync(path.join(DIST, "tape-b-bars.esm.js"), path.join(DEMO_DIST, "lib/tape-b-bars.esm.js"));
  cpSync(path.join(DIST, "tape-b-bars.esm.min.js"), path.join(DEMO_DIST, "lib/tape-b-bars.esm.min.js"));
  cpSync(path.join(DIST, "tape-b-bars.iife.js"), path.join(DEMO_DIST, "lib/tape-b-bars.iife.js"));
  cpSync(path.join(DIST, "tape-b-bars.iife.min.js"), path.join(DEMO_DIST, "lib/tape-b-bars.iife.min.js"));

  copyIfExists(path.join(DEMO_DIR, "public"), DEMO_DIST);
  copyIfExists(path.join(DEMO_DIR, "index.html"), path.join(DEMO_DIST, "index.html"));
  copyIfExists(path.join(DEMO_DIR, "styles.css"), path.join(DEMO_DIST, "styles.css"));
  copyIfExists(path.join(DEMO_DIR, "examples"), path.join(DEMO_DIST, "examples"));

  const demoMain = path.join(DEMO_DIR, "src/main.ts");
  if (existsSync(demoMain)) {
    await esbuild.build({
      entryPoints: [demoMain],
      outfile: path.join(DEMO_DIST, "app.js"),
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      alias,
      sourcemap: true,
      minify: true,
    });
  }

  const demoSim = path.join(DEMO_DIR, "src/simOnly.ts");
  if (existsSync(demoSim)) {
    await esbuild.build({
      entryPoints: [demoSim],
      outfile: path.join(DEMO_DIST, "sim.js"),
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      alias,
      sourcemap: true,
      minify: true,
    });
  }

  // Write build manifest metadata (no secrets, strictly sizes/versions)
  writeFileSync(
    path.join(DIST, "bundle-metrics.json"),
    JSON.stringify(
      {
        esmMinBytes: esmMin.byteLength,
        esmGzipBytes: esmGzip,
        iifeMinBytes: iifeMin.byteLength,
        iifeGzipBytes: iifeGzip,
        budgetBytes: BUNDLE_BUDGET_BYTES,
        withinBudget: iifeGzip <= BUNDLE_BUDGET_BYTES && esmGzip <= BUNDLE_BUDGET_BYTES,
      },
      null,
      2,
    ),
  );

  // 4. Build Relay (apps/relay/dist/index.mjs)
  rmSync(RELAY_DIST, { recursive: true, force: true });
  mkdirSync(RELAY_DIST, { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(ROOT, "apps/relay/src/index.ts")],
    outfile: path.join(RELAY_DIST, "index.mjs"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    external: ["ws"],
    alias,
    sourcemap: true,
    minify: false,
  });

  console.log(`[build] Completed in ${Date.now() - startMs} ms`);
}

main().catch((err) => {
  console.error("[build] FAILED:", err);
  process.exit(1);
});
