import path from "node:path";
import { fileURLToPath } from "node:url";

export type FeedModeInput = "auto" | "twelvedata" | "sim";
export type FeedMode = "twelvedata" | "sim";

export const DEFAULT_ALLOWED_SYMBOLS: readonly string[] = ["BTC/USD", "ETH/USD", "AAPL", "EUR/USD"];
export const DEFAULT_CREDIT_BUDGET_PER_MIN = 55;
export const DEFAULT_REPLAY_RING_SECONDS = 180;
export const DEFAULT_PORT = 8080;
export const DEFAULT_RATE_LIMIT_PER_IP_PER_MIN = 240;

export interface RelayConfig {
  readonly apiKey?: string;
  readonly feedMode: FeedMode;
  readonly allowedSymbols: readonly string[];
  readonly creditBudgetPerMin: number;
  readonly replayRingSeconds: number;
  readonly port: number;
  readonly allowedOrigins?: readonly string[];
  readonly demoDistDir: string;
  readonly rateLimitPerIpPerMin: number;
}

export interface RelayConfigInput {
  readonly apiKey?: string;
  readonly feedMode?: FeedModeInput;
  readonly allowedSymbols?: readonly string[];
  readonly creditBudgetPerMin?: number;
  readonly replayRingSeconds?: number;
  readonly port?: number;
  readonly allowedOrigins?: readonly string[];
  readonly demoDistDir?: string;
  readonly rateLimitPerIpPerMin?: number;
}

const DEFAULT_DEMO_DIST_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../demo/dist",
);

function parsePositiveInt(raw: string | undefined, fallback: number, name: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RangeError(`Invalid ${name}: "${raw}"`);
  }
  return n;
}

function parseList(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return items.length > 0 ? items : undefined;
}

export function resolveFeedMode(mode: FeedModeInput, apiKey: string | undefined): FeedMode {
  if (mode === "auto") {
    return apiKey ? "twelvedata" : "sim";
  }
  return mode;
}

export function parseConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: RelayConfigInput = {},
): RelayConfig {
  const rawKey = overrides.apiKey !== undefined ? overrides.apiKey : env.TWELVE_DATA_API_KEY;
  const trimmedKey = rawKey !== undefined ? rawKey.trim() : "";
  const apiKey = trimmedKey.length > 0 ? trimmedKey : undefined;

  const rawFeed = overrides.feedMode ?? (env.FEED?.trim().toLowerCase() || "auto");
  if (rawFeed !== "auto" && rawFeed !== "twelvedata" && rawFeed !== "sim") {
    throw new RangeError(`Invalid FEED mode: "${rawFeed}". Expected "auto", "twelvedata", or "sim".`);
  }
  const feedMode = resolveFeedMode(rawFeed, apiKey);

  const envSymbols = parseList(env.ALLOWED_SYMBOLS);
  const allowedSymbols =
    overrides.allowedSymbols !== undefined
      ? [...overrides.allowedSymbols]
      : (envSymbols ?? [...DEFAULT_ALLOWED_SYMBOLS]);
  if (allowedSymbols.length === 0) {
    throw new RangeError("allowedSymbols must contain at least one symbol");
  }

  const creditBudgetPerMin =
    overrides.creditBudgetPerMin ??
    parsePositiveInt(env.CREDIT_BUDGET_PER_MIN, DEFAULT_CREDIT_BUDGET_PER_MIN, "CREDIT_BUDGET_PER_MIN", 1);

  const replayRingSeconds =
    overrides.replayRingSeconds ??
    parsePositiveInt(env.REPLAY_RING_SECONDS, DEFAULT_REPLAY_RING_SECONDS, "REPLAY_RING_SECONDS", 0);

  const port = overrides.port ?? parsePositiveInt(env.PORT, DEFAULT_PORT, "PORT", 0, 65535);

  const envOrigins = parseList(env.ALLOWED_ORIGINS);
  const allowedOrigins =
    overrides.allowedOrigins !== undefined
      ? (overrides.allowedOrigins.length > 0 ? [...overrides.allowedOrigins] : undefined)
      : envOrigins;

  const demoDistDir = path.resolve(
    overrides.demoDistDir ?? (env.DEMO_DIST_DIR?.trim() || DEFAULT_DEMO_DIST_DIR),
  );

  const rateLimitPerIpPerMin =
    overrides.rateLimitPerIpPerMin ??
    parsePositiveInt(
      env.RATE_LIMIT_PER_IP_PER_MIN,
      DEFAULT_RATE_LIMIT_PER_IP_PER_MIN,
      "RATE_LIMIT_PER_IP_PER_MIN",
      1,
    );

  return {
    ...(apiKey !== undefined ? { apiKey } : {}),
    feedMode,
    allowedSymbols,
    creditBudgetPerMin,
    replayRingSeconds,
    port,
    ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
    demoDistDir,
    rateLimitPerIpPerMin,
  };
}

export function resolveConfig(input?: RelayConfig | RelayConfigInput): RelayConfig {
  if (!input) return parseConfig({});
  return parseConfig({}, input);
}

/**
 * Redacts `secret`, `encodeURIComponent(secret)`, and any `apikey=[^&\s"']+` query
 * substring (plus `Authorization: apikey <token>`) with `REDACTED`.
 */
export function scrubSecrets(text: string, secret?: string): string {
  let out = text;
  if (secret && secret.length > 0) {
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded !== "REDACTED") {
      out = out.replaceAll(encoded, "REDACTED");
    }
    if (secret !== "REDACTED") {
      out = out.replaceAll(secret, "REDACTED");
    }
  }
  out = out.replace(/apikey=[^&\s"']+/gi, "apikey=REDACTED");
  out = out.replace(/(Authorization:\s*apikey\s+)[^\s"']+/gi, "$1REDACTED");
  return out;
}
