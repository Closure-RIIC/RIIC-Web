// Starts the built Nitro server and worker against an isolated PostgreSQL database.
// All payment keys and upstream responses are temporary fixtures. No external payments.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TextEncoder } from "node:util";
import { URL, URLSearchParams } from "node:url";
import { chromium } from "@playwright/test";
import { hashPassword } from "better-auth/crypto";
import { Pool } from "pg";

const { fetch } = globalThis;
const url = new URL(process.env.AUTH_INTEGRATION_DATABASE_URL ?? "");
assert.ok(["postgres:", "postgresql:"].includes(url.protocol) && /^\/[\w-]+_test$/.test(url.pathname) && !url.hash && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && !url.search,
  "A loopback-only *_test database is required");
const pool = new Pool({ connectionString: url.href });
const directory = await mkdtemp(join(tmpdir(), "riic-billing-http-"));
const app = generateKeyPairSync("rsa", { modulusLength: 2048 });
const platform = generateKeyPairSync("rsa", { modulusLength: 2048 });
const appFile = join(directory, "app.pem");
const keyFile = join(directory, "platform.pem");
const children = [];
const creatorToken = randomUUID();
const payments = new Map();
const upstream = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const request = JSON.parse(raw);
  const digest = createHash("md5").update(`${creatorToken}params${request.params}ts${request.ts}user_idcreator`).digest("hex");
  res.setHeader("content-type", "application/json");
  if (request.sign !== digest) return res.end(JSON.stringify({ ec: 400005, em: "invalid signature" }));
  const { out_trade_no } = JSON.parse(request.params);
  const list = out_trade_no ? [payments.get(out_trade_no)].filter(Boolean) : [...payments.values()];
  res.end(JSON.stringify({ ec: 200, em: "ok", data: { list, total_page: 1, total_count: list.length } }));
});
const listen = async server => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
};
const origin = "https://billing.example.test";
let base;
let env;
let admin;
let regular;
const one = async (query, ...params) => (await pool.query(query, params)).rows[0];

function launch(args, config) {
  const child = spawn(process.execPath, args, { env: config, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  child.stdout.resume();
  child.stderr.resume();
  return child;
}
async function eventually(fn, child) {
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null, "Candidate exited early");
    if (await fn()) return;
    await delay(150);
  }
  assert.fail("Timed out waiting for candidate");
}

async function account(role) {
  const id = randomUUID();
  const email = id + "@example.test";
  const password = "Billing!" + randomUUID();
  await pool.query('INSERT INTO public."user" (id,name,email,email_verified,role) VALUES ($1,$2,$3,true,$4)', [id, "Tester", email, role]);
  await pool.query('INSERT INTO public.account (id,account_id,provider_id,user_id,password) VALUES ($1,$2,\'credential\',$2,$3)', [randomUUID(), id, await hashPassword(password)]);
  const login = () => fetch(base + "/api/auth/sign-in/email", {
    method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ email, password }),
  });
  let response = await login();
  if (response.status === 429) {
    const seconds = Number(response.headers.get("retry-after") ?? 60);
    assert.ok(Number.isFinite(seconds) && seconds >= 0 && seconds <= 120);
    await delay((seconds + 1) * 1000);
    response = await login();
  }
  assert.equal(response.status, 200, "Better Auth sign-in");
  const cookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  assert.ok(cookie);
  return { cookie, id };
}

async function api(path, actor, body, expected = body ? 201 : 200, source = origin) {
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET", headers: { origin: source, cookie: actor?.cookie ?? "", "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(response.status, expected, path);
  const payload = await response.json();
  assert.equal(payload.success, expected < 400);
  const requestId = payload.success ? payload.requestId : payload.error.requestId;
  assert.ok(requestId);
  assert.equal(requestId, response.headers.get("x-request-id"));
  if (!payload.success) assert.ok(payload.error.code && typeof payload.error.retryable === "boolean");
  return payload.data;
}

