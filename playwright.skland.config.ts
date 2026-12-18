import { defineConfig } from "@playwright/test";

// Use the standalone builds with their real same-origin proxies, isolated from live accounts.
const env = { PLATFORM_API_ORIGIN: "http://127.0.0.1:16343", NITRO_HOST: "127.0.0.1", DATABASE_URL: "" };

export default defineConfig({
  testDir: "./e2e",
  testMatch: "skland-rebind.spec.ts",
  timeout: 45_000,
  workers: 1,
  use: { locale: "zh-CN" },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: [
    { command: "node scripts/start-standalone.mjs -H 127.0.0.1 -p 16341", port: 16341, env },
    { command: "node apps/endfield/.output/server/index.mjs", port: 16342, env: { ...env, NITRO_PORT: "16342" } },
  ],
});
