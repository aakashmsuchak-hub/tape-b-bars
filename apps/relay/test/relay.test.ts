import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  alignTime,
  type Bar,
  type HistoryResponse,
  parseServerMessage,
  parseTimeframe,
  ReferenceSeriesStore,
  type ServerMsg,
} from "@tape-b-bars/core";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { parseConfig, scrubSecrets } from "../src/config.js";
import { ReplayRing } from "../src/replayRing.js";
import { createRelayServer, type RelayServer } from "../src/server.js";
import { isUsEquityOpen } from "../src/simulator.js";
import { mapInterval, parseTwelveDataRest, parseTwelveDataWsEvent } from "../src/twelveData.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "../../../fixtures/twelvedata");

function loadJsonFixture<T>(filename: string): T {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, filename), "utf8")) as T;
}

class WsHarness {
  readonly ws: WebSocket;
  readonly rawFrames: string[] = [];
  readonly messages: ServerMsg[] = [];
  readonly parseFailures: string[] = [];
  private waiters: Array<() => void> = [];
  closed = false;

  constructor(url: string, headers?: Record<string, string>) {
    this.ws = new WebSocket(url, headers ? { headers } : undefined);
    this.ws.on("message", (raw) => {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      this.rawFrames.push(text);
      const parsed = parseServerMessage(text);
      if (parsed.ok) {
        this.messages.push(parsed.msg);
      } else {
        this.parseFailures.push(`${parsed.error}: ${text}`);
      }
      const pending = this.waiters;
      this.waiters = [];
      for (const wake of pending) wake();
    });
    this.ws.on("close", () => {
      this.closed = true;
      const pending = this.waiters;
      this.waiters = [];
      for (const wake of pending) wake();
    });
  }