test.before(async () => {
  const buildId = (await readFile("apps/arknights/.output/BUILD_ID", "utf8")).trim();
  if (process.env.APP_BUILD_ID) assert.equal(buildId, process.env.APP_BUILD_ID);
  const placeholder = createServer();
  const port = await listen(placeholder);
  await new Promise(resolve => placeholder.close(resolve));
  base = "http://127.0.0.1:" + port;
  await writeFile(appFile, app.privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  await writeFile(keyFile, platform.publicKey.export({ format: "pem", type: "spki" }));
  env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: directory, TMP: directory,
    DATABASE_URL: url.href, NODE_ENV: "production", APP_DEPLOYMENT_ENV: "development", BETA_RATE_LIMIT_ENABLED: "1",
    BETTER_AUTH_URL: base, BETA_PUBLIC_ORIGIN: origin, BETTER_AUTH_SECRET: randomUUID() + randomUUID(),
    BILLING_ACCESS_MODE: "public", BILLING_PROTOTYPE_MODE: "0",
    ALIPAY_MODE: "live", ALIPAY_AUDIENCE: "admin", ALIPAY_APP_ID: "2026000000000001", ALIPAY_SELLER_ID: "2088000000000001",
    ALIPAY_PRIVATE_KEY_PATH: appFile, ALIPAY_PUBLIC_KEY_PATH: keyFile,
    AFDIAN_API_TOKEN: creatorToken, AFDIAN_USER_ID: "creator", AFDIAN_API_BASE_URL: "http://127.0.0.1:" + await listen(upstream) + "/query-order",
    AFDIAN_PAYMENT_URL_POINTS_5: "https://afdian.com/item/pack5", AFDIAN_PAYMENT_URL_MONTHLY_19_9: "https://afdian.com/item/monthly",
    AFDIAN_RECONCILE_FULFILL_AFTER: "2020-01-01T00:00:00Z",
  };
  const server = launch(["scripts/start-standalone.mjs", "-H", "127.0.0.1", "-p", String(port)], env);
  await eventually(() => fetch(base + "/api/billing/webhooks/afdian").then(r => r.ok).catch(() => false), server);
  admin = await account("admin");
  regular = await account("user");
});
test.after(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill();
      await exited;
    }
  }
  upstream.close();
  await pool.end();
  await rm(directory, { recursive: true, force: true });
});

test("HTTP permissions, invalid quantity and origin rejection leave orders empty", async () => {
  const order = { productId: "points_5", provider: "afdian" };
  await api("/api/billing", null, order, 401);
  await api("/api/billing", regular, order, 403, "https://other.example.test");
  await api("/api/billing", regular, { ...order, quantity: 0 }, 400);
  await api("/api/billing", regular, { ...order, provider: "alipay" }, 503);
  await api("/api/admin/billing?section=register-refund", regular, { orderId: "unknown" }, 403);
  const data = await api("/api/billing", regular);
  assert.ok(!data.products.some(p => p.channels.includes("alipay") || p.id === "points_1_test"));
  assert.deepEqual(data.orders, []);
  const invalid = { ...order, quantity: 25 };
  for (let index = 0; index < 10; index++) await api("/api/billing", regular, invalid, 400);
  await api("/api/billing", regular, order, 429);
  assert.equal((await one("SELECT count(*)::int AS n FROM app.billing_order WHERE user_id=$1", regular.id)).n, 0);
  regular = await account("user");
  assert.equal(data.wallet.totalPoints, 0);
});

test("HTTP signed Alipay callback, owner isolation and registration-only refund", async () => {
  const order = await api("/api/billing", admin, { productId: "points_5", provider: "alipay", quantity: 2 });
  assert.equal(new URL(order.paymentUrl).searchParams.get("method"), "alipay.trade.page.pay");
  await api("/api/billing/orders/" + order.orderId, regular, null, 404);
  await api("/api/billing/orders/" + order.orderId + "/simulate-paid", admin, {}, 404);
  const resume = await fetch(base + "/api/billing/orders/" + order.orderId + "?checkout=1", { headers: { cookie: admin.cookie }, redirect: "manual" });
  assert.equal(resume.status, 303);
  assert.equal(new URL(resume.headers.get("location")).hostname, "openapi.alipay.com");
  const fields = { app_id: env.ALIPAY_APP_ID, seller_id: env.ALIPAY_SELLER_ID,
    out_trade_no: order.customOrderId, trade_no: String(Date.now()), total_amount: "10.00", trade_status: "TRADE_SUCCESS" };
  const raw = Object.keys(fields).sort().map(key => key + "=" + fields[key]).join("&");
  const form = new URLSearchParams({ ...fields, sign_type: "RSA2", sign: sign("RSA-SHA256", new TextEncoder().encode(raw), platform.privateKey).toString("base64") });
  const notify = body => fetch(base + "/api/billing/webhooks/alipay", { method: "POST", body });
  const invalid = new URLSearchParams(form);
  invalid.set("total_amount", "50.00");
  assert.equal((await notify(invalid)).status, 401);
  assert.equal((await api("/api/billing", admin)).wallet.totalPoints, 0);
  const results = await Promise.all([notify(form), notify(form)]);
  for (const response of results) {
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "success");
  }
  const record = { orderId: order.orderId, reason: "Check receipt only" };
  await api("/api/admin/billing?section=register-refund", admin, record, 200);
  const data = await api("/api/billing", admin);
  assert.equal(data.orders[0].status, "paid");
  assert.equal(data.wallet.paidPoints, 100);
  assert.equal(data.ledger.length, 1);
  assert.equal((await one("SELECT amount_fen FROM app.billing_refund_registration WHERE order_id=$1", order.orderId)).amount_fen, 1000);
});

