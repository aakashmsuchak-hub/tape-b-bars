import type { HistoryResponse, StatusMsg } from "@tape-b-bars/core";
import WebSocket from "ws";
import { scrubSecrets } from "./config.js";

const DEFAULT_REST_BASE = "https://api.twelvedata.com";
const DEFAULT_WS_URL = "wss://ws.twelvedata.com/v1/quotes/price";

const INTERVAL_MAP: Readonly<Record<string, string>> = {
  "1m": "1min",
  "5m": "5min",
  "15m": "15min",
  "30m": "30min",
  "1h": "1h",
  "2h": "2h",
  "4h": "4h",
  "1d": "1day",
  "1w": "1week",
  "1M": "1month",
};

export function mapInterval(tf: string): string | null {
  return INTERVAL_MAP[tf] ?? null;
}

export class TwelveDataError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "TwelveDataError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function parseUtcDatetimeSec(raw: unknown): number {
  if (typeof raw !== "string") return Number.NaN;
  const s = raw.trim();
  if (s.length === 0) return Number.NaN;

  let iso: string;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    iso = `${s}T00:00:00Z`;
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    iso = `${s.replace(" ", "T")}Z`;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    iso = `${s}Z`;
  } else {
    iso = s;
  }

  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Number.NaN;
}

function formatTdUtc(sec: number): string {
  const d = new Date(sec * 1000);
  return d.toISOString().replace("T", " ").slice(0, 19);
}

export function parseTwelveDataRest(
  payload: unknown,
  sym: string,
  tf: string,
  reqFrom: number,
  reqTo: number,
  limit: number,
  asOfMs: number,
): HistoryResponse {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new TwelveDataError(502, "upstream_error", "Invalid Twelve Data payload");
  }
  const obj = payload as Record<string, unknown>;
  let values: unknown[] = [];
  if (obj.status === "error") {
    const msg = typeof obj.message === "string" ? obj.message : "Twelve Data returned an error";
    if (!/no data is available/i.test(msg)) {
      const codeNum = typeof obj.code === "number" ? obj.code : 502;
      throw new TwelveDataError(codeNum === 429 ? 429 : 502, codeNum === 429 ? "rate_limited" : "upstream_error", msg);
    }
  } else {
    values = Array.isArray(obj.values) ? obj.values : [];
  }
  const parsedBars: [number, number, number, number, number, number | null][] = [];

  for (const rawRow of values) {
    if (typeof rawRow !== "object" || rawRow === null) continue;
    const row = rawRow as Record<string, unknown>;
    const t = parseUtcDatetimeSec(row.datetime);
    const o = Number(row.open);
    const h = Number(row.high);
    const l = Number(row.low);
    const c = Number(row.close);
    if (!Number.isFinite(t) || !Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) {
      continue;
    }

    let v: number | null = null;
    if (row.volume !== undefined && row.volume !== null) {
      const volStr = typeof row.volume === "string" ? row.volume.trim() : String(row.volume);
      if (volStr.length > 0) {
        const parsedV = Number(row.volume);
        if (Number.isFinite(parsedV)) v = parsedV;
      }
    }

    parsedBars.push([t, o, h, l, c, v]);
  }

  parsedBars.sort((a, b) => a[0] - b[0]);

  const hitLimit = values.length >= limit && parsedBars.length > 0;
  const coverage = hitLimit
    ? { from: parsedBars[0]![0], to: Math.max(parsedBars[0]![0], reqTo) }
    : { from: reqFrom, to: reqTo };

  return {
    sym,
    tf,
    asOf: asOfMs,
    absentMeans: "unknown",
    coverage,
    bars: parsedBars,
    exhausted: false,
  };
}

export interface ParsedWsTick {
  readonly sym: string;
  readonly ts: number;
  readonly p: number;
  readonly size?: number;
}

