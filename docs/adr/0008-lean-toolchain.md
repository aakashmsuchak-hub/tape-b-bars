# ADR 0008 · Toolchain: tsc, esbuild, vitest, fast-check, Playwright

**Status:** Accepted · 2026-12-13

## Decision
npm workspaces. TypeScript (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`). esbuild for bundles (ESM plus IIFE). vitest and fast-check for tests. Playwright with the preinstalled Chromium for e2e. **Zero runtime dependencies** in core and canvas; the relay may use `ws`.

## Alternatives considered
| Option | Why rejected |
|---|---|
| Vite (used by the prior entry) | Fine tool, but the brief says skip bloated build chains; esbuild alone builds this project in under a second |
| Rollup / webpack | Plugin ecosystems we do not need |
| Jest | Slower and heavier ESM setup than vitest |
| A schema library (zod) for protocol validation | A runtime dependency in core; hand-written guards are about 100 lines and port to Dart directly |

## Consequences
Contributors need only `npm ci`. A build-size check gates the 40 KB budget.
