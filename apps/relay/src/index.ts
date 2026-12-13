import { pathToFileURL } from "node:url";
import { parseConfig, scrubSecrets } from "./config.js";
import { createRelayServer } from "./server.js";

export { parseConfig, resolveConfig, scrubSecrets } from "./config.js";
export type { FeedMode, FeedModeInput, RelayConfig, RelayConfigInput } from "./config.js";
export { ReplayRing } from "./replayRing.js";
export type { ResumeResult, RingEntry } from "./replayRing.js";
export { isUsEquityOpen, MarketSimulator } from "./simulator.js";
export type { DigestResult, SimTickEvent, SimulatorCallbacks, SimulatorOptions } from "./simulator.js";
export {
  createTwelveDataFeed,
  mapInterval,
  parseTwelveDataRest,
  parseTwelveDataWsEvent,
  parseUtcDatetimeSec,
  TwelveDataError,
} from "./twelveData.js";
export type {
  ParsedWsTick,
  TwelveDataCallbacks,
  TwelveDataFeed,
  TwelveDataFeedConfig,
} from "./twelveData.js";
export { createRelayServer } from "./server.js";
export type { RelayServer, RelayServerInfo, RelayServerOptions } from "./server.js";

async function main(): Promise<void> {
  const config = parseConfig(process.env);
  const server = createRelayServer(config);
  const info = await server.start();

  console.log(
    `Tape B Bars relay listening on ${info.url} (mode=${config.feedMode}, symbols=${config.allowedSymbols.join(",")}, epoch=${server.getEpoch()})`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down relay...`);
    void server
      .stop()
      .then(() => {
        process.exit(0);
      })
      .catch((err) => {
        console.error(scrubSecrets(err instanceof Error ? err.message : String(err), config.apiKey));
        process.exit(1);
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

const isMain =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  void main().catch((err) => {
    console.error(scrubSecrets(err instanceof Error ? err.message : String(err), process.env.TWELVE_DATA_API_KEY));
    process.exit(1);
  });
}
