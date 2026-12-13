/**
 * Wire protocol between the relay and any client (browser, Flutter, test
 * harness). JSON text frames over WebSocket. Version 1.
 *
 * The client never talks to Twelve Data directly: the relay holds the key,
 * normalises vendor messages into these shapes and assigns `seq` (ADR 0007).
 * Full prose spec and examples: docs/03-data-contracts.md §3.
 *
 * Parsing is hand-written (no schema library) so core stays dependency-free.
 * Every message is validated before it reaches a store; malformed frames are
 * counted and dropped, never thrown into the render loop.
 */

export const PROTOCOL_VERSION = 1;

// ---------- relay -> client ----------

export interface HelloMsg {
  readonly type: "hello";
  readonly v: number;
  /** Changes when the relay restarts; seq numbers from another epoch are meaningless. */
  readonly epoch: string;
  readonly serverTime: number;
  readonly heartbeatMs: number;
  /** The relay is serving simulated data. Shown independently of connection and market state. */
  readonly simulated: boolean;
}

export interface TickMsg {
  readonly type: "tick";
  readonly sym: string;
  readonly ts: number;
  readonly p: number;
  readonly size?: number;
  /** Per-symbol, per-epoch, strictly increasing by 1. A jump means events were lost. */
  readonly seq: number;
}

export interface BarMsg {
  readonly type: "bar";
  readonly sym: string;
  readonly tf: string;
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  /** JSON null on the wire when the feed has no volume; parsed to NaN. */
  readonly v: number;
  readonly authority: "final" | "snapshot";
  /** Snapshot: required, observation time. Final: optional source revision; highest wins among conflicting finals. */
  readonly asOf?: number;
  /** Snapshot: latest source event it is guaranteed to include, when the source states one. */
  readonly cutoff?: number;
}

export type UpstreamState = "live" | "degraded" | "upstream_down" | "market_closed";

export interface StatusMsg {
  readonly type: "status";
  readonly sym?: string;
  readonly state: UpstreamState;
  readonly reason?: string;
}

export interface HeartbeatMsg {
  readonly type: "hb";
  readonly serverTime: number;
}

/** Relay could not replay from the requested seq; client must backfill history from REST. */
export interface ResyncMsg {
  readonly type: "resync";
  readonly sym: string;
  /** Unix seconds: earliest bucket the client should re-request. */
  readonly fromTime: number;
}

export interface ErrorMsg {
  readonly type: "error";
  readonly code: string;
  readonly message: string;
}

export type ServerMsg = HelloMsg | TickMsg | BarMsg | StatusMsg | HeartbeatMsg | ResyncMsg | ErrorMsg;

// ---------- client -> relay ----------

export interface SubscribeMsg {
  readonly type: "subscribe";
  readonly syms: readonly string[];
  /** Resume after reconnect: last seq seen per symbol in `epoch`. Relay replays from its ring or answers `resync`. */
  readonly resume?: { readonly epoch: string; readonly lastSeq: Readonly<Record<string, number>> };
}

export interface UnsubscribeMsg {
  readonly type: "unsubscribe";
  readonly syms: readonly string[];
}

export type ClientMsg = SubscribeMsg | UnsubscribeMsg;

// ---------- REST history (relay) ----------

/**
 * GET /v1/history?sym=BTC%2FUSD&tf=1m&from=<unixSec>&to=<unixSec>&limit=500
 * Bars are arrays [t, o, h, l, c, v|null] ascending by t. Maps 1:1 onto api.ts HistoryPage: the client,
 * not the relay, decides which bars are final (bucket ended by asOf) and which are snapshots.
 * `coverage` is the closed interval of bucket opens the source answered for. An expected slot inside it
 * with no bar is "absent-in-source" unless `absentMeans` is "no-trades".
 */
export interface HistoryResponse {
  readonly sym: string;
  readonly tf: string;
  readonly asOf: number;
  readonly cutoff?: number;
  readonly absentMeans: "unknown" | "no-trades";
  readonly coverage: { readonly from: number; readonly to: number };
  readonly bars: readonly (readonly [number, number, number, number, number, number | null])[];
  /** True when no older data exists (left edge of history reached). */
  readonly exhausted: boolean;
}

// ---------- parsing ----------

export type ParseResult = { readonly ok: true; readonly msg: ServerMsg } | { readonly ok: false; readonly error: string };

