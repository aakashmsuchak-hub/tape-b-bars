# Flutter port

The brief asks for a library that "ports cleanly to mobile (e.g. Flutter) later", with data structures, coordinate mapping and update rules explicit enough that porting "doesn't mean untangling spaghetti". This repository now ships that port, and proves it behaves like the TypeScript engine.

```
flutter/
  tape_b_bars_core/       pure Dart (no Flutter): merge rules, store, calendars, scales, viewport,
                          volatility analytics, display list, scene builder, ChartController
  tape_b_bars_flutter/    Flutter host: CustomPainter, gestures -> intents, relay client
    example/              app (web, iOS, Android): live BTC/USD from the relay, timeframes, cone
  tool/export_ts_scene.*  exports a scene built by the TypeScript engine, for the parity test
```

## How we know it is the same engine

| Evidence | What it proves | Where |
|---|---|---|
| **The TypeScript conformance fixtures, run in Dart** | Merge rules (11 fixtures), 24×7 calendar, time and price scales including log and percent, `formatPrice`, viewport reducer (zoom anchoring, pan, follow-live, price scaling, anchored timeframe switch, autoscale), EWMA σ and σ ruler to 1e-12. Same JSON files, same expectations | `tape_b_bars_core/test/conformance_test.dart` |
| The independent review's four regressions | Compaction keeps REVISED; one retention horizon; exact volume under permutation; resets signalled | same file |
| 300 randomized arrival orders | Order-independent merge, duplicates harmless, non-integer volumes exact | same file |
| **Painter parity** | Flutter paints a scene *built by the TypeScript engine* (via JSON) with the right pixels: Obsidian paper, every sampled candle body in its direction's colour. A mutation (inverting the up/down rule) fails it | `tape_b_bars_flutter/test/painter_parity_test.dart` |
| Widget behaviour | Drag pans through the core reducer, the wheel zooms at the pointer, and disposal detaches everything | `tape_b_bars_flutter/test/chart_widget_test.dart` |
| Live app | The example app on Flutter web, streaming from the relay, with the expected-move cone | Screenshots in PR; run it below |

## Mapping

| TypeScript (core) | Dart | Notes |
|---|---|---|
| `interface Bar` | `class Bar { final int t; final double o, h, l, c, v; }` | `v = double.nan` when the feed has no volume |
| Discriminated unions (`Intent`, `Primitive`, `ServerMsg`) | `sealed class` + exhaustive `switch` | One to one |
| `Math.floor(a / b)` on integers | `floorDiv(a, b)` | Dart's `~/` truncates toward zero; calendars depend on floor |
| `Date.UTC` | `DateTime.utc(...)` | Month and week alignment only |
| `Host.text.measure` | `TextPainter` layout, cached | `FlutterTextMeasurer` |
| `Host.scheduler` (rAF) | `ChangeNotifier` repaint + `Ticker` for fling | No timers outlive the widget |
| `Host.timeZones` | `TimeZoneResolver` (UTC and US Eastern built in; plug in `package:timezone` for others) | Same seam as the web |
| `Scene` → Canvas2D painter | `paintPrimitives(Canvas, ...)` / `DisplayListPainter` | Same pill padding, half-pixel snapping, hatch and dash rules |
| DOM pointer, wheel and touch → `Intent` | `GestureDetector` scale/long-press/double-tap, `Listener` scroll, `MouseRegion` hover → the same `Intent`s | Pinch zooms at the focal point, fling uses the core's decay law |
| Relay client (`connectFeed`) | `RelayFeed`: REST history plus WebSocket protocol v1, jittered backoff | Ownership one-way, as on the web |

## What the port found

Porting is also an audit. Two real issues surfaced:

1. **The web painter drew candle colours inverted.** Candle primitives carry y pixels, and y grows downward, so a rising candle's close sits *above* its open. The web painter treated the larger y as "up", so rising candles were violet. Writing the Flutter painter against the same contract exposed it. Both painters now use the screen-space rule, and each has a colour-level test that fails on the old logic.
2. **64-bit integer sentinels do not compile for the web.** Dart on the web uses JavaScript numbers. The core now uses the JavaScript safe-integer bound, so one Dart core runs on iOS, Android, desktop and web.

