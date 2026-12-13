import {createLens} from "./lens.js";
import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import {
  alignTime,
  type Bar,
  type BarMsg,
  type BarUpdate,
  bucketEnd,
  bucketsBetween,
  nominalSeconds,
  parseTimeframe,
  PROTOCOL_VERSION,
  ReferenceSeriesStore,
  type StatusMsg,
  type TickMsg,
} from "@tape-b-bars/core";
import { WebSocket, WebSocketServer } from "ws";
import { type RelayConfig, type RelayConfigInput, resolveConfig, scrubSecrets } from "./config.js";
import { ReplayRing } from "./replayRing.js";
import { type DigestResult, MarketSimulator } from "./simulator.js";
import { createTwelveDataFeed, type TwelveDataFeed, TwelveDataError } from "./twelveData.js";

const MAX_HISTORY_LIMIT = 5000;
const DEFAULT_HISTORY_LIMIT = 500;
const MAX_CLIENT_FRAME_BYTES = 16_384;
const MAX_SUBSCRIPTIONS_PER_CLIENT = 10;
const MAX_WS_CLIENTS = 200;
const MAX_LOG_LINES = 500;
const WS_HEARTBEAT_MS = 10_000;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ttf": "font/ttf",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

export interface RelayServerOptions {
  readonly clock?: () => number;
  readonly tickIntervalMs?: number;
  readonly wsHeartbeatMs?: number;
  readonly forceEquityClosed?: boolean;
  readonly wsUrl?: string;
  readonly restBaseUrl?: string;
  readonly heartbeatMs?: number;
  readonly silenceTimeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly WebSocketImpl?: typeof WebSocket;
  readonly twelveDataFeed?: TwelveDataFeed;
}

export interface RelayServerInfo {
  readonly port: number;
  readonly url: string;
  readonly wsUrl: string;
}

export interface RelayServer {
  start(): Promise<RelayServerInfo>;
  stop(): Promise<void>;
  restartEpoch(): string;
  getLogs(): readonly string[];
  getEpoch(): string;
  /** Exposed for deterministic unit tests in simulator mode to advance buckets immediately. */
  stepSimulator(nowMs?: number): void;
}

