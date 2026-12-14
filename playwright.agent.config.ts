import { defineConfig } from "@playwright/test";

const releaseURL = process.env.PLAYWRIGHT_AGENT_RELEASE_URL;
if (releaseURL && !/^http:\/\/127\.0\.0\.1:\d+$/.test(releaseURL)) throw Error("Expected a local standalone release");
const baseURL = releaseURL ?? "http://127.0.0.1:5190";
export default defineConfig({
  testDir: "./e2e",
  testMatch: "agent-*.spec.ts",
  outputDir: "test-results/agent",
  workers: 1,
  timeout: 60_000,
  use: { baseURL, locale: "zh-CN" },
  webServer: releaseURL ? undefined : {
    command: "node scripts/run-vite.mjs arknights dev --host 127.0.0.1 --port 5190 --strictPort",
    url: baseURL,
    env: {
      APP_DEPLOYMENT_ENV: "development", BETTER_AUTH_URL: baseURL,
      AGENT_ACCESS_MODE: "public", BILLING_ACCESS_MODE: "public",
    },
  },
});