type Obj = Record<string, unknown>;

const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isInt = (x: unknown): x is number => isNum(x) && Number.isInteger(x);
const isStr = (x: unknown, max = 64): x is string => typeof x === "string" && x.length > 0 && x.length <= max;

const fail = (error: string): ParseResult => ({ ok: false, error });
const ok = (msg: ServerMsg): ParseResult => ({ ok: true, msg });

const UPSTREAM_STATES: readonly string[] = ["live", "degraded", "upstream_down", "market_closed"];

/** Parse one text frame. Accepts a string or an already-decoded value. Never throws. */
export function parseServerMessage(frame: unknown): ParseResult {
  let m: unknown = frame;
  if (typeof frame === "string") {
    if (frame.length > 65_536) return fail("frame too large");
    try {
      m = JSON.parse(frame);
    } catch {
      return fail("invalid json");
    }
  }
  if (!isObj(m)) return fail("not an object");

  switch (m.type) {
    case "hello":
      if (!isInt(m.v) || !isStr(m.epoch) || !isNum(m.serverTime) || !isNum(m.heartbeatMs) || typeof m.simulated !== "boolean") {
        return fail("bad hello");
      }
      if (m.v !== PROTOCOL_VERSION) return fail(`unsupported protocol version ${m.v}`);
      return ok({ type: "hello", v: m.v, epoch: m.epoch, serverTime: m.serverTime, heartbeatMs: m.heartbeatMs, simulated: m.simulated });

    case "tick": {
      if (!isStr(m.sym) || !isNum(m.ts) || !isNum(m.p) || !isInt(m.seq)) return fail("bad tick");
      if (m.size !== undefined && !(isNum(m.size) && m.size >= 0)) return fail("bad tick size");
      const base = { type: "tick" as const, sym: m.sym, ts: m.ts, p: m.p, seq: m.seq };
      return ok(m.size === undefined ? base : { ...base, size: m.size });
    }

    case "bar": {
      if (!isStr(m.sym) || !isStr(m.tf, 8) || !isInt(m.t)) return fail("bad bar header");
      if (!isNum(m.o) || !isNum(m.h) || !isNum(m.l) || !isNum(m.c)) return fail("bad bar ohlc");
      if (!(m.v === null || (isNum(m.v) && m.v >= 0))) return fail("bad bar volume");
      if (m.authority !== "final" && m.authority !== "snapshot") return fail("bad bar authority");
      if (m.authority === "snapshot" && !isNum(m.asOf)) return fail("snapshot bar needs asOf");
      const base = {
        type: "bar" as const,
        sym: m.sym,
        tf: m.tf,
        t: m.t,
        o: m.o,
        h: m.h,
        l: m.l,
        c: m.c,
        v: m.v === null ? Number.NaN : (m.v as number),
        authority: m.authority as "final" | "snapshot",
      };
      if (m.cutoff !== undefined && (m.authority !== "snapshot" || !isNum(m.cutoff))) return fail("bad bar cutoff");
      return ok({ ...base, ...(isNum(m.asOf) ? { asOf: m.asOf } : {}), ...(isNum(m.cutoff) ? { cutoff: m.cutoff } : {}) });
    }

    case "status": {
      if (typeof m.state !== "string" || !UPSTREAM_STATES.includes(m.state)) return fail("bad status");
      if (m.sym !== undefined && !isStr(m.sym)) return fail("bad status sym");
      if (m.reason !== undefined && !isStr(m.reason, 256)) return fail("bad status reason");
      return ok({
        type: "status",
        state: m.state as UpstreamState,
        ...(m.sym !== undefined ? { sym: m.sym as string } : {}),
        ...(m.reason !== undefined ? { reason: m.reason as string } : {}),
      });
    }

    case "hb":
      if (!isNum(m.serverTime)) return fail("bad heartbeat");
      return ok({ type: "hb", serverTime: m.serverTime });

    case "resync":
      if (!isStr(m.sym) || !isInt(m.fromTime)) return fail("bad resync");
      return ok({ type: "resync", sym: m.sym, fromTime: m.fromTime });

    case "error":
      if (!isStr(m.code) || typeof m.message !== "string") return fail("bad error");
      return ok({ type: "error", code: m.code, message: m.message.slice(0, 256) });

    default:
      return fail("unknown type");
  }
}