  async waitFor<T extends ServerMsg = ServerMsg>(
    predicate: (msg: ServerMsg, idx: number) => boolean,
    timeoutMs = 3000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      for (let i = 0; i < this.messages.length; i++) {
        const m = this.messages[i]!;
        if (predicate(m, i)) return m as T;
      }
      if (this.closed) {
        throw new Error(`WebSocket closed before matching message arrived (got ${this.messages.length} msgs)`);
      }
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error(`Timed out waiting for WS message (got ${JSON.stringify(this.messages)})`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(rem, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async waitForClose(timeoutMs = 3000): Promise<void> {
    if (this.closed) return;
    const deadline = Date.now() + timeoutMs;
    while (!this.closed) {
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error("Timed out waiting for WS close");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(rem, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  sendJson(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  close(): void {
    this.ws.close();
  }
}

const cleanupServers: RelayServer[] = [];
const cleanupSockets: WsHarness[] = [];
const cleanupDirs: string[] = [];

afterEach(async () => {
  for (const s of cleanupSockets.splice(0)) {
    try {
      s.close();
    } catch {
      // ignore
    }
  }
  for (const srv of cleanupServers.splice(0)) {
    await srv.stop();
  }
  for (const dir of cleanupDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("config & secret scrubbing", () => {
  it("resolves FEED=auto to sim without key and twelvedata with key", () => {
    const simCfg = parseConfig({ FEED: "auto" });
    expect(simCfg.feedMode).toBe("sim");
    expect("apiKey" in simCfg).toBe(false);
    expect(simCfg.allowedSymbols).toEqual(["BTC/USD", "ETH/USD", "AAPL", "EUR/USD"]);
    expect(simCfg.creditBudgetPerMin).toBe(55);
    expect(simCfg.replayRingSeconds).toBe(180);
    expect(simCfg.port).toBe(8080);
    expect(simCfg.rateLimitPerIpPerMin).toBe(240);
    expect(simCfg.demoDistDir.endsWith(path.join("apps", "demo", "dist"))).toBe(true);

    const tdCfg = parseConfig({ TWELVE_DATA_API_KEY: "  my_key_123  ", FEED: "auto" });
    expect(tdCfg.feedMode).toBe("twelvedata");
    expect(tdCfg.apiKey).toBe("my_key_123");

    const forcedSim = parseConfig({ TWELVE_DATA_API_KEY: "my_key_123", FEED: "sim" });
    expect(forcedSim.feedMode).toBe("sim");
    expect(forcedSim.apiKey).toBe("my_key_123");
  });

  it("scrubs exact secrets, URL-encoded secrets, and apikey query params", () => {
    const secret = "td+secret/key=999";
    const encoded = encodeURIComponent(secret);
    const raw = `GET wss://ws.twelvedata.com/v1/quotes/price?apikey=${encoded}&x=1 failed with ${secret} and ?apikey=other_leak_123 and Authorization: apikey ${secret}`;
    const scrubbed = scrubSecrets(raw, secret);

    expect(scrubbed).not.toContain(secret);
    expect(scrubbed).not.toContain(encoded);
    expect(scrubbed).not.toContain("other_leak_123");
    expect(scrubbed).toContain("REDACTED");
  });
});

describe("ReplayRing", () => {
  it("assigns monotonic per-symbol seq, replays missed ticks, and signals resync when evicted", () => {
    const ring = new ReplayRing(10, 20_000);
    const r1 = ring.push("BTC/USD", 100_000, (seq) => ({ type: "tick", sym: "BTC/USD", ts: 100_000, p: 100, seq }));
    const r2 = ring.push("BTC/USD", 104_000, (seq) => ({ type: "tick", sym: "BTC/USD", ts: 104_000, p: 101, seq }));
    const e1 = ring.push("ETH/USD", 104_000, (seq) => ({ type: "tick", sym: "ETH/USD", ts: 104_000, p: 3000, seq }));

    expect(r1.seq).toBe(1);
    expect(r2.seq).toBe(2);
    expect(e1.seq).toBe(1);

    expect(ring.resume("BTC/USD", 2)).toEqual({ ok: true, frames: [] });
    expect(ring.resume("BTC/USD", 1)).toEqual({ ok: true, frames: [r2.frameJson] });
    expect(ring.resume("BTC/USD", 0)).toEqual({ ok: true, frames: [r1.frameJson, r2.frameJson] });

    // Push beyond 10s window -> seq 1 (100_000) is pruned when 112_000 arrives
    const r3 = ring.push("BTC/USD", 112_000, (seq) => ({ type: "tick", sym: "BTC/USD", ts: 112_000, p: 102, seq }));
    expect(r3.seq).toBe(3);

    expect(ring.resume("BTC/USD", 1)).toEqual({ ok: true, frames: [r2.frameJson, r3.frameJson] });
    const expired = ring.resume("BTC/USD", 0);
    expect(expired.ok).toBe(false);
    if (!expired.ok) {
      expect(Number.isInteger(expired.fromTimeSec)).toBe(true);
      expect(expired.fromTimeSec).toBe(100);
    }
  });

  it("enforces max 20,000 items cap", () => {
    const ring = new ReplayRing(100_000, 20_000);
    for (let i = 0; i < 20_005; i++) {
      ring.push("BTC/USD", 1_700_000_000_000 + i, (seq) => ({
        type: "tick",
        sym: "BTC/USD",
        ts: 1_700_000_000_000 + i,
        p: 50_000,
        seq,
      }));
    }
    expect(ring.resume("BTC/USD", 4).ok).toBe(false);
    const okRes = ring.resume("BTC/USD", 5);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.frames.length).toBe(20_000);
    }
  });
});

describe("Twelve Data normalisation on recorded fixtures (zero network)", () => {
  it("maps native intervals cleanly", () => {
    expect(mapInterval("1m")).toBe("1min");
    expect(mapInterval("5m")).toBe("5min");
    expect(mapInterval("15m")).toBe("15min");
    expect(mapInterval("30m")).toBe("30min");
    expect(mapInterval("1h")).toBe("1h");
    expect(mapInterval("2h")).toBe("2h");
    expect(mapInterval("4h")).toBe("4h");
    expect(mapInterval("1d")).toBe("1day");
    expect(mapInterval("1w")).toBe("1week");
    expect(mapInterval("1M")).toBe("1month");
    expect(mapInterval("1s")).toBeNull();
    expect(mapInterval("3m")).toBeNull();
  });

  it("normalises fixtures/twelvedata/btc-1min.json without clamping or classifying", () => {
    const fixture = loadJsonFixture<Record<string, unknown>>("btc-1min.json");
    const reqFrom = Date.UTC(2026, 11, 13, 8, 25, 0) / 1000;
    const reqTo = Date.UTC(2026, 11, 13, 8, 35, 0) / 1000;
    const asOfMs = Date.UTC(2026, 11, 13, 8, 35, 20);

    const full = parseTwelveDataRest(fixture, "BTC/USD", "1m", reqFrom, reqTo, 500, asOfMs);
    expect(full.sym).toBe("BTC/USD");
    expect(full.tf).toBe("1m");
    expect(full.asOf).toBe(asOfMs);
    expect(full.absentMeans).toBe("unknown");
    expect(full.coverage).toEqual({ from: reqFrom, to: reqTo });
    expect(full.bars.length).toBe(6);
    expect(full.bars[0]).toEqual([
      Date.UTC(2026, 11, 13, 8, 30, 0) / 1000,
      94210.5,
      94245.1,
      94198.0,
      94238.75,
      null,
    ]);
    expect(full.bars[5]?.[5]).toBeNull();

    // Limit reached -> coverage clipped to first returned bar
    const clipped = parseTwelveDataRest(fixture, "BTC/USD", "1m", reqFrom, reqTo, 6, asOfMs);
    expect(clipped.coverage).toEqual({
      from: Date.UTC(2026, 11, 13, 8, 30, 0) / 1000,
      to: reqTo,
    });

    // Does NOT clamp invalid high < open, supports ISO/date-only UTC, sorts ascending, parses numeric volume
    const mixed = parseTwelveDataRest(
      {
        status: "ok",
        values: [
          { datetime: "2026-12-12T10:00:00Z", open: "100", high: "95", low: "90", close: "99", volume: "420" },
          { datetime: "2026-12-11", open: "90", high: "95", low: "88", close: "94", volume: "" },
        ],
      },
      "AAPL",
      "1d",
      0,
      2_000_000_000,
      100,
      asOfMs,
    );
    expect(mixed.bars[0]).toEqual([Date.UTC(2026, 11, 11) / 1000, 90, 95, 88, 94, null]);
    expect(mixed.bars[1]).toEqual([Date.UTC(2026, 11, 12, 10, 0, 0) / 1000, 100, 95, 90, 99, 420]);

    // Twelve Data "No data is available" error maps cleanly to empty bars with honest coverage
    const noData = parseTwelveDataRest(
      { status: "error", code: 400, message: "No data is available on the specified dates." },
      "AAPL",
      "1m",
      reqFrom,
      reqTo,
      500,
      asOfMs,
    );
    expect(noData.bars).toEqual([]);
    expect(noData.absentMeans).toBe("unknown");
    expect(noData.coverage).toEqual({ from: reqFrom, to: reqTo });
  });

  it("normalises fixtures/twelvedata/ws-events.json with crypto omitted size and equity day_volume deltas", () => {
    const events = loadJsonFixture<unknown[]>("ws-events.json");
    const lastDayVolume = new Map<string, number>();
    const parsed = events.map((ev) => parseTwelveDataWsEvent(ev, lastDayVolume));

    expect(parsed[0]).toBeNull(); // subscribe-status
    expect(parsed[1]).toEqual({ sym: "BTC/USD", ts: 1797150901000, p: 94316.25 });
    expect("size" in parsed[1]!).toBe(false);
    expect(parsed[2]).toEqual({ sym: "ETH/USD", ts: 1797150902000, p: 3421.85 });
    expect("size" in parsed[2]!).toBe(false);
    expect(parsed[3]).toEqual({ sym: "EUR/USD", ts: 1797150903000, p: 1.08432 });
    expect("size" in parsed[3]!).toBe(false);

    // AAPL day_volume deltas: initial baseline -> 0, +450 -> 450, unchanged -> 0, reset -> 0
    expect(parsed[4]).toEqual({ sym: "AAPL", ts: 1797001201000, p: 246.82, size: 0 });
    expect(parsed[5]).toEqual({ sym: "AAPL", ts: 1797001202000, p: 246.88, size: 450 });
    expect(parsed[6]).toEqual({ sym: "AAPL", ts: 1797001203000, p: 246.86, size: 0 });
    expect(parsed[7]).toEqual({ sym: "AAPL", ts: 1797087601000, p: 247.1, size: 0 });
  });
});

describe("AC-HYG-03 key scrubbing, credit guards, and upstream WS watchdog", () => {
  it("never leaks apiKey across /healthz, /v1/history errors, WS frames, or logs", async () => {
    const secret = "td_secret_test_key_999";
    const fixture = loadJsonFixture<Record<string, unknown>>("btc-1min.json");
    let fetchCalls = 0;

    // Spin up local mock upstream Twelve Data WS server
    const upstreamWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => upstreamWss.once("listening", resolve));
    const upstreamAddr = upstreamWss.address() as { port: number };
    const upstreamSockets: WebSocket[] = [];
    upstreamWss.on("connection", (sock) => {
      upstreamSockets.push(sock);
      sock.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { action?: string };
        if (msg.action === "subscribe") {
          sock.send(
            JSON.stringify({
              event: "price",
              symbol: "BTC/USD",
              timestamp: 1797150905,
              price: 94333.5,
            }),
          );
        }
      });
    });

    let nowMs = 1_797_150_900_000;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls++;
      const urlStr = String(input);
      if (urlStr.includes("ETH")) {
        // Simulate upstream error message that echoes raw secret + URL query param + auth header
        return new Response(
          JSON.stringify({
            status: "error",
            code: 401,
            message: `Invalid apikey=${secret} (${encodeURIComponent(secret)}) Authorization: apikey ${secret}`,
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(fixture), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const server = createRelayServer(
      {
        apiKey: secret,
        feedMode: "twelvedata",
        creditBudgetPerMin: 2,
        port: 0,
      },
      {
        clock: () => nowMs,
        wsUrl: `ws://127.0.0.1:${upstreamAddr.port}/v1/quotes/price`,
        restBaseUrl: "https://mock.twelvedata.local",
        heartbeatMs: 30,
        silenceTimeoutMs: 70,
        cacheTtlMs: 30_000,
        fetchImpl: mockFetch,
      },
    );
    cleanupServers.push(server);

    try {
      const info = await server.start();

      // 1. /healthz never leaks secret
      const healthRes = await fetch(`${info.url}/healthz`);
      const healthText = await healthRes.text();
      expect(healthRes.status).toBe(200);
      expect(healthText).not.toContain(secret);
      const health = JSON.parse(healthText) as Record<string, unknown>;
      expect(health.mode).toBe("twelvedata");
      expect(health.simulated).toBe(false);
      expect("apiKey" in health).toBe(false);

      // 2. /v1/history error scrubs secret from HTTP body AND logs
      const errRes = await fetch(`${info.url}/v1/history?sym=ETH%2FUSD&tf=1m&from=1797150600&to=1797150900`);
      const errText = await errRes.text();
      expect(errRes.status).toBe(502);
      expect(errText).not.toContain(secret);
      expect(errText).toContain("REDACTED");

      // 3. Single-flight + cache + credit budget guard (1 credit used for ETH error, 1 left)
      const [r1, r2] = await Promise.all([
        fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m&from=1797150600&to=1797150900&limit=500`),
        fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m&from=1797150600&to=1797150900&limit=500`),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(fetchCalls).toBe(2); // 1 for ETH error + 1 single-flight for BTC

      // Budget (2 credits/min) is now exhausted -> cached BTC range STILL works!
      const cachedRes = await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m&from=1797150600&to=1797150900&limit=500`);
      expect(cachedRes.status).toBe(200);
      expect(fetchCalls).toBe(2);

      // Uncached range -> 429 rate_limited
      const uncachedRes = await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m&from=1797150000&to=1797150500&limit=500`);
      expect(uncachedRes.status).toBe(429);
      const uncachedJson = (await uncachedRes.json()) as { error: string };
      expect(uncachedJson.error).toBe("rate_limited");

      // 4. WS subscribe receives tick from mock upstream & silence watchdog emits degraded -> upstream_down
      const client = new WsHarness(info.wsUrl);
      cleanupSockets.push(client);
      await client.waitFor((m) => m.type === "hello");
      client.sendJson({ type: "subscribe", syms: ["BTC/USD"] });
      const tick = await client.waitFor((m) => m.type === "tick");
      expect(tick.type === "tick" && tick.p).toBe(94333.5);

      // Advance clock past 70ms silence watchdog so heartbeat loop triggers degraded -> upstream_down -> reconnect -> live
      nowMs += 200;
      const degraded = await client.waitFor((m) => m.type === "status" && m.state === "degraded");
      expect(degraded.type === "status" && degraded.state).toBe("degraded");
      const down = await client.waitFor((m) => m.type === "status" && m.state === "upstream_down");
      expect(down.type === "status" && down.state).toBe("upstream_down");
      const recovered = await client.waitFor(
        (m, idx) => m.type === "status" && m.state === "live" && idx > client.messages.indexOf(down),
      );
      expect(recovered.type === "status" && recovered.state).toBe("live");

      // Assert zero parse failures and zero secret leaks across ALL frames and logs
      expect(client.parseFailures).toEqual([]);
      for (const frame of client.rawFrames) {
        expect(frame).not.toContain(secret);
      }
      for (const line of server.getLogs()) {
        expect(line).not.toContain(secret);
        expect(line).not.toContain(encodeURIComponent(secret));
      }
    } finally {
      for (const s of upstreamSockets) s.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    }
  });
});

describe("Security guards and static serving", () => {
  it("enforces allowlist, limit clamping, per-IP rate limits, origin check, sub cap, and path traversal defense", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-demo-dist-"));
    cleanupDirs.push(tmpDir);
    fs.writeFileSync(path.join(tmpDir, "index.html"), "<!doctype html><title>Tape B Bars</title>", "utf8");
    const outsideFile = path.resolve(tmpDir, "..", "secret-outside.txt");
    fs.writeFileSync(outsideFile, "do-not-leak", "utf8");

    const server = createRelayServer(
      {
        feedMode: "sim",
        port: 0,
        rateLimitPerIpPerMin: 3,
        allowedOrigins: ["https://tape-b-bars-production.up.railway.app"],
        demoDistDir: tmpDir,
        allowedSymbols: [
          "BTC/USD",
          "ETH/USD",
          "AAPL",
          "EUR/USD",
          "SOL/USD",
          "XAU/USD",
          "MSFT",
          "NVDA",
          "SPY",
          "TSLA",
          "QQQ",
        ],
      },
      { tickIntervalMs: 50 },
    );
    cleanupServers.push(server);
    const info = await server.start();

    try {
      // Static serving & path traversal defense
      const indexRes = await fetch(`${info.url}/`);
      expect(indexRes.status).toBe(200);
      expect(await indexRes.text()).toContain("Tape B Bars");

      // Raw HTTP request with un-normalized traversal path
      const traversalStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { hostname: "127.0.0.1", port: info.port, path: "/../secret-outside.txt", method: "GET" },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect([403, 404]).toContain(traversalStatus);

      const encodedTraversal = await fetch(`${info.url}/%2e%2e/secret-outside.txt`);
      expect([403, 404]).toContain(encodedTraversal.status);

      // Origin guard on HTTP
      const badOriginRes = await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m`, {
        headers: { Origin: "https://evil.example.com" },
      });
      expect(badOriginRes.status).toBe(403);

      // Origin guard on WS upgrade
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(info.wsUrl, { headers: { Origin: "https://evil.example.com" } });
          ws.on("open", () => {
            ws.close();
            resolve();
          });
          ws.on("error", reject);
        }),
      ).rejects.toThrow();

      // Disallowed symbol on /v1/history (consumes 1 of 3 rate limit slots)
      const badSymRes = await fetch(`${info.url}/v1/history?sym=DOGE%2FUSD&tf=1m`);
      expect(badSymRes.status).toBe(400);

      // Invalid limit <= 0 rejected (consumes 2 of 3)
      const badLimitRes = await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m&limit=0`);
      expect(badLimitRes.status).toBe(400);

      // Limit > 5000 clamped cleanly (consumes 3 of 3)
      const bigLimitRes = await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m&limit=99999`);
      expect(bigLimitRes.status).toBe(200);
      const bigLimitData = (await bigLimitRes.json()) as HistoryResponse;
      expect(bigLimitData.bars.length).toBeLessThanOrEqual(5000);

      // 4th request exceeds rateLimitPerIpPerMin=3 -> 429
      const limitedRes = await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m`);
      expect(limitedRes.status).toBe(429);

      // WS unknown symbol + subscription cap > 10
      const client = new WsHarness(info.wsUrl, {
        Origin: "https://tape-b-bars-production.up.railway.app",
      });
      cleanupSockets.push(client);
      await client.waitFor((m) => m.type === "hello");

      client.sendJson({ type: "subscribe", syms: ["NOT_ALLOWED"] });
      const unknownErr = await client.waitFor((m) => m.type === "error" && m.code === "unknown_symbol");
      expect(unknownErr.type === "error" && unknownErr.code).toBe("unknown_symbol");

      client.sendJson({
        type: "subscribe",
        syms: ["BTC/USD", "ETH/USD", "AAPL", "EUR/USD", "SOL/USD", "XAU/USD", "MSFT", "NVDA", "SPY", "TSLA", "QQQ"],
      });
      const capErr = await client.waitFor((m) => m.type === "error" && m.code === "rate_limited");
      expect(capErr.type === "error" && capErr.code).toBe("rate_limited");
      expect(client.parseFailures).toEqual([]);
    } finally {
      fs.rmSync(outsideFile, { force: true });
    }
  });
});

describe("FEED=sim end-to-end integration", () => {
  it("serves consistent 1m/5m/15m/1h history, digest, live stream, replay resume, resync, and restartEpoch", async () => {
    // Sunday Dec 13, 2026 15:02:10 UTC (AAPL closed, crypto + forex live)
    let simNowMs = Date.UTC(2026, 11, 13, 15, 2, 10);
    expect(isUsEquityOpen(simNowMs)).toBe(false);

    const server = createRelayServer(
      {
        feedMode: "sim",
        port: 0,
        replayRingSeconds: 2,
      },
      {
        clock: () => simNowMs,
        tickIntervalMs: 30,
        wsHeartbeatMs: 60,
      },
    );
    cleanupServers.push(server);
    const info = await server.start();

    // 1. /healthz
    const healthRes = await fetch(`${info.url}/healthz`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      mode: string;
      simulated: boolean;
      epoch: string;
      symbols: string[];
    };
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("sim");
    expect(health.simulated).toBe(true);
    expect(health.symbols).toEqual(["BTC/USD", "ETH/USD", "AAPL", "EUR/USD"]);

    // 2. /v1/history for 1m (720 bars), 5m, 15m, 1h and check aggregation consistency
    const cur1m = Math.floor(simNowMs / 60_000) * 60;
    const from720 = cur1m - 720 * 60;
    const h1m = (await (
      await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1m&from=${from720}&to=${cur1m - 60}&limit=1000`)
    ).json()) as HistoryResponse;
    const h5m = (await (
      await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=5m&from=${from720}&to=${cur1m - 60}&limit=1000`)
    ).json()) as HistoryResponse;
    const h15m = (await (
      await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=15m&from=${from720}&to=${cur1m - 60}&limit=1000`)
    ).json()) as HistoryResponse;
    const h1h = (await (
      await fetch(`${info.url}/v1/history?sym=BTC%2FUSD&tf=1h&from=${from720}&to=${cur1m - 60}&limit=1000`)
    ).json()) as HistoryResponse;

    expect(h1m.bars.length).toBe(720);
    expect(h1m.absentMeans).toBe("unknown");
    expect(h1m.bars.every((b) => b[5] === null)).toBe(true);
    expect(h5m.bars.length).toBeGreaterThanOrEqual(143);
    expect(h15m.bars.length).toBeGreaterThanOrEqual(47);
    expect(h1h.bars.length).toBeGreaterThanOrEqual(11);

    // Check first closed 1h bar matches constituent 1m bars
    const first1h = h1h.bars[0]!;
    const constituents = h1m.bars.filter((b) => b[0] >= first1h[0] && b[0] < first1h[0] + 3600);
    expect(constituents.length).toBe(60);
    expect(first1h[1]).toBe(constituents[0]![1]);
    expect(first1h[4]).toBe(constituents[59]![4]);
    expect(first1h[2]).toBe(Math.max(...constituents.map((b) => b[2])));
    expect(first1h[3]).toBe(Math.min(...constituents.map((b) => b[3])));

    // Verify EUR/USD has null volume and AAPL has numeric volume
    const eurRes = (await (
      await fetch(`${info.url}/v1/history?sym=EUR%2FUSD&tf=1m&from=${cur1m - 600}&to=${cur1m - 60}`)
    ).json()) as HistoryResponse;
    expect(eurRes.bars.length).toBe(10);
    expect(eurRes.bars.every((b) => b[5] === null)).toBe(true);

    const aaplFrom = cur1m - 7 * 86400;
    const aaplRes = (await (
      await fetch(`${info.url}/v1/history?sym=AAPL&tf=1m&from=${aaplFrom}&to=${cur1m}&limit=1000`)
    ).json()) as HistoryResponse;
    expect(aaplRes.bars.length).toBe(720);
    expect(aaplRes.bars.every((b) => typeof b[5] === "number" && b[5] >= 0)).toBe(true);

    // 3. /v1/digest matches an independent ReferenceSeriesStore loaded with the same closed bars
    const digestFrom = cur1m - 60 * 60;
    const digestTo = cur1m - 60;
    const digestJson = (await (
      await fetch(`${info.url}/v1/digest?sym=BTC%2FUSD&tf=1m&from=${digestFrom}&to=${digestTo}`)
    ).json()) as {
      from: number;
      to: number;
      expectedSlots: number;
      bars: number;
      missingSlots: number;
      revised: number;
      conflicts: number;
      hash: string;
      simulated: boolean;
    };

    const clientStore = new ReferenceSeriesStore({ timeframe: parseTimeframe("1m") });
    const closedSlice: Bar[] = h1m.bars
      .filter((b) => b[0] >= digestFrom && b[0] <= digestTo)
      .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v: v === null ? Number.NaN : v }));
    clientStore.setHistory(closedSlice);
    const clientDigest = clientStore.digest(digestFrom, digestTo);

    expect(digestJson.expectedSlots).toBe(60);
    expect(digestJson.bars).toBe(clientDigest.count);
    expect(digestJson.missingSlots).toBe(0);
    expect(digestJson.hash).toBe(clientDigest.hash);
    expect(digestJson.simulated).toBe(true);

    // 4. WebSocket live stream, market_closed for AAPL, heartbeat, bucket rollover BarMsg, resume & resync
    const c1 = new WsHarness(info.wsUrl);
    cleanupSockets.push(c1);
    const hello = await c1.waitFor((m) => m.type === "hello");
    expect(hello.type === "hello" && hello.simulated).toBe(true);
    const epoch1 = hello.type === "hello" ? hello.epoch : "";
    expect(epoch1).toBe(health.epoch);

    c1.sendJson({ type: "subscribe", syms: ["BTC/USD", "AAPL"] });

    // AAPL emits market_closed status
    const aaplClosed = await c1.waitFor((m) => m.type === "status" && m.sym === "AAPL");
    expect(aaplClosed.type === "status" && aaplClosed.state).toBe("market_closed");

    // Wait for >= 2 BTC/USD ticks + heartbeat
    await c1.waitFor((m) => m.type === "hb");
    const firstTick = await c1.waitFor((m) => m.type === "tick" && m.sym === "BTC/USD");
    const secondTick = await c1.waitFor(
      (m) => m.type === "tick" && m.sym === "BTC/USD" && m.seq > (firstTick.type === "tick" ? firstTick.seq : 0),
    );
    expect(firstTick.type === "tick" && firstTick.seq).toBeGreaterThanOrEqual(1);
    expect(secondTick.type === "tick" && secondTick.seq).toBe(
      (firstTick.type === "tick" ? firstTick.seq : 0) + 1,
    );

    // Advance clock across 15:03 and 15:05 bucket boundary -> authoritative 1m & 5m final BarMsgs!
    simNowMs = Date.UTC(2026, 11, 13, 15, 5, 5);
    server.stepSimulator(simNowMs);

    const bar1m = await c1.waitFor((m) => m.type === "bar" && m.sym === "BTC/USD" && m.tf === "1m");
    const bar5m = await c1.waitFor((m) => m.type === "bar" && m.sym === "BTC/USD" && m.tf === "5m");
    expect(bar1m.type === "bar" && bar1m.authority).toBe("final");
    expect(bar1m.type === "bar" && Number.isNaN(bar1m.v)).toBe(true);
    expect(bar5m.type === "bar" && bar5m.authority).toBe("final");
    expect(bar5m.type === "bar" && bar5m.t).toBe(alignTime(Date.UTC(2026, 11, 13, 15, 0, 0) / 1000, parseTimeframe("5m")));

    // Record last seq seen on c1 before disconnecting
    const lastSeqSeen = c1.messages
      .filter((m): m is Extract<ServerMsg, { type: "tick" }> => m.type === "tick" && m.sym === "BTC/USD")
      .reduce((max, m) => Math.max(max, m.seq), 0);
    c1.close();
    await c1.waitForClose();

    // Emit 2 more ticks while disconnected (within 2s replayRingSeconds)
    simNowMs += 200;
    server.stepSimulator(simNowMs);
    simNowMs += 200;
    server.stepSimulator(simNowMs);

    // Reconnect and resume from lastSeqSeen -> should receive exact missed ticks!
    const c2 = new WsHarness(info.wsUrl);
    cleanupSockets.push(c2);
    await c2.waitFor((m) => m.type === "hello");
    c2.sendJson({
      type: "subscribe",
      syms: ["BTC/USD"],
      resume: { epoch: epoch1, lastSeq: { "BTC/USD": lastSeqSeen } },
    });

    const replayedNext = await c2.waitFor(
      (m) => m.type === "tick" && m.sym === "BTC/USD" && m.seq === lastSeqSeen + 1,
    );
    const replayedSecond = await c2.waitFor(
      (m) => m.type === "tick" && m.sym === "BTC/USD" && m.seq === lastSeqSeen + 2,
    );
    expect(replayedNext.type === "tick" && replayedNext.seq).toBe(lastSeqSeen + 1);
    expect(replayedSecond.type === "tick" && replayedSecond.seq).toBe(lastSeqSeen + 2);
    c2.close();
    await c2.waitForClose();

    // Advance beyond replayRingSeconds (2s) so old seq is evicted -> reconnect triggers ResyncMsg
    simNowMs += 5000;
    server.stepSimulator(simNowMs);

    const c3 = new WsHarness(info.wsUrl);
    cleanupSockets.push(c3);
    await c3.waitFor((m) => m.type === "hello");
    c3.sendJson({
      type: "subscribe",
      syms: ["BTC/USD"],
      resume: { epoch: epoch1, lastSeq: { "BTC/USD": 1 } },
    });
    const resync = await c3.waitFor((m) => m.type === "resync" && m.sym === "BTC/USD");
    expect(resync.type === "resync" && Number.isInteger(resync.fromTime)).toBe(true);

    // 5. restartEpoch() changes epoch, closes existing sockets, and new hello carries new epoch
    const epoch2 = server.restartEpoch();
    expect(epoch2).not.toBe(epoch1);
    await c3.waitForClose();

    const c4 = new WsHarness(info.wsUrl);
    cleanupSockets.push(c4);
    const hello2 = await c4.waitFor((m) => m.type === "hello");
    expect(hello2.type === "hello" && hello2.epoch).toBe(epoch2);

    // Validate EVERY WS frame across ALL connections parsed cleanly with parseServerMessage
    expect(c1.parseFailures).toEqual([]);
    expect(c2.parseFailures).toEqual([]);
    expect(c3.parseFailures).toEqual([]);
    expect(c4.parseFailures).toEqual([]);
  });

  it("emits AAPL ticks with numeric size during US equity open hours and handles missing demoDistDir gracefully", async () => {
    // Friday Dec 11, 2026 15:59:10 UTC = 10:59:10 ET (open market)
    let simNowMs = Date.UTC(2026, 11, 11, 15, 59, 10);
    expect(isUsEquityOpen(simNowMs)).toBe(true);

    const server = createRelayServer(
      {
        feedMode: "sim",
        port: 0,
        demoDistDir: path.join(os.tmpdir(), `nonexistent-demo-dist-${Date.now()}`),
      },
      {
        clock: () => simNowMs,
        tickIntervalMs: 30,
      },
    );
    cleanupServers.push(server);
    const info = await server.start();

    // Missing demoDistDir returns 404 JSON gracefully
    const staticRes = await fetch(`${info.url}/`);
    expect(staticRes.status).toBe(404);
    const staticJson = (await staticRes.json()) as { error: string };
    expect(staticJson.error).toBe("not_found");

    const client = new WsHarness(info.wsUrl);
    cleanupSockets.push(client);
    await client.waitFor((m) => m.type === "hello");
    client.sendJson({ type: "subscribe", syms: ["AAPL"] });

    const aaplTick = await client.waitFor((m) => m.type === "tick" && m.sym === "AAPL");
    expect(aaplTick.type === "tick" && typeof aaplTick.size === "number" && aaplTick.size > 0).toBe(true);

    // Advance past 16:00 ET (21:00:00 UTC) -> emits final bar and market_closed status
    simNowMs = Date.UTC(2026, 11, 11, 21, 0, 5);
    server.stepSimulator(simNowMs);
    const aaplClosed = await client.waitFor(
      (m) => m.type === "status" && m.sym === "AAPL" && m.state === "market_closed",
    );
    expect(aaplClosed.type === "status" && aaplClosed.state).toBe("market_closed");
    expect(client.parseFailures).toEqual([]);
  });
});
