import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Bar, BarFlag, type BarCell, type BarUpdate, type Tick } from "../src/index.js";

export type WireBar = [number, number, number, number, number, number | null];

export const toBar = ([t, o, h, l, c, v]: WireBar): Bar => ({ t, o, h, l, c, v: v === null ? Number.NaN : v });

export const FLAG_NAMES = ["FINAL", "SNAPSHOT", "TICKS", "REVISED", "CONFLICT"] as const;

export function flagNames(flags: number): string[] {
  return FLAG_NAMES.filter((n) => (flags & BarFlag[n]) !== 0);
}

export function cellToWire(c: BarCell): unknown[] {
  return [c.t, c.o, c.h, c.l, c.c, Number.isNaN(c.v) ? null : c.v, flagNames(c.flags)];
}

export interface FixtureStep {
  setHistory?: WireBar[];
  ticks?: Tick[];
  bars?: { bar: WireBar; authority: "final" | "snapshot"; asOf?: number; cutoff?: number }[];
}

export interface Fixture {
  name: string;
  description: string;
  timeframe: string;
  retainBuckets?: number;
  steps: FixtureStep[];
  expect: { bars: unknown[][]; stats?: Record<string, number> };
}

export function loadFixtures(dir: string): Fixture[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Fixture);
}

export function toUpdates(bars: NonNullable<FixtureStep["bars"]>): BarUpdate[] {
  return bars.map((b) => ({
    bar: toBar(b.bar),
    authority: b.authority,
    ...(b.asOf !== undefined ? { asOf: b.asOf } : {}),
    ...(b.cutoff !== undefined ? { cutoff: b.cutoff } : {}),
  }));
}
