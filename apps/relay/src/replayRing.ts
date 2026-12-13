import type { TickMsg } from "@tape-b-bars/core";

export const DEFAULT_MAX_RING_ITEMS = 20_000;

export interface RingEntry {
  readonly seq: number;
  readonly tsMs: number;
  readonly frameJson: string;
}

export type ResumeResult =
  | { readonly ok: true; readonly frames: readonly string[] }
  | { readonly ok: false; readonly fromTimeSec: number };

interface SymbolRing {
  currentSeq: number;
  maxTsMs: number;
  firstSeenTsMs: number | null;
  lastEvictedTsMs: number | null;
  head: number;
  entries: RingEntry[];
}

export class ReplayRing {
  readonly #maxAgeMs: number;
  readonly #maxItems: number;
  readonly #bySymbol = new Map<string, SymbolRing>();

  constructor(replayRingSeconds = 180, maxItems = DEFAULT_MAX_RING_ITEMS) {
    this.#maxAgeMs = Math.max(0, replayRingSeconds * 1000);
    this.#maxItems = Math.max(0, Math.floor(maxItems));
  }

  recent(sym:string,nowMs:number):TickMsg[]{
    const ring=this.#bySymbol.get(sym);
    if(!ring)return [];
    return ring.entries.slice(ring.head).filter(e=>e.tsMs>=nowMs-this.#maxAgeMs)
      .map(e=>JSON.parse(e.frameJson) as TickMsg);
  }

  currentSeq(sym: string): number {
    return this.#bySymbol.get(sym)?.currentSeq ?? 0;
  }

  clear(): void {
    this.#bySymbol.clear();
  }

  push(sym: string, tsMs: number, buildMsg: (seq: number) => TickMsg): { readonly seq: number; readonly frameJson: string } {
    let state = this.#bySymbol.get(sym);
    if (!state) {
      state = {
        currentSeq: 0,
        maxTsMs: -Infinity,
        firstSeenTsMs: null,
        lastEvictedTsMs: null,
        head: 0,
        entries: [],
      };
      this.#bySymbol.set(sym, state);
    }

    const seq = state.currentSeq + 1;
    state.currentSeq = seq;
    if (state.firstSeenTsMs === null) state.firstSeenTsMs = tsMs;
    if (tsMs > state.maxTsMs) state.maxTsMs = tsMs;

    const msg = buildMsg(seq);
    const frameJson = JSON.stringify(msg);
    state.entries.push({ seq, tsMs, frameJson });

    this.#prune(state);
    return { seq, frameJson };
  }

  resume(sym: string, lastSeq: number, nowMs = Date.now()): ResumeResult {
    if (!Number.isInteger(lastSeq) || lastSeq < 0) {
      return { ok: false, fromTimeSec: this.#fallbackFromTimeSec(sym, nowMs) };
    }

    const state = this.#bySymbol.get(sym);
    if (!state || state.currentSeq === 0) {
      return { ok: true, frames: [] };
    }

    if (lastSeq >= state.currentSeq) {
      return { ok: true, frames: [] };
    }

    const neededSeq = lastSeq + 1;
    const activeLen = state.entries.length - state.head;
    if (activeLen <= 0) {
      return { ok: false, fromTimeSec: this.#fallbackFromTimeSec(sym, nowMs) };
    }

    const first = state.entries[state.head]!;
    if (neededSeq < first.seq) {
      return { ok: false, fromTimeSec: this.#fallbackFromTimeSec(sym, nowMs) };
    }

    const startIdx = state.head + (neededSeq - first.seq);
    const frames: string[] = [];
    for (let i = startIdx; i < state.entries.length; i++) {
      frames.push(state.entries[i]!.frameJson);
    }
    return { ok: true, frames };
  }

  #prune(state: SymbolRing): void {
    const cutoffMs = state.maxTsMs - this.#maxAgeMs;
    while (state.head < state.entries.length) {
      const len = state.entries.length - state.head;
      const headEntry = state.entries[state.head]!;
      const overCap = len > this.#maxItems;
      const expired =
        this.#maxAgeMs === 0 ? true : headEntry.tsMs < cutoffMs;
      if (!overCap && !expired) break;
      state.lastEvictedTsMs = headEntry.tsMs;
      state.head++;
    }

    if (state.head > 1024 && state.head * 2 >= state.entries.length) {
      state.entries = state.entries.slice(state.head);
      state.head = 0;
    }
  }

  #fallbackFromTimeSec(sym: string, nowMs: number): number {
    const state = this.#bySymbol.get(sym);
    if (!state) return Math.max(0, Math.floor(nowMs / 1000));
    const oldestActive = state.head < state.entries.length ? state.entries[state.head]!.tsMs : null;
    const refMs = state.lastEvictedTsMs ?? oldestActive ?? state.firstSeenTsMs ?? nowMs;
    return Math.max(0, Math.floor(refMs / 1000));
  }
}