export function parseTwelveDataWsEvent(
  payload: unknown,
  lastDayVolume: Map<string, number>,
): ParsedWsTick | null {
  let rawObj: unknown = payload;
  if (typeof payload === "string") {
    try {
      rawObj = JSON.parse(payload);
    } catch {
      return null;
    }
  }
  if (typeof rawObj !== "object" || rawObj === null || Array.isArray(rawObj)) {
    return null;
  }

  const obj = rawObj as Record<string, unknown>;
  if (obj.event !== "price" || typeof obj.symbol !== "string") return null;
  const sym = obj.symbol.trim();
  if (sym.length === 0) return null;

  const p = Number(obj.price);
  const rawTs = Number(obj.timestamp);
  if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(rawTs) || rawTs <= 0) {
    return null;
  }

  const ts = rawTs > 1e12 ? Math.round(rawTs) : Math.round(rawTs * 1000);

  if (obj.day_volume !== undefined && obj.day_volume !== null) {
    const dvStr = typeof obj.day_volume === "string" ? obj.day_volume.trim() : String(obj.day_volume);
    if (dvStr.length > 0) {
      const dv = Number(obj.day_volume);
      if (Number.isFinite(dv) && dv >= 0) {
        const prev = lastDayVolume.get(sym);
        const size = prev === undefined ? 0 : Math.max(0, dv - prev);
        lastDayVolume.set(sym, dv);
        return { sym, ts, p, size };
      }
    }
  }

  return { sym, ts, p };
}

export interface TwelveDataFeedConfig {
  readonly apiKey?: string;
  readonly creditBudgetPerMin: number;
  readonly wsUrl?: string;
  readonly restBaseUrl?: string;
  readonly heartbeatMs?: number;
  readonly silenceTimeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly clock?: () => number;
  readonly random?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly WebSocketImpl?: typeof WebSocket;
}

export interface TwelveDataCallbacks {
  readonly onTick: (tick: ParsedWsTick) => void;
  readonly onStatus: (status: StatusMsg) => void;
  readonly onLog?: (line: string) => void;
}

export interface TwelveDataFeed {
  subscribe(syms: readonly string[]): void;
  unsubscribe(syms: readonly string[]): void;
  getHistory(sym: string, tf: string, fromSec: number, toSec: number, limit: number): Promise<HistoryResponse>;
  creditsUsedMinute(nowMs?: number): number;
  close(): Promise<void>;
}

interface CachedHistory {
  readonly fetchedAtMs: number;
  readonly response: HistoryResponse;
}

