import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { hashPassword } from "better-auth/crypto";
import type { Pool } from "pg";

/** Optional standalone verification for the disposable database and loopback gateway in agent-runtime-integration. */
export async function exerciseBrowser(pool: Pool) {
  const { rows: [identity] } = await pool.query("SELECT current_setting('riic.agent_test_marker', true) AS marker");
  assert(identity.marker && identity.marker === process.env.AGENT_RUNTIME_TEST_MARKER);
  const user = randomUUID();
  const email = user + "@example.invalid";
  const password = randomUUID() + "B7!";
  await pool.query('INSERT INTO public."user" (id,name,email,email_verified) VALUES ($1,$1,$2,true)', [user, email]);
  await pool.query(`INSERT INTO public.account (id,user_id,account_id,provider_id,password,created_at,updated_at)
    VALUES ($1,$2,$2,'credential',$3,now(),now())`, [randomUUID(), user, await hashPassword(password)]);
  await pool.query("INSERT INTO app.billing_wallet (user_id,paid_points) VALUES ($1,5000)", [user]);
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  assert(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  socket.close();
  await once(socket, "close");
  const browser = await chromium.launch();
  const context = await browser.newContext({ baseURL: origin, locale: "zh-CN", viewport: { width: 1440, height: 950 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const server = spawn(process.execPath, ["scripts/start-standalone.mjs"], {
    windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, NODE_ENV: "production", APP_DEPLOYMENT_ENV: "local", AGENT_ACCESS_MODE: "public", SKLAND_FEATURE_ENABLED: "1",
      BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: randomUUID() + randomUUID(),
      ARKNIGHTS_INFRA_HOSTNAME: "127.0.0.1", PORT: String(address.port) },
  });
  let errors = "";
  server.stderr.on("data", chunk => { errors = (errors + chunk).slice(-2000); });
  try {
    await once(server, "spawn");
    for (let i = 0; i < 100 && server.exitCode === null; i++) {
      if (await fetch(origin + "/api/auth/get-session").then(r => r.ok, () => false)) break;
      await delay(150);
    }
    assert.equal(server.exitCode, null);
    const signIn = await context.request.post("/api/auth/sign-in/email", { data: { email, password }, headers: { origin } });
    assert.equal(signIn.status(), 200);
    await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    page.on("pageerror", error => console.warn("Page error", error.message.slice(0, 200)));
    page.on("response", response => {
      if (response.url().startsWith(origin + "/api/agent/")) console.log(response.request().method(), new URL(response.url()).pathname, response.status());
    });
    // Drop the first confirmation frame after the host has committed the interrupt.
    let starts = 0;
    let lookups = 0;
    page.on("request", request => {
      if (request.method() === "GET" && request.url().startsWith(origin + "/api/agent/runs/")) lookups++;
    });
    await page.route("**/api/agent/chat", async route => {
      if (route.request().method() !== "POST") return route.continue();
      starts++;
      const response = await route.fetch();
      const stream = await response.text();
      const offset = stream.indexOf('data: {"type":"data-task-suspended"');
      assert(offset > 0 && stream.slice(0, offset).includes("taskRunId"));
      await route.fulfill({ response, body: stream.slice(0, offset) });
    });
    await page.goto("/agent");
    const composer = page.locator("[data-agent-chat] textarea:visible").first();
    await composer.fill("帮我排班");
    await composer.press("Enter");
    const card = page.locator("[data-agent-confirm-card]").last();
    await card.locator('[data-confirm-action="confirm"]').waitFor();
    assert.equal(starts, 1);
    assert(lookups > 0, "missing confirmation was restored using the read-only status endpoint");
    const id = await card.getAttribute("data-task-run-id");
    assert(id && await composer.isDisabled());
    await card.locator('[data-confirm-layout="243"]').waitFor();
    await page.reload();
    await page.getByText("帮我排班", { exact: true }).first().click();
    await card.locator('[data-confirm-action="confirm"]:enabled').waitFor();
    assert.equal(await card.getAttribute("data-task-run-id"), id);
    await card.locator('[data-confirm-field="layout"]').selectOption("153");
    const preview = await card.locator('[data-confirm-layout="153"]').innerText();
    assert.match(preview, /制造站 Lv\.\d+ /);
    assert.match(preview, /贸易站 Lv\.\d+ /);
    await page.setViewportSize({ width: 390, height: 844 });
    await card.locator('[data-confirm-field="layout"]').waitFor();
    assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    if (process.env.AGENT_RUNTIME_SCREENSHOT_DIR) await card.screenshot({ path: process.env.AGENT_RUNTIME_SCREENSHOT_DIR + "/card.png" });
    await page.setViewportSize({ width: 1440, height: 950 });
    await card.locator('[data-confirm-action="modify"]').click();
    await card.locator('[data-confirm-resolved="modify"]').waitFor();
    await page.getByText("排班已完成", { exact: true }).last().waitFor();
    const status = await context.request.get("/api/agent/runs/" + id);
    assert.equal(status.status(), 200);
    const saved = await status.json();
    assert.equal(saved.status, "completed");
    assert.equal(saved.outputs.length, 1);
    assert.equal(saved.outputs[0].output.workbenchSession.presetLabel, "153");
    const charge = await pool.query("SELECT tool_points,settlement FROM app.agent_run WHERE id=$1 AND user_id=$2", [id, user]);
    assert.deepEqual(charge.rows, [{ tool_points: 1, settlement: "settled" }]);
    await page.reload();
    await page.getByText("帮我排班", { exact: true }).first().click();
    await card.locator('[data-confirm-resolved="modify"]').waitFor();
    assert.equal(await card.locator("[data-confirm-action]").count(), 0);
    assert(await composer.isEnabled());
    const open = page.getByRole("button", { name: "在基建计算器打开" }).last();
    await open.click();
    await page.waitForURL(origin + "/");
    await page.getByText("153", { exact: true }).first().waitFor();
    assert.equal(await page.evaluate(() => window.sessionStorage.getItem("riic-agent-artifact-handoff")), null);
    console.log("PASS Chromium sign-in, mobile preview, refresh, 153, settlement, restored decision and calculator handoff");
  } catch (error) {
    console.error("Browser state", (await page.locator("body").innerText().catch(() => "")).slice(-950), errors.replaceAll(password, "[hidden]").replaceAll(process.env.DATABASE_URL!, "[test-db]"));
    throw error;
  } finally {
    if (server.pid && server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    await browser.close();
  }
}
