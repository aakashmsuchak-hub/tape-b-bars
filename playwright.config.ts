import fs from "node:fs";
import { defineConfig } from "@playwright/test";

function findChromiumExecutable(): string {
  const candidates = [
    "/opt/ms-playwright/chromium-1255/chrome-linux64/chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0]!;
}

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  retries: 0,
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:18080",
    trace: "off",
    screenshot: "off",
    video: "off",
    launchOptions: {
      executablePath: findChromiumExecutable(),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    },
  },
  webServer: {
    command: "FEED=sim PORT=18080 node apps/relay/dist/index.mjs",
    url: "http://127.0.0.1:18080/healthz",
    reuseExistingServer: !process.env.CI,
    timeout: 20_000,
  },
});