test("HTTP missing reference review recovers two passes through the admin route", async () => {
  const order = await api("/api/billing", regular, { productId: "monthly_19_9", provider: "afdian" });
  const trade = String(Date.now()) + String(Math.floor(Math.random() * 1e14)).padStart(14, "0");
  payments.set(trade, { out_trade_no: trade, plan_id: "monthly", total_amount: "39.80", product_type: 1, status: 2,
    sku_detail: [{ sku_id: "card", count: 2 }] });
  const callback = await fetch(base + "/api/billing/webhooks/afdian", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ec: 200, data: { type: "order", order: { out_trade_no: trade, custom_order_id: order.customOrderId } } }),
  });
  assert.equal((await callback.json()).ec, 200);
  const { rows } = await api("/api/admin/billing?section=payments&q=" + trade, admin);
  assert.equal(rows[0].reason, "missing_reference");
  const body = { paymentId: rows[0].payment_id, targetUserId: regular.id, reason: "Receipt checked", reference: order.customOrderId };
  await api("/api/admin/billing?section=recover", admin, { ...body, targetUserId: admin.id }, 400);
  assert.equal((await api("/api/billing", regular)).wallet.totalPoints, 0);
  await api("/api/admin/billing?section=recover", admin, body, 200);
  const data = await api("/api/billing", regular);
  assert.equal(data.orders[0].status, "paid");
  assert.equal(data.wallet.monthlyPoints, 300);
  assert.equal(data.passes.count, 1);
});

test("Bundled worker recovers missing webhook even when AI gateway is unavailable", async () => {
  const order = await api("/api/billing", regular, { productId: "points_5", provider: "afdian" });
  const trade = String(Date.now()) + String(Math.floor(Math.random() * 1e14)).padStart(14, "0");
  payments.set(trade, { out_trade_no: trade, custom_order_id: order.customOrderId, total_amount: "10.00",
    plan_id: "pack5", product_type: 1, status: 2, sku_detail: [{ sku_id: "small", count: 2 }] });
  await pool.query("UPDATE app.billing_reconciliation SET next_run_at=now() WHERE provider='afdian:recent'");
  const worker = launch(["dist/agent-worker.cjs"], { ...env, ALIPAY_MODE: "off" });
  await eventually(async () => (await one("SELECT status FROM app.billing_order WHERE id=$1", order.orderId)).status === "paid", worker);
  assert.equal((await api("/api/billing", regular)).wallet.paidPoints, 100);
  assert.equal((await one("SELECT first_source FROM app.billing_payment WHERE provider_order_id=$1", trade)).first_source, "reconciliation");
});