export function createTwelveDataFeed(
  config: TwelveDataFeedConfig,
  callbacks: TwelveDataCallbacks,
): TwelveDataFeed {
  const apiKey = config.apiKey?.trim() ?? "";
  if (!apiKey) {
    throw new Error("TWELVE_DATA_API_KEY is required for Twelve Data feed");
  }

  const restBaseUrl = (config.restBaseUrl ?? DEFAULT_REST_BASE).replace(/\/+$/, "");
  const wsUrl = config.wsUrl ?? DEFAULT_WS_URL;
  const heartbeatMs = Math.max(20, config.heartbeatMs ?? 10_000);
  const silenceTimeoutMs = Math.max(50, config.silenceTimeoutMs ?? 45_000);
  const cacheTtlMs = Math.max(0, config.cacheTtlMs ?? 30_000);
  const backoffBaseMs = Math.max(10, config.backoffBaseMs ?? 500);
  const backoffMaxMs = Math.max(backoffBaseMs, config.backoffMaxMs ?? 30_000);
  const clock = config.clock ?? (() => Date.now());
  const random = config.random ?? (() => Math.random());
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const WsCtor = config.WebSocketImpl ?? WebSocket;

  const log = (msg: string) => {
    callbacks.onLog?.(scrubSecrets(msg, apiKey));
  };

  const subscriptions = new Set<string>();
  const lastDayVolume = new Map<string, number>();
  const cache = new Map<string, CachedHistory>();
  const inFlight = new Map<string, Promise<HistoryResponse>>();
  const creditTimestamps: number[] = [];

  let ws: WebSocket | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let lastMessageMs = 0;
  let closing = false;

  const pruneCredits = (nowMs: number) => {
    const cutoff = nowMs - 60_000;
    while (creditTimestamps.length > 0 && creditTimestamps[0]! <= cutoff) {
      creditTimestamps.shift();
    }
  };

  const creditsUsedMinute = (nowMs = clock()): number => {
    pruneCredits(nowMs);
    return creditTimestamps.length;
  };

  const sendSubscribe = (syms: readonly string[]) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || syms.length === 0) return;
    ws.send(JSON.stringify({ action: "subscribe", params: { symbols: syms.join(",") } }));
  };

  const ensureSocket = () => {
    if (closing || ws !== null || subscriptions.size === 0) return;

    const url = `${wsUrl}?apikey=${encodeURIComponent(apiKey)}`;
    let socket: WebSocket;
    try {
      socket = new WsCtor(url);
    } catch (err) {
      const msg = scrubSecrets(err instanceof Error ? err.message : "WebSocket connect error", apiKey);
      log(`upstream ws init failed: ${msg}`);
      scheduleReconnect();
      return;
    }

    ws = socket;
    lastMessageMs = clock();

    socket.on("open", () => {
      if (ws !== socket || closing) return;
      reconnectAttempt = 0;
      lastMessageMs = clock();
      sendSubscribe(Array.from(subscriptions));
      callbacks.onStatus({ type: "status", state: "live" });

      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        const now = clock();
        if (now - lastMessageMs > silenceTimeoutMs) {
          log("upstream ws silent beyond watchdog; reconnecting");
          callbacks.onStatus({
            type: "status",
            state: "degraded",
            reason: "Upstream WebSocket silent; reconnecting",
          });
          if (typeof socket.terminate === "function") socket.terminate();
          else socket.close();
          return;
        }
        socket.send(JSON.stringify({ action: "heartbeat" }));
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    });

    socket.on("message", (raw) => {
      if (ws !== socket) return;
      lastMessageMs = clock();
      const text = typeof raw === "string" ? raw : raw.toString();
      let parsed: Record<string, unknown>;
      try {
        const val: unknown = JSON.parse(text);
        if (typeof val !== "object" || val === null || Array.isArray(val)) return;
        parsed = val as Record<string, unknown>;
      } catch (err) {
        const msg = scrubSecrets(err instanceof Error ? err.message : "Invalid WS JSON", apiKey);
        log(`upstream ws parse warning: ${msg}`);
        return;
      }

      if (parsed.event === "subscribe-status" && parsed.status !== "ok") {
        const reason = scrubSecrets(
          typeof parsed.message === "string" ? parsed.message : "Subscription warning",
          apiKey,
        );
        log(`upstream ws subscribe-status warning: ${reason}`);
        return;
      }

      const tick = parseTwelveDataWsEvent(parsed, lastDayVolume);
      if (tick) {
        callbacks.onTick(tick);
      }
    });

    socket.on("error", (err) => {
      const msg = scrubSecrets(err instanceof Error ? err.message : String(err), apiKey);
      log(`upstream ws error: ${msg}`);
    });

    socket.on("close", () => {
      if (ws === socket) ws = null;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (!closing && subscriptions.size > 0) {
        callbacks.onStatus({
          type: "status",
          state: "upstream_down",
          reason: "Upstream WebSocket disconnected",
        });
        scheduleReconnect();
      }
    });
  };

  const scheduleReconnect = () => {
    if (closing || reconnectTimer !== null || subscriptions.size === 0) return;
    const exp = Math.min(backoffMaxMs, backoffBaseMs * 2 ** reconnectAttempt);
    const delay = Math.round(exp * (0.5 + 0.5 * random()));
    reconnectAttempt++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      ensureSocket();
    }, delay);
    reconnectTimer.unref?.();
  };

  const subscribe = (syms: readonly string[]) => {
    const added: string[] = [];
    for (const s of syms) {
      if (!subscriptions.has(s)) {
        subscriptions.add(s);
        added.push(s);
      }
    }
    ensureSocket();
    if (added.length > 0 && ws?.readyState === WebSocket.OPEN) {
      sendSubscribe(added);
    }
  };

  const unsubscribe = (syms: readonly string[]) => {
    const removed: string[] = [];
    for (const s of syms) {
      if (subscriptions.delete(s)) removed.push(s);
    }
    if (removed.length > 0 && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ action: "unsubscribe", params: { symbols: removed.join(",") } }));
    }
  };

  const getHistory = async (
    sym: string,
    tf: string,
    fromSec: number,
    toSec: number,
    limit: number,
  ): Promise<HistoryResponse> => {
    const tdInterval = mapInterval(tf);
    if (!tdInterval) {
      throw new TwelveDataError(400, "unsupported_timeframe", `Unsupported timeframe: ${tf}`);
    }

    const clampedLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
    const cacheKey = `${sym}|${tdInterval}|${fromSec}|${toSec}|${clampedLimit}`;
    const nowMs = clock();

    const cached = cache.get(cacheKey);
    if (cached && nowMs - cached.fetchedAtMs < cacheTtlMs) {
      return cached.response;
    }

    const activeFlight = inFlight.get(cacheKey);
    if (activeFlight) return activeFlight;

    const promise = (async (): Promise<HistoryResponse> => {
      const reqTimeMs = clock();
      pruneCredits(reqTimeMs);
      if (creditTimestamps.length >= config.creditBudgetPerMin) {
        log(`credit budget reached (${creditTimestamps.length}/${config.creditBudgetPerMin}) for ${sym} ${tf}`);
        throw new TwelveDataError(429, "rate_limited", "Twelve Data credit budget exhausted");
      }
      creditTimestamps.push(reqTimeMs);

      const url = new URL(`${restBaseUrl}/time_series`);
      url.searchParams.set("symbol", sym);
      url.searchParams.set("interval", tdInterval);
      url.searchParams.set("outputsize", String(clampedLimit));
      url.searchParams.set("timezone", "UTC");
      url.searchParams.set("order", "ASC");
      url.searchParams.set("start_date", formatTdUtc(fromSec));
      url.searchParams.set("end_date", formatTdUtc(toSec));

      const headers: Record<string, string> = {};
      if (apiKey !== "proxy-injected") {
        headers.Authorization = `apikey ${apiKey}`;
      }

      let res: Response;
      try {
        res = await fetchFn(url.toString(), {
          headers,
          signal: AbortSignal.timeout(12_000),
        });
      } catch (err) {
        const msg = scrubSecrets(err instanceof Error ? err.message : "Twelve Data fetch failed", apiKey);
        log(`upstream REST fetch error for ${scrubSecrets(url.toString(), apiKey)}: ${msg}`);
        throw new TwelveDataError(502, "upstream_error", msg);
      }

      let body: unknown;
      try {
        body = await res.json();
      } catch (err) {
        const msg = scrubSecrets(err instanceof Error ? err.message : "Invalid upstream JSON", apiKey);
        log(`upstream REST parse error: ${msg}`);
        throw new TwelveDataError(502, "upstream_error", msg);
      }

      if (!res.ok) {
        const rawMsg =
          typeof body === "object" && body !== null && "message" in body && typeof (body as { message: unknown }).message === "string"
            ? (body as { message: string }).message
            : `Upstream HTTP ${res.status}`;
        const scrubbed = scrubSecrets(rawMsg, apiKey);
        log(`upstream REST HTTP ${res.status}: ${scrubbed}`);
        throw new TwelveDataError(res.status === 429 ? 429 : 502, res.status === 429 ? "rate_limited" : "upstream_error", scrubbed);
      }

      try {
        const normalized = parseTwelveDataRest(body, sym, tf, fromSec, toSec, clampedLimit, clock());
        if (cache.size >= 500) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
        cache.set(cacheKey, { fetchedAtMs: clock(), response: normalized });
        return normalized;
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : "Twelve Data error";
        const scrubbed = scrubSecrets(rawMsg, apiKey);
        log(`upstream REST data error: ${scrubbed}`);
        if (err instanceof TwelveDataError) {
          throw new TwelveDataError(err.statusCode, err.code, scrubbed);
        }
        throw new TwelveDataError(502, "upstream_error", scrubbed);
      }
    })().finally(() => {
      inFlight.delete(cacheKey);
    });

    inFlight.set(cacheKey, promise);
    return promise;
  };

  const close = async () => {
    closing = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore close errors during teardown
      }
      ws = null;
    }
    subscriptions.clear();
  };

  return {
    subscribe,
    unsubscribe,
    getHistory,
    creditsUsedMinute,
    close,
  };
}
