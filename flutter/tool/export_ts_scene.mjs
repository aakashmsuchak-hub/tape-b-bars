// Bundles export_ts_scene.ts with esbuild (already a dev dependency) and writes the scene fixture.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = join(mkdtempSync(join(tmpdir(), "tbb-scene-")), "export.mjs");
await esbuild.build({ entryPoints: [join(here, "export_ts_scene.ts")], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "error" });
const json = execFileSync(process.execPath, [out], { encoding: "utf8" });
const target = join(here, "../tape_b_bars_flutter/test/fixtures/ts_scene.json");
writeFileSync(target, json + "\n");
console.log(`wrote ${target} (${json.length} bytes)`);