test("Chromium mobile checkout and admin refund registration preserve scheduled grants", async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true,
      userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36",
      serviceWorkers: "block",
    });
    await context.addCookies(admin.cookie.split("; ").map(pair => {
      const split = pair.indexOf("=");
      return { url: base, name: pair.slice(0, split), value: pair.slice(split + 1) };
    }));
    // The local listener represents the trusted HTTPS origin. Keep all real
    // requests on loopback and stop redirects before contacting any provider.
    await context.route("**/*", async route => {
      const request = route.request();
      if (request.isNavigationRequest() && new URL(request.url()).origin === "https://openapi.alipay.com") {
        return route.fulfill({ status: 204 });
      }
      if (new URL(request.url()).origin !== base) return route.abort();
      if (request.method() !== "POST") return route.continue();
      const headers = await request.allHeaders();
      if (headers.origin !== base) return route.abort();
      const response = await route.fetch({ headers: { ...headers, origin }, maxRedirects: 0 });
      return route.fulfill({ response });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", error => errors.push(error.name));
    await page.goto(base + "/billing", { waitUntil: "domcontentloaded" });
    const pass = page.locator("[data-billing-card]").filter({ has: page.getByRole("heading", { name: "月度赞助" }) });
    await pass.getByRole("button", { name: "选择支付方式" }).click();
    const modal = page.getByRole("dialog");
    await modal.getByLabel("购买份数").selectOption("12");
    assert.match(await modal.innerText(), /238\.80/);
    assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
    const [result, redirect] = await Promise.all([
      page.waitForResponse(r => r.url() === base + "/api/billing" && r.request().method() === "POST")
        .then(r => { assert.equal(r.status(), 201, "Checkout POST"); return r; }),
      page.waitForRequest(r => r.isNavigationRequest() && new URL(r.url()).hostname === "openapi.alipay.com"),
      modal.getByRole("button", { name: /前往支付宝支付/ }).click(),
    ]);
    assert.equal(result.status(), 201);
    const signedUrl = new URL(redirect.url());
    assert.equal(signedUrl.searchParams.get("method"), "alipay.trade.wap.pay");
    const content = JSON.parse(signedUrl.searchParams.get("biz_content"));
    assert.equal(content.total_amount, "238.80");
    const order = await one(`SELECT id AS "orderId",custom_order_id AS "customOrderId",status FROM app.billing_order
      WHERE custom_order_id=$1 AND user_id=$2 AND provider='alipay' AND quantity=12`, content.out_trade_no, admin.id);
    assert.equal(order.status, "pending");
    const fields = {
      app_id: env.ALIPAY_APP_ID, seller_id: env.ALIPAY_SELLER_ID, out_trade_no: order.customOrderId,
      trade_no: String(Date.now()), total_amount: "238.80", trade_status: "TRADE_SUCCESS",
    };
    const raw = Object.keys(fields).sort().map(key => key + "=" + fields[key]).join("&");
    const body = new URLSearchParams({ ...fields, sign_type: "RSA2",
      sign: sign("RSA-SHA256", new TextEncoder().encode(raw), platform.privateKey).toString("base64") });
    const notified = await fetch(base + "/api/billing/webhooks/alipay", { method: "POST", body });
    assert.equal(await notified.text(), "success");
    const returned = new URL(signedUrl.searchParams.get("return_url"));
    assert.equal(returned.origin, origin);
    assert.equal(returned.searchParams.get("order"), order.orderId);
    await page.goto(base + returned.pathname + returned.search + "&total_amount=0.01", { waitUntil: "domcontentloaded" });
    await page.getByText(/待生效 11 份/).waitFor();
    assert.equal(new URL(page.url()).search, "");
    assert.equal(await page.locator('[data-billing-payment-recovery]').count(), 0);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(base + "/admin/billing", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "支付订单", exact: true }).click();
    const row = page.getByRole("listitem").filter({ hasText: order.customOrderId });
    const register = row.getByRole("button", { name: "登记退款" });
    await register.waitFor();
    const box = await register.boundingBox();
    assert.ok(box && box.x + box.width <= 1440);
    await register.click();
    assert.match(await modal.innerText(), /不执行现金退款/);
    const confirm = modal.getByRole("button", { name: "登记退款" });
    assert.equal(await confirm.isDisabled(), true);
    await modal.getByLabel("处理依据").fill("Verified request only");
    await confirm.click();
    await page.getByText("退款申请已登记，未执行退款。").waitFor();
    await row.getByText("退款登记时间").waitFor();
    assert.equal(await register.count(), 0);
    const status = await one(`SELECT o.status,w.monthly_points,w.paid_points,f.amount_fen,
      (SELECT count(*)::int FROM app.billing_monthly_grant WHERE order_id=o.id) AS periods
      FROM app.billing_order o JOIN app.billing_wallet w ON o.user_id=w.user_id
      JOIN app.billing_refund_registration f ON f.order_id=o.id WHERE o.id=$1`, order.orderId);
    assert.deepEqual(status, { status: "paid", monthly_points: "300.0000", paid_points: "100.0000", amount_fen: 23880, periods: 12 });
    assert.equal((await one("SELECT count(*)::int AS n FROM app.billing_ledger WHERE user_id=$1", admin.id)).n, 2);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
