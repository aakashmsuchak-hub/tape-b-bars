# Instructions for coding agents

You are probably one of several agents working in parallel. These rules keep the work composable.

## Before you start
1. Read `docs/06-workstreams.md` and find your workstream (WS1–WS10). Edit **only** its paths.
2. Read the contracts you code against in `packages/core/src` and the relevant doc section.
3. Run `npm ci && npm run check`. It must be green before and after your change.

## Hard rules
- **Core purity.** `packages/core` must not reference DOM, timers, `Date.now`, `Math.random`, `Intl`, network or console, and must not import packages. Use the injected `Host`. CI enforces this.
- **No runtime dependencies** in `packages/core` or `packages/canvas`. Dev dependencies need a line in the PR description saying why.
- **No third-party charting code**, including copied snippets from charting libraries.
- **Contracts are frozen per PR.** Changing an exported interface, the wire protocol or a fixture needs its own small PR that updates the docs and the affected ADR first.
- **Never edit a fixture's expected value to make a test pass.** Fix the code, or argue the spec change in a contract PR.
- **Register production implementations in the test `IMPLEMENTATIONS` arrays**, so they run against the oracle and fixtures.
- **Data hygiene.** No series data on `window`, in DOM attributes or in logs. The Twelve Data key exists only in the relay's environment.
- **Credentials.** Never ask for, paste, print or commit the owner's login, password or API key. Agents reach Twelve Data REST through the session proxy, which injects the key. Production keys live only in Railway variables (`docs/08-deploy-and-demo.md`).
- **Brand.** The name is Tape B Bars. Colours and fonts come from `packages/core/src/scene/theme.ts` and `docs/brand.md`, never ad-hoc hex values. Changing a chart colour means re-running the colour-vision check and updating the brand table.
- **Units.** Bar `t` is in seconds, event `ts` in milliseconds, volume NaN means none, core works in CSS px.

## Definition of done
- Acceptance tests for your workstream exist and pass, and the matching rows in `docs/09-acceptance-criteria.md` are updated.
- Any decision with real alternatives is recorded as an ADR, or as an amendment to one.
- A reversal or dead end goes in the decision log in `docs/10-open-questions.md`. Judges reward knowing what did not work.