interface ClientSession {
  readonly ws: WebSocket;
  readonly syms: Set<string>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(json);
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

function isAllowedOrigin(origin: string, allowedOrigins: readonly string[]): boolean {
  const norm = normalizeOrigin(origin);
  return allowedOrigins.some((allowed) => normalizeOrigin(allowed) === norm);
}

export function createRelayServer(
  configInput: RelayConfig | RelayConfigInput = {},
  opts: RelayServerOptions = {},
): RelayServer {
  const config = resolveConfig(configInput);
  const clock = opts.clock ?? (() => Date.now());
  const isSimulated = config.feedMode === "sim";
  const allowedSet = new Set(config.allowedSymbols);

  let epochCounter = 0;
  const nextEpoch = (): string => {
    epochCounter++;
    return `r-${epochCounter}-${crypto.randomBytes(3).toString("hex")}`;
  };
  let epoch = nextEpoch();
  let startedAtMs = clock();

  const logs: string[] = [];
  const appendLog = (msg: string): void => {
    const scrubbed = scrubSecrets(msg, config.apiKey);
    logs.push(scrubbed);
    if (logs.length > MAX_LOG_LINES) {
      logs.shift();
    }
  };

  const replayRing = new ReplayRing(config.replayRingSeconds);
  const clients = new Set<ClientSession>();
  const upstreamRefCounts = new Map<string, number>();
  const symStatuses = new Map<string, StatusMsg>();
  let globalUpstreamStatus: StatusMsg | null = null;

  // Per-IP sliding-window rate limiter (60s window)
  const ipRequests = new Map<string, number[]>();
  const checkRateLimit = (ip: string, nowMs: number): boolean => {
    const cutoff = nowMs - 60_000;
    let list = ipRequests.get(ip);
    if (!list) {
      if (ipRequests.size >= 2000) {
        // Evict stale entries before adding new IP
        for (const [k, tsList] of ipRequests) {
          if (tsList.length === 0 || tsList[tsList.length - 1]! <= cutoff) {
            ipRequests.delete(k);
          }
        }
        if (ipRequests.size >= 2000) {
          const oldest = ipRequests.keys().next().value;
          if (oldest !== undefined) ipRequests.delete(oldest);
        }
      }
      list = [];
      ipRequests.set(ip, list);
    }
    while (list.length > 0 && list[0]! <= cutoff) {
      list.shift();
    }
    if (list.length >= config.rateLimitPerIpPerMin) {
      return false;
    }
    list.push(nowMs);
    return true;
  };

  const sendSafe = (ws: WebSocket, frame: string): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 1_048_576) return;
    ws.send(frame);
  };

  const broadcastTick = (tick: { readonly sym: string; readonly ts: number; readonly p: number; readonly size?: number }): void => {
    const { frameJson } = replayRing.push(tick.sym, tick.ts, (seq): TickMsg => ({
      type: "tick",
      sym: tick.sym,
      ts: tick.ts,
      p: tick.p,
      ...(tick.size !== undefined ? { size: tick.size } : {}),
      seq,
    }));

    for (const client of clients) {
      if (client.syms.has(tick.sym)) {
        sendSafe(client.ws, frameJson);
      }
    }
  };

  const broadcastBar = (bar: BarMsg): void => {
    const wire = {
      type: bar.type,
      sym: bar.sym,
      tf: bar.tf,
      t: bar.t,
      o: bar.o,
      h: bar.h,
      l: bar.l,
      c: bar.c,
      v: Number.isNaN(bar.v) ? null : bar.v,
      authority: bar.authority,
      ...(bar.asOf !== undefined ? { asOf: bar.asOf } : {}),
      ...(bar.cutoff !== undefined ? { cutoff: bar.cutoff } : {}),
    };
    const json = JSON.stringify(wire);
    for (const client of clients) {
      if (client.syms.has(bar.sym)) {
        sendSafe(client.ws, json);
      }
    }
  };

  const broadcastStatus = (status: StatusMsg): void => {
    const cleanReason = status.reason !== undefined ? scrubSecrets(status.reason, config.apiKey) : undefined;
    const cleanStatus: StatusMsg = {
      type: "status",
      state: status.state,
      ...(status.sym !== undefined ? { sym: status.sym } : {}),
      ...(cleanReason !== undefined ? { reason: cleanReason } : {}),
    };

    if (cleanStatus.sym !== undefined) {
      symStatuses.set(cleanStatus.sym, cleanStatus);
    } else {
      globalUpstreamStatus = cleanStatus;
    }

    const json = JSON.stringify(cleanStatus);
    for (const client of clients) {
      if (cleanStatus.sym === undefined || client.syms.has(cleanStatus.sym)) {
        sendSafe(client.ws, json);
      }
    }
  };

  // Track ReferenceSeriesStore per (sym, tf) in Twelve Data mode for /v1/digest
  const tdStores = new Map<string, ReferenceSeriesStore>();
  const getTdStore = (sym: string, tfStr: string): ReferenceSeriesStore => {
    const key = `${sym}|${tfStr}`;
    let store = tdStores.get(key);
    if (!store) {
      store = new ReferenceSeriesStore({ timeframe: parseTimeframe(tfStr), retainBuckets: 64 });
      tdStores.set(key, store);
    }
    return store;
  };

  let simulator: MarketSimulator | null = null;
  let tdFeed: TwelveDataFeed | null = null;

  if (isSimulated) {
    simulator = new MarketSimulator(
      {
        onTick: (tick) => broadcastTick(tick),
        onBar: (bar) => broadcastBar(bar),
        onStatus: (status) => broadcastStatus(status),
      },
      {
        symbols: config.allowedSymbols,
        clock,
        ...(opts.tickIntervalMs !== undefined ? { tickIntervalMs: opts.tickIntervalMs } : {}),
        ...(opts.forceEquityClosed !== undefined ? { forceEquityClosed: opts.forceEquityClosed } : {}),
      },
    );
  } else {
    tdFeed =
      opts.twelveDataFeed ??
      createTwelveDataFeed(
        {
          ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
          creditBudgetPerMin: config.creditBudgetPerMin,
          clock,
          ...(opts.wsUrl !== undefined ? { wsUrl: opts.wsUrl } : {}),
          ...(opts.restBaseUrl !== undefined ? { restBaseUrl: opts.restBaseUrl } : {}),
          ...(opts.heartbeatMs !== undefined ? { heartbeatMs: opts.heartbeatMs } : {}),
          ...(opts.silenceTimeoutMs !== undefined ? { silenceTimeoutMs: opts.silenceTimeoutMs } : {}),
          ...(opts.cacheTtlMs !== undefined ? { cacheTtlMs: opts.cacheTtlMs } : {}),
          ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
          ...(opts.WebSocketImpl !== undefined ? { WebSocketImpl: opts.WebSocketImpl } : {}),
        },
        {
          onTick: (tick) => {
            broadcastTick(tick);
            for (const [key, store] of tdStores) {
              if (key.startsWith(`${tick.sym}|`)) {
                store.applyTicks([
                  {
                    ts: tick.ts,seq:replayRing.currentSeq(tick.sym),
                    p: tick.p,
                    ...(tick.size !== undefined ? { size: tick.size } : {}),
                  },
                ]);
              }
            }
          },
          onStatus: (status) => broadcastStatus(status),
          onLog: (line) => appendLog(line),
        },
      );
  }

  const acquireUpstreamSym = (sym: string): void => {
    const prev = upstreamRefCounts.get(sym) ?? 0;
    upstreamRefCounts.set(sym, prev + 1);
    if (prev === 0 && tdFeed) {
      tdFeed.subscribe([sym]);
    }
  };

  const releaseUpstreamSym = (sym: string): void => {
    const prev = upstreamRefCounts.get(sym) ?? 0;
    if (prev <= 1) {
      upstreamRefCounts.delete(sym);
      if (tdFeed) tdFeed.unsubscribe([sym]);
    } else {
      upstreamRefCounts.set(sym, prev - 1);
    }
  };

  const serveStatic = (reqPath: string, method: string, res: ServerResponse): void => {
    const rootDir = path.resolve(config.demoDistDir);
    if (!fs.existsSync(rootDir)) {
      sendJson(res, 404, { error: "not_found", message: "Demo build not found" });
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(reqPath);
    } catch {
      sendJson(res, 400, { error: "bad_request", message: "Malformed path" });
      return;
    }

    if (decodedPath.includes("\0")) {
      sendJson(res, 400, { error: "bad_request", message: "Invalid path" });
      return;
    }

    const relRequest = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const resolvedPath = path.resolve(rootDir, relRequest);
    const rel = path.relative(rootDir, resolvedPath);

    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      sendJson(res, 403, { error: "forbidden", message: "Path traversal denied" });
      return;
    }

    let targetFile = resolvedPath;
    if (fs.existsSync(targetFile) && fs.statSync(targetFile).isDirectory()) {
      targetFile = path.join(targetFile, "index.html");
    }

    if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
      sendJson(res, 404, { error: "not_found", message: "Not found" });
      return;
    }

    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(targetFile);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      sendJson(res, 403, { error: "forbidden", message: "Path traversal denied" });
      return;
    }

    const ext = path.extname(realTarget).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const data = fs.readFileSync(realTarget);

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": data.byteLength,
      "Cache-Control": [".html",".css",".js"].includes(ext) ? "no-cache" : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    });
    if (method === "HEAD") {
      res.end();
    } else {
      res.end(data);
    }
  };

  const lens=createLens(clock,sendJson);
  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = req.headers.origin;
    if (config.allowedOrigins) {
      if (origin !== undefined) {
        if (isAllowedOrigin(origin, config.allowedOrigins)) {
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader("Vary", "Origin");
        } else {
          sendJson(res, 403, { error: "forbidden_origin", message: "Origin not allowed" });
          return;
        }
      }
    } else {
      res.setHeader("Access-Control-Allow-Origin", "*");
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if(pathname==="/mcp"||pathname==="/v1/lens"){
      if(req.method==="POST"&&!checkRateLimit(req.socket.remoteAddress??"unknown",clock()))return sendJson(res,429,{error:"rate_limited"});
      return lens(req,res,pathname);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed", message: "Method not allowed" });
      return;
    }

    if (pathname === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        mode: config.feedMode,
        simulated: isSimulated,
        epoch,
        uptimeMs: Math.max(0, clock() - startedAtMs),
        symbols: config.allowedSymbols,
        clients: clients.size,
        creditsUsedMinute: tdFeed ? tdFeed.creditsUsedMinute(clock()) : 0,
        creditsLimitMinute: config.creditBudgetPerMin,
      });
      return;
    }

    if (pathname === "/v1/history") {
      const clientIp = req.socket.remoteAddress ?? "unknown";
      const nowMs = clock();
      if (!checkRateLimit(clientIp, nowMs)) {
        res.setHeader("Retry-After", "60");
        sendJson(res, 429, { error: "rate_limited", message: "Per-IP rate limit exceeded" });
        return;
      }

      const sym = url.searchParams.get("sym")?.trim() ?? "";
      if (!sym || !allowedSet.has(sym)) {
        sendJson(res, 400, { error: "unknown_symbol", message: `Disallowed or missing symbol: ${sym}` });
        return;
      }

      const tfStr = url.searchParams.get("tf")?.trim() ?? "1m";
      let parsedTf;
      try {
        parsedTf = parseTimeframe(tfStr);
      } catch {
        sendJson(res, 400, { error: "invalid_timeframe", message: `Invalid timeframe: ${tfStr}` });
        return;
      }

      const rawLimit = url.searchParams.get("limit");
      let limit = DEFAULT_HISTORY_LIMIT;
      if (rawLimit !== null && rawLimit.trim() !== "") {
        const parsedLimit = Number(rawLimit);
        if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
          sendJson(res, 400, { error: "invalid_limit", message: `Invalid limit: ${rawLimit}` });
          return;
        }
        limit = Math.min(MAX_HISTORY_LIMIT, Math.floor(parsedLimit));
      }

      const rawTo = url.searchParams.get("to");
      const rawFrom = url.searchParams.get("from");
      const toNum = rawTo !== null && rawTo.trim() !== "" ? Number(rawTo) : Math.floor(nowMs / 1000);
      const fromNum =
        rawFrom !== null && rawFrom.trim() !== ""
          ? Number(rawFrom)
          : toNum - limit * nominalSeconds(parsedTf);

      if (!Number.isFinite(fromNum) || !Number.isFinite(toNum) || fromNum > toNum) {
        sendJson(res, 400, { error: "invalid_range", message: "Invalid from/to range" });
        return;
      }

      const fromSec = Math.floor(fromNum);
      const toSec = Math.floor(toNum);

      // Seconds are built from retained events. Minute OHLC cannot resolve intrabar paths.
      if(parsedTf.unit==="s"){
        const recent=new ReferenceSeriesStore({timeframe:parsedTf,retainBuckets:5000});
        recent.applyTicks(replayRing.recent(sym,nowMs).sort((a,b)=>a.ts-b.ts||a.seq-b.seq));
        const rows=recent.slice(0,recent.length).filter(b=>b.t>=fromSec&&b.t<=toSec).slice(-limit);
        sendJson(res,200,{sym,tf:tfStr,asOf:nowMs,absentMeans:"unknown",
          coverage:{from:rows[0]?.t??toSec,to:rows.at(-1)?.t??toSec},
          bars:rows.map(b=>[b.t,b.o,b.h,b.l,b.c,Number.isFinite(b.v)?b.v:null]),exhausted:true});
        return;
      }
      if (simulator) {
        const history = simulator.getHistory(sym, tfStr, fromSec, toSec, limit, nowMs);
        sendJson(res, 200, history);
        return;
      }

      if (tdFeed) {
        try {
          const history = await tdFeed.getHistory(sym, tfStr, fromSec, toSec, limit);
          const store = getTdStore(sym, tfStr);
          const updates: BarUpdate[] = history.bars.map(([t, o, h, l, c, v]) => {
            const bar: Bar = { t, o, h, l, c, v: v === null ? Number.NaN : v };
            const endMs = bucketEnd(t, parsedTf) * 1000;
            const authority = endMs <= history.asOf ? "final" : "snapshot";
            return {
              bar,
              authority,
              asOf: history.asOf,
            };
          });
          if (updates.length > 0) store.mergeBars(updates);
          sendJson(res, 200, history);
          return;
        } catch (err) {
          if (err instanceof TwelveDataError) {
            const msg = scrubSecrets(err.message, config.apiKey);
            appendLog(`HTTP /v1/history error (${err.code}): ${msg}`);
            sendJson(res, err.statusCode, { error: err.code, message: msg });
            return;
          }
          const msg = scrubSecrets(err instanceof Error ? err.message : "Upstream error", config.apiKey);
          appendLog(`HTTP /v1/history unexpected error: ${msg}`);
          sendJson(res, 502, { error: "upstream_error", message: msg });
          return;
        }
      }

      sendJson(res, 500, { error: "internal_error", message: "Feed unavailable" });
      return;
    }

    if (pathname === "/v1/digest") {
      const clientIp = req.socket.remoteAddress ?? "unknown";
      const nowMs = clock();
      if (!checkRateLimit(clientIp, nowMs)) {
        res.setHeader("Retry-After", "60");
        sendJson(res, 429, { error: "rate_limited", message: "Per-IP rate limit exceeded" });
        return;
      }

      const sym = url.searchParams.get("sym")?.trim() ?? "";
      if (!sym || !allowedSet.has(sym)) {
        sendJson(res, 400, { error: "unknown_symbol", message: `Disallowed or missing symbol: ${sym}` });
        return;
      }

      const tfStr = url.searchParams.get("tf")?.trim() ?? "1m";
      let parsedTf;
      try {
        parsedTf = parseTimeframe(tfStr);
      } catch {
        sendJson(res, 400, { error: "invalid_timeframe", message: `Invalid timeframe: ${tfStr}` });
        return;
      }

      const rawFrom = url.searchParams.get("from");
      const rawTo = url.searchParams.get("to");
      if (rawFrom === null || rawTo === null || rawFrom.trim() === "" || rawTo.trim() === "") {
        sendJson(res, 400, { error: "invalid_range", message: "from and to are required" });
        return;
      }
      const fromNum = Number(rawFrom);
      const toNum = Number(rawTo);
      if (!Number.isFinite(fromNum) || !Number.isFinite(toNum)) {
        sendJson(res, 400, { error: "invalid_range", message: "Invalid from/to values" });
        return;
      }

      const alignedFrom = alignTime(Math.floor(fromNum), parsedTf);
      const alignedTo = alignTime(Math.floor(toNum), parsedTf);
      if (alignedFrom > alignedTo) {
        sendJson(res, 400, { error: "invalid_range", message: "from must be <= to" });
        return;
      }

      if (simulator) {
        const digest = simulator.getDigest(sym, tfStr, alignedFrom, alignedTo);
        sendJson(res, 200, digest);
        return;
      }

      const store = getTdStore(sym, tfStr);
      const d = store.digest(alignedFrom, alignedTo);
      const expectedSlots = bucketsBetween(alignedFrom, alignedTo, parsedTf) + 1;
      const digest: DigestResult = {
        sym,
        tf: tfStr,
        from: alignedFrom,
        to: alignedTo,
        expectedSlots,
        bars: d.count,
        missingSlots: Math.max(0, expectedSlots - d.count),
        revised: d.revised,
        conflicts: d.conflicts,
        hash: d.hash,
        simulated: false,
      };
      sendJson(res, 200, digest);
      return;
    }

    serveStatic(pathname, req.method, res);
  };

  const httpServer = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch((err) => {
      const msg = scrubSecrets(err instanceof Error ? err.message : "Internal error", config.apiKey);
      appendLog(`Unhandled HTTP error: ${msg}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error", message: "Internal server error" });
      }
    });
  });

  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/v1/stream") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    if (config.allowedOrigins) {
      const origin = req.headers.origin;
      if (origin !== undefined && !isAllowedOrigin(origin, config.allowedOrigins)) {
        appendLog(`Rejected WS upgrade from disallowed origin: ${origin}`);
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    }

    if (clients.size >= MAX_WS_CLIENTS) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    const session: ClientSession = { ws, syms: new Set() };
    clients.add(session);

    sendSafe(
      ws,
      JSON.stringify({
        type: "hello",
        v: PROTOCOL_VERSION,
        epoch,
        serverTime: clock(),
        heartbeatMs: WS_HEARTBEAT_MS,
        simulated: isSimulated,
      }),
    );

    if (globalUpstreamStatus && globalUpstreamStatus.state !== "live") {
      sendSafe(ws, JSON.stringify(globalUpstreamStatus));
    }

    ws.on("message", (raw) => {
      const rawText = typeof raw === "string" ? raw : raw.toString("utf8");
      if (Buffer.byteLength(rawText, "utf8") > MAX_CLIENT_FRAME_BYTES) {
        sendSafe(
          ws,
          JSON.stringify({ type: "error", code: "bad_message", message: "Message too large" }),
        );
        return;
      }

      let msg: unknown;
      try {
        msg = JSON.parse(rawText);
      } catch {
        sendSafe(
          ws,
          JSON.stringify({ type: "error", code: "bad_message", message: "Invalid JSON" }),
        );
        return;
      }

      if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
        sendSafe(
          ws,
          JSON.stringify({ type: "error", code: "bad_message", message: "Expected object frame" }),
        );
        return;
      }

      const obj = msg as Record<string, unknown>;

      if (obj.type === "subscribe") {
        if (!Array.isArray(obj.syms)) {
          sendSafe(
            ws,
            JSON.stringify({ type: "error", code: "bad_message", message: "syms must be an array" }),
          );
          return;
        }

        const rawResume = obj.resume;
        const hasResume =
          typeof rawResume === "object" && rawResume !== null && !Array.isArray(rawResume);
        const resumeObj = hasResume ? (rawResume as Record<string, unknown>) : null;
        const resumeEpochMatches = resumeObj !== null && resumeObj.epoch === epoch;
        const lastSeqObj =
          resumeObj &&
          typeof resumeObj.lastSeq === "object" &&
          resumeObj.lastSeq !== null &&
          !Array.isArray(resumeObj.lastSeq)
            ? (resumeObj.lastSeq as Record<string, unknown>)
            : null;

        for (const rawSym of obj.syms) {
          if (typeof rawSym !== "string" || !allowedSet.has(rawSym)) {
            sendSafe(
              ws,
              JSON.stringify({
                type: "error",
                code: "unknown_symbol",
                message: `Unknown or disallowed symbol: ${String(rawSym)}`,
              }),
            );
            continue;
          }

          if (!session.syms.has(rawSym)) {
            if (session.syms.size >= MAX_SUBSCRIPTIONS_PER_CLIENT) {
              sendSafe(
                ws,
                JSON.stringify({
                  type: "error",
                  code: "rate_limited",
                  message: "Too many subscriptions",
                }),
              );
              break;
            }
            session.syms.add(rawSym);
            acquireUpstreamSym(rawSym);
          }

          if (hasResume) {
            const seqVal = lastSeqObj?.[rawSym];
            if (!resumeEpochMatches) {
              if (typeof seqVal === "number") {
                sendSafe(
                  ws,
                  JSON.stringify({
                    type: "resync",
                    sym: rawSym,
                    fromTime: Math.max(0, Math.floor(clock() / 1000) - 60),
                  }),
                );
              }
            } else if (typeof seqVal === "number") {
              const res = replayRing.resume(rawSym, seqVal, clock());
              if (res.ok) {
                for (const frame of res.frames) {
                  sendSafe(ws, frame);
                }
              } else {
                sendSafe(
                  ws,
                  JSON.stringify({
                    type: "resync",
                    sym: rawSym,
                    fromTime: res.fromTimeSec,
                  }),
                );
              }
            }
          }

          if (simulator) {
            const st = simulator.getStatus(rawSym, clock());
            if (st.state !== "live") {
              sendSafe(ws, JSON.stringify(st));
            }
          } else {
            const st = symStatuses.get(rawSym);
            if (st && st.state !== "live") {
              sendSafe(ws, JSON.stringify(st));
            }
          }
        }
        return;
      }

      if (obj.type === "unsubscribe") {
        if (!Array.isArray(obj.syms)) {
          sendSafe(
            ws,
            JSON.stringify({ type: "error", code: "bad_message", message: "syms must be an array" }),
          );
          return;
        }
        for (const rawSym of obj.syms) {
          if (typeof rawSym === "string" && session.syms.delete(rawSym)) {
            releaseUpstreamSym(rawSym);
          }
        }
        return;
      }

      sendSafe(
        ws,
        JSON.stringify({ type: "error", code: "bad_message", message: "Unsupported client message type" }),
      );
    });

    const cleanup = () => {
      if (!clients.delete(session)) return;
      for (const sym of session.syms) {
        releaseUpstreamSym(sym);
      }
      session.syms.clear();
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);
  });

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let running = false;

  const start = async (): Promise<RelayServerInfo> => {
    if (!running) {
      startedAtMs = clock();
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error) => {
          httpServer.off("error", onErr);
          reject(err);
        };
        httpServer.once("error", onErr);
        httpServer.listen(config.port, "0.0.0.0", () => {
          httpServer.off("error", onErr);
          resolve();
        });
      });

      running = true;
      simulator?.start();

      const hbMs = Math.max(20, opts.wsHeartbeatMs ?? WS_HEARTBEAT_MS);
      heartbeatTimer = setInterval(() => {
        const hb = JSON.stringify({ type: "hb", serverTime: clock() });
        for (const client of clients) {
          sendSafe(client.ws, hb);
        }
      }, hbMs);
      heartbeatTimer.unref?.();
    }

    const addr = httpServer.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : config.port;
    return {
      port,
      url: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}/v1/stream`,
    };
  };

  const stop = async (): Promise<void> => {
    if (!running) return;
    running = false;
    simulator?.stop();

    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    for (const client of Array.from(clients)) {
      try {
        client.ws.close(1001, "Server shutting down");
      } catch {
        // ignore close errors
      }
    }

    if (tdFeed) {
      await tdFeed.close();
    }

    await new Promise<void>((resolve) => {
      const forceTimer = setTimeout(() => {
        for (const client of Array.from(clients)) {
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
        }
        resolve();
      }, 250);
      forceTimer.unref?.();
      wss.close(() => {
        clearTimeout(forceTimer);
        resolve();
      });
    });

    clients.clear();
    upstreamRefCounts.clear();

    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  };

  const restartEpoch = (): string => {
    epoch = nextEpoch();
    replayRing.clear();
    for (const client of Array.from(clients)) {
      try {
        client.ws.close(1012, "Relay epoch restarted");
      } catch {
        // ignore
      }
    }
    return epoch;
  };

  return {
    start,
    stop,
    restartEpoch,
    getLogs: () => [...logs],
    getEpoch: () => epoch,
    stepSimulator: (nowMs?: number) => {
      simulator?.step(nowMs);
    },
  };
}