## Not yet ported (deliberately scoped)

- Agent Lens studies (moving averages, MACD/RSI/flow panels, level marks) and their scene layers.
- Integrity inspection cards, revision markers and the four gap kinds. The Dart scene hatches missing slots only.
- The σ ruler's drawing interaction. The ruler math is ported and fixture-verified.
- The volume pane, and the feed state machine's full stale/resync handling. The Flutter relay client reconnects and backfills.
- Calendars `24x5` and `us-equity` are ported line for line, but the shared fixtures cover only `24x7`. Fixtures for the other two would test both languages at once.

Each of these maps onto existing Dart types; none needs new architecture.

## Demo on the iOS Simulator (Mac)

**The point to land:** one live feed and one engine contract on two platforms, and the claim is tested rather than asserted.

### One-time setup (Mac)

1. Install Xcode from the App Store, open it once, and add an iOS Simulator runtime (Settings → Components).
2. Install Flutter 3.50.3. Either use `brew install --cask flutter` or unzip the SDK and add `flutter/bin` to your `PATH`. Then run `flutter doctor`; the Xcode line must be green. The app has no native plugins, so CocoaPods is only needed if `flutter doctor` asks for it.
3. Clone or pull this repository.

### Run it against production (recommended)

```bash
open -a Simulator
```

```bash
cd flutter/tape_b_bars_flutter/example && flutter run -d iPhone --dart-define=RELAY_URL=https://tape-b-bars-production.up.railway.app --dart-define=CONE=true
```

`-d iPhone` picks the first simulator whose name starts with iPhone; `flutter devices` lists the exact names. The app streams the same relay as the web page. Native apps send no browser Origin header, so the relay's `ALLOWED_ORIGINS` list does not apply to them (verified with the `dart:io` client).

**Simulator gestures:**
- **Pan:** drag.
- **Pinch zoom:** hold ⌥ Option and drag.
- **Inspect:** click and hold (long-press), then move.
- **Back to live:** double-click (double-tap).
- **Hot reload:** press `r` in the terminal.

### Offline fallback (relay on the Mac)

```bash
npm ci && npm run build && FEED=sim PORT=8099 node apps/relay/dist/index.mjs
```

```bash
cd flutter/tape_b_bars_flutter/example && flutter run -d iPhone --dart-define=CONE=true
```

With no `RELAY_URL` the app uses `http://127.0.0.1:8099`. The simulator shares the Mac's network, and `Info.plist` allows local networking for plain HTTP. The badge reads **Simulated**.

### A 90-second script

| t | Beat | What they see |
|---|---|---|
| 0:00 | "Same engine, two platforms" | Web page (production URL) and the iPhone Simulator side by side, prices ticking in step from the same relay |
| 0:20 | Feel on iOS | Drag back in time, ⌥-pinch to zoom, long-press for the crosshair, double-tap to return to live |
| 0:40 | Volatility | Toggle **Expected range**: the same σ cone as the web, computed by the Dart core |
| 0:55 | "Tested, not asserted" | Terminal: `cd flutter/tape_b_bars_core && dart test` reports 32 passing. "These are the same JSON fixtures the TypeScript engine runs" |
| 1:15 | "The port found a bug" | Writing the Flutter painter against the shared contract exposed inverted candle colours in the web painter. Both are fixed, with a pixel test |

Keep a screen recording of a clean run as a backup.

## Run it

```bash
cd flutter/tape_b_bars_core && dart test
```

```bash
cd flutter/tape_b_bars_flutter && flutter test
```

```bash
node flutter/tool/export_ts_scene.mjs
```

```bash
ALLOWED_ORIGINS=http://127.0.0.1:8100 FEED=sim PORT=8099 node apps/relay/dist/index.mjs
```

```bash
cd flutter/tape_b_bars_flutter/example && flutter run -d chrome --web-port 8100
```

Open `http://127.0.0.1:8100/?relay=http://127.0.0.1:8099` and add `&cone=1` to start with the expected-move cone.
