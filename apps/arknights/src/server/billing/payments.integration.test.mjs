import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
const { Request } = globalThis;
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { URL, URLSearchParams } from "node:url";
import "../../../../../scripts/register-isolated-test-db.mjs";

const { getDatabasePool } = await import("@riic/platform-server/db");
const { createBillingOrder, getOrder, getWallet, chargeAgentTool, refundFailedAgentTool, hidePendingOrder } = await import("./service.ts");
const { processAfdianPayment } = await import("./payments.ts");
const { advanceMonthlyPasses, pendingPasses } = await import("./monthly.ts");
const { reconcileAfdianPayments, refreshAlipayOrder, reconcileAlipayPayments, expirePendingAfdianOrders } = await import("./reconciliation.ts");
const { resumeCheckout, listBillingProducts, listOrders } = await import("./orders.ts");
const { adjustBilling, registerBillingRefund, recoverBillingPayment, listBilling, resolveBillingReview } = await import("./admin.ts");
const accounting = await import("./agent-accounting.ts");
const { alipayMerchant } = await import("./alipay.ts");
const afdian = await import("../../app/api/billing/webhooks/afdian/route.ts");
const alipay = await import("../../app/api/billing/webhooks/alipay/route.ts");
const db = getDatabasePool();
const one = async (query, ...params) => (await db.query(query, params)).rows[0];
const token = randomUUID();
const temp = mkdtempSync(join(tmpdir(), "riic-billing-"));
const platform = generateKeyPairSync("rsa", { modulusLength: 2048 });
const application = generateKeyPairSync("rsa", { modulusLength: 2048 });
const secretPath = join(temp, "application.pem");
const publicPath = join(temp, "platform.pem");
writeFileSync(secretPath, application.privateKey.export({ format: "pem", type: "pkcs8" }));
writeFileSync(publicPath, platform.publicKey.export({ format: "pem", type: "spki" }));
Object.assign(process.env, {
  NODE_ENV: "test", APP_DEPLOYMENT_ENV: "local", BILLING_PROTOTYPE_MODE: "0", ALIPAY_MODE: "sandbox", ALIPAY_AUDIENCE: "admin", ALIPAY_APP_ID: "2026000000000001",
  ALIPAY_SELLER_ID: "2088000000000001", ALIPAY_PRIVATE_KEY_PATH: secretPath, ALIPAY_PUBLIC_KEY_PATH: publicPath,
  ALIPAY_APP_CERT_PATH: "", ALIPAY_PUBLIC_CERT_PATH: "", ALIPAY_ROOT_CERT_PATH: "", BETA_PUBLIC_ORIGIN: "https://billing.example.test",
  AFDIAN_API_TOKEN: token, AFDIAN_USER_ID: "creator", AFDIAN_WEBHOOK_SECRET: "",
  AFDIAN_PAYMENT_URL_POINTS_5: "https://afdian.com/item/pack5", AFDIAN_PAYMENT_URL_POINTS_10: "https://afdian.com/item/pack10",
  AFDIAN_PAYMENT_URL_MONTHLY_19_9: "https://afdian.com/item/monthly", AFDIAN_RECONCILE_FULFILL_AFTER: "",
});
const upstream = new Map();
const pages = new Map();
const calls = [];
const alipayOrders = new Map();
const rsa = text => sign("RSA-SHA256", Buffer.from(text), platform.privateKey).toString("base64");
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const url = new URL(req.url, "http://localhost");
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/gateway.do") {
    const method = url.searchParams.get("method");
    const ref = JSON.parse(new URLSearchParams(raw).get("biz_content")).out_trade_no;
    const status = alipayOrders.get(ref);
    calls.push(method);
    const data = status ? { code: "10000", msg: "Success", out_trade_no: ref, trade_no: status.trade,
      trade_status: status.state, total_amount: "5.00" } : { code: "40004", sub_code: "ACQ.TRADE_NOT_EXIST" };
    const responseKey = method.replaceAll(".", "_") + "_response";
    res.end(JSON.stringify({ [responseKey]: data, sign: rsa(status?.bad ? "mismatch" : JSON.stringify(data)) }));
    return;
  }
  const query = JSON.parse(raw);
  const expected = createHash("md5").update(`${token}params${query.params}ts${query.ts}user_idcreator`).digest("hex");
  if (expected !== query.sign) return res.end(JSON.stringify({ ec: 400005, em: "invalid signature" }));
  const { out_trade_no, page } = JSON.parse(query.params);
  calls.push(out_trade_no ?? page);
  if (page && !pages.has(page)) return res.end(JSON.stringify({ ec: 400002, em: "expired" }));
  const list = page ? pages.get(page) : [upstream.get(out_trade_no)].filter(Boolean);
  res.end(JSON.stringify({ ec: 200, em: "", data: { list, total_page: 20, total_count: 1000 } }));
});

let endpoint;
test.before(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  endpoint = "http://127.0.0.1:" + server.address().port;
  process.env.AFDIAN_API_BASE_URL = endpoint + "/query-order";
});
test.after(async () => {
  server.close();
  await db.end();
  rmSync(temp, { recursive: true, force: true });
});

async function user(role = "user") {
  const id = randomUUID();
  await db.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$1,$2,$3)', [id, id + "@example.test", role]);
  return id;
}
function purchase(order, count = 1, changes = {}) {
  return {
    out_trade_no: String(Date.now()) + BigInt("0x" + randomUUID().slice(0, 8)).toString().padStart(14, "0"), custom_order_id: order.customOrderId,
    status: 2, product_type: 1, sku_detail: [{ sku_id: "sku", count }], user_id: "buyer",
    plan_id: order.product.id === "monthly_19_9" ? "monthly" : order.product.id === "points_5" ? "pack5" : "pack10",
    total_amount: (count * order.product.amountFen / 100).toFixed(2), ...changes,
  };
}
const formRequest = data => new Request("https://billing.example.test/api/billing/webhooks/alipay", { method: "POST", body: data });
const webhook = order => afdian.POST(new Request("https://billing.example.test/api/billing/webhooks/afdian", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ec: 200, data: { type: "order", order } }),
}));
function signedNotice(order, changes = {}) {
  const fields = {
    app_id: process.env.ALIPAY_APP_ID, seller_id: process.env.ALIPAY_SELLER_ID,
    trade_no: String(Date.now()) + String(Math.floor(Math.random() * 1e6)),
    out_trade_no: order.customOrderId, trade_status: "TRADE_SUCCESS", total_amount: (order.amountFen / 100).toFixed(2),
    subject: "测试 + 100% / 付款", ...changes,
  };
  const raw = Object.keys(fields).sort().map(key => key + "=" + fields[key]).join("&");
  return new URLSearchParams({ ...fields, sign_type: "RSA2", sign: rsa(raw) });
}

test("Concurrent checkout reuse and payment replay grant once", async () => {
  const id = await user();
  const keys = Array.from({ length: 8 }, () => randomUUID());
  const orders = await Promise.all(keys.map(key => createBillingOrder(id, "points_5", "afdian", key)));
  assert.equal(new Set(orders.map(o => o.orderId)).size, 1);
  await assert.rejects(createBillingOrder(id, "points_10", "afdian", keys[4]));
  const order = orders[0];
  const payment = purchase(order, 3);
  const results = await Promise.all(Array.from({ length: 8 }, () => processAfdianPayment(payment)));
  assert.equal(results.filter(r => !r.idempotent).length, 1);
  assert.equal((await getWallet(id)).paidPoints, 150);
  assert.equal((await getOrder(id, order.orderId)).amountFen, 1500);
  assert.equal((await one("SELECT count(*)::int AS n FROM app.billing_ledger WHERE user_id=$1", id)).n, 1);
  await assert.rejects(createBillingOrder(id, "points_5", "afdian", keys[5]));
  assert.equal((await processAfdianPayment(purchase(order))).reason, "duplicate_trade_for_order");
  assert.equal((await getWallet(id)).paidPoints, 150);
});

test("Afdian webhook authenticates the trade and mismatch never credits", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "points_10");
  const payment = purchase(order, 2, { plan_id: "pack5", total_amount: "10.00" });
  upstream.set(payment.out_trade_no, payment);
  const response = await webhook({ ...payment, plan_id: "pack10", total_amount: "20.00" });
  assert.equal((await response.json()).ec, 200);
  const reviewed = await getOrder(id, order.orderId);
  assert.equal(reviewed.status, "review");
  assert.equal(reviewed.paymentUrl, null);
  assert.equal((await getWallet(id)).totalPoints, 0);
  const cases = await listBilling("payments", new URLSearchParams({ q: payment.out_trade_no }));
  assert.equal(cases.rows[0].reason, "plan_mismatch");
  assert.equal(cases.rows[0].reference_user_id, id);
  const miss = { out_trade_no: "202602201048329021007860626" };
  const before = calls.length;
  const misses = await Promise.all([webhook(miss), webhook(miss)]);
  for (const result of misses) assert.equal(result.status, 503);
  assert.equal((await webhook(miss)).status, 503);
  assert.equal(calls.length - before, 2);
  assert.equal((await webhook({ out_trade_no: "bad trade" })).status, 401);
  const underpaid = await createBillingOrder(id, "points_5");
  assert.equal((await processAfdianPayment(purchase(underpaid, 2, { total_amount: "5.00" }))).reason, "amount_mismatch");
  assert.equal((await getWallet(id)).totalPoints, 0);
});

test("Twelve monthly passes queue for 360 days and renew without resetting", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "monthly_19_9");
  const payment = purchase(order, 12);
  assert.equal((await processAfdianPayment(payment)).accepted, true);
  const wallet = await getWallet(id);
  assert.equal(wallet.monthlyPoints, 300);
  const summary = await one(`SELECT count(*)::int AS n,extract(epoch FROM max(expires_at)-min(starts_at))/86400 AS days,
    count(activated_at)::int AS active FROM app.billing_monthly_grant WHERE user_id=$1`, id);
  assert.equal(summary.n, 12);
  assert.equal(Number(summary.days), 360);
  assert.equal(summary.active, 1);
  const spend = await chargeAgentTool({ userId: id, toolName: "solve_schedule", points: 1, idempotencyKey: randomUUID() });
  const renewal = await createBillingOrder(id, "monthly_19_9");
  await processAfdianPayment(purchase(renewal));
  assert.equal((await getWallet(id)).monthlyPoints, 299);
  assert.equal((await getWallet(id)).monthlyExpiresAt, wallet.monthlyExpiresAt);
  await refundFailedAgentTool(spend.usageId);
  assert.equal((await getWallet(id)).monthlyPoints, 300);
  assert.equal((await pendingPasses(id)).count, 12);
  assert.equal((await getOrder(id, order.orderId)).amountFen, 23880);
});

test("Expired holds and unused points never roll into the next monthly period", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "monthly_19_9");
  await processAfdianPayment(purchase(order, 2));
  const policy = await accounting.activeAgentPolicies();
  const run = await accounting.beginAgentRun({ userId: id, conversationId: randomUUID(), idempotencyKey: randomUUID(),
    requestHash: randomUUID(), rates: policy.rates, filterVersion: policy.filter.id });
  await accounting.beginToolCharge(run, randomUUID(), "solve_schedule");
  assert.ok((await getWallet(id)).reservedPoints > 0);
  await db.query("UPDATE app.billing_wallet SET monthly_expires_at=now()-interval '1 second' WHERE user_id=$1", [id]);
  await db.query("UPDATE app.agent_run SET monthly_expires_at=now()-interval '1 second' WHERE id=$1", [run]);
  await db.query("UPDATE app.billing_monthly_grant SET starts_at=now()-interval '1 second',expires_at=now()+interval '30 days' WHERE user_id=$1 AND position=2", [id]);
  await Promise.all([getWallet(id), advanceMonthlyPasses(), advanceMonthlyPasses()]);
  assert.equal((await getWallet(id)).totalPoints, 300);
  await accounting.settleAgentRun(run, "failed");
  assert.equal((await getWallet(id)).monthlyPoints, 300);
  assert.equal((await getWallet(id)).reservedPoints, 0);
  assert.equal(Number((await one("SELECT sum(points_delta) AS balance FROM app.billing_ledger WHERE user_id=$1", id)).balance), 300);
});

test("Buyer history is only a hint for a missing Afdian reference and disappears when ambiguous", async () => {
  const first = await user();
  const second = await user();
  const buyer = randomUUID().replaceAll("-", "");
  const linked = await createBillingOrder(first, "points_5");
  assert.ok((await processAfdianPayment(purchase(linked, 1, { user_id: buyer }))).accepted);
  const intended = await createBillingOrder(second, "monthly_19_9");
  const trade = purchase(intended, 1, { user_id: buyer, custom_order_id: "" });
  const outcome = await processAfdianPayment(trade);
  assert.equal(outcome.reason, "missing_reference");
  const query = async () => (await listBilling("payments", new URLSearchParams({ q: trade.out_trade_no }))).rows[0];
  const row = await query();
  assert.equal(row.history_user_hint, first);
  assert.equal(row.reference_user_id, null);
  assert.equal(row.reference_email_hint, null);
  assert.equal(row.custom_order_id, null);
  assert.equal(row.email, undefined);
  assert.equal((await getWallet(first)).totalPoints, 50);
  assert.equal((await getWallet(second)).totalPoints, 0);
  assert.equal((await getOrder(second, intended.orderId)).status, "pending");
  const other = await createBillingOrder(second, "points_10");
  assert.ok((await processAfdianPayment(purchase(other, 1, { user_id: buyer }))).accepted);
  assert.equal((await query()).history_user_hint ?? null, null);
  assert.equal((await processAfdianPayment(trade)).accepted, false);
  assert.equal((await getWallet(second)).totalPoints, 110);
  assert.equal((await pendingPasses(second)).count, 0);
});

test("A verified manual recovery links order and resolves review atomically", async () => {
  const id = await user();
  const actor = await user("admin");
  const order = await createBillingOrder(id, "monthly_19_9");
  const payment = purchase(order, 2, { custom_order_id: "" });
  upstream.set(payment.out_trade_no, payment);
  const recorded = await processAfdianPayment(payment);
  assert.equal(recorded.reason, "missing_reference");
  const body = { targetUserId: id, paymentId: recorded.paymentId, reference: order.customOrderId, reason: "Verified against receipt" };
  await assert.rejects(recoverBillingPayment(actor, { ...body, targetUserId: actor }));
  assert.equal((await getWallet(id)).totalPoints, 0);
  const results = await Promise.allSettled([recoverBillingPayment(actor, body), recoverBillingPayment(actor, body)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await getOrder(id, order.orderId)).status, "paid");
  assert.equal((await getWallet(id)).monthlyPoints, 300);
  assert.equal((await pendingPasses(id)).count, 1);
  assert.equal((await one("SELECT status FROM app.billing_review WHERE id=$1", "payment:" + recorded.paymentId)).status, "resolved");
  assert.equal((await processAfdianPayment(payment)).idempotent, true);
});

test("Closed or historical payments never re-open on replay", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "points_10");
  const payment = purchase(order);
  const recorded = await processAfdianPayment(payment, { source: "reconciliation", fulfillAfter: new Date(Date.now() + 60000) });
  assert.equal(recorded.reason, "historical_payment_requires_review");
  await resolveBillingReview(await user("admin"), { id: "payment:" + recorded.paymentId, reason: "Already handled", resolution: "verified" });
  assert.equal((await processAfdianPayment(payment)).accepted, false);
  assert.equal((await getWallet(id)).totalPoints, 0);
  const later = await createBillingOrder(id, "points_10");
  await hidePendingOrder(id, later.orderId);
  await db.query("UPDATE app.billing_order SET expires_at=now()-interval '1 minute' WHERE id=$1", [later.orderId]);
  await expirePendingAfdianOrders();
  assert.equal((await getOrder(id, later.orderId)).paymentUrl, null);
  assert.equal((await processAfdianPayment(purchase(later))).accepted, true);
  assert.equal((await getWallet(id)).paidPoints, 110);
});

test("Afdian hot page survives sweep failure and preserves initial evidence", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "points_5");
  const trade = purchase(order, 1, { create_time: Math.floor(Date.now() / 1000) });
  await processAfdianPayment(trade);
  pages.set(1, [trade]);
  const reset = () => db.query("UPDATE app.billing_reconciliation SET next_run_at=now() WHERE provider IN ('afdian:recent','afdian:window')");
  await db.query("UPDATE app.billing_reconciliation SET next_run_at=now(),next_page=1 WHERE provider IN ('afdian:recent','afdian:window')");
  const first = await reconcileAfdianPayments();
  assert.equal(first.processed, 0);
  await reset();
  await assert.rejects(reconcileAfdianPayments());
  assert.equal((await one("SELECT next_page FROM app.billing_reconciliation WHERE provider='afdian:window'")).next_page, 2);
  const secondOrder = await createBillingOrder(id, "points_10");
  pages.set(1, [purchase(secondOrder)]);
  pages.set(2, [purchase(order, 1, { create_time: Math.floor(Date.now() / 1000) - 10 * 86400 })]);
  process.env.AFDIAN_RECONCILE_FULFILL_AFTER = "2020-01-01T00:00:00Z";
  await reset();
  await reconcileAfdianPayments();
  delete process.env.AFDIAN_RECONCILE_FULFILL_AFTER;
  assert.equal((await getWallet(id)).paidPoints, 160);
  assert.equal((await one("SELECT first_source FROM app.billing_payment WHERE provider_order_id=$1", trade.out_trade_no)).first_source, "webhook");
  assert.equal((await one("SELECT next_page FROM app.billing_reconciliation WHERE provider='afdian:window'")).next_page, 1);
});

test("Alipay RSA2 notifications require the correct merchant and exact amount", async () => {
  const id = await user("admin");
  await assert.rejects(createBillingOrder(id, "points_10", "alipay"));
  const order = await createBillingOrder(id, "points_10", "alipay", randomUUID(), { isAdmin: true, quantity: 2 });
  const url = new URL(order.paymentUrl);
  assert.equal(url.searchParams.get("method"), "alipay.trade.page.pay");
  const biz = JSON.parse(url.searchParams.get("biz_content"));
  assert.equal(biz.total_amount, "20.00");
  assert.equal(biz.out_trade_no, order.customOrderId);
  assert.equal(biz.product_code, "FAST_INSTANT_TRADE_PAY");
  const signed = signedNotice(order);
  const tampered = new URLSearchParams(signed);
  tampered.set("total_amount", "1000.00");
  const duplicate = new URLSearchParams(signed);
  duplicate.append("trade_no", "1");
  for (const invalid of [tampered, duplicate, signedNotice(order, { seller_id: "2088000000000002" }), signedNotice(order, { app_id: "2026000000000002" })]) {
    assert.equal((await alipay.POST(formRequest(invalid))).status, 401);
  }
  assert.equal((await one("SELECT count(*)::int AS n FROM app.billing_payment WHERE custom_order_id=$1", order.customOrderId)).n, 0);
  assert.equal((await getWallet(id)).paidPoints, 0);
  const responses = await Promise.all([alipay.POST(formRequest(signed)), alipay.POST(formRequest(signed))]);
  for (const response of responses) assert.equal(await response.text(), "success");
  assert.equal((await getWallet(id)).paidPoints, 220);
  for (const changes of [{ total_amount: "19.00" }, { total_amount: "invalid" }, { out_trade_no: "riic-111111111111111111111111" }]) {
    const replay = signedNotice(order, { trade_no: signed.get("trade_no"), ...changes });
    const result = await alipay.POST(formRequest(replay));
    assert.equal(result.status, 409);
    assert.equal(await result.text(), "fail");
  }
  assert.equal((await one("SELECT status FROM app.billing_payment WHERE provider_order_id=$1", signed.get("trade_no"))).status, "fulfilled");
  const wrong = await createBillingOrder(id, "points_10", "alipay", randomUUID(), { isAdmin: true });
  assert.equal((await alipay.POST(formRequest(signedNotice(wrong, { total_amount: "9.99" })))).status, 409);
  assert.equal((await getWallet(id)).paidPoints, 220);
  const registration = { orderId: order.orderId, reason: "Record customer request only" };
  assert.equal((await registerBillingRefund(id, registration)).duplicate, false);
  assert.equal((await registerBillingRefund(id, registration)).duplicate, true);
  assert.equal((await getOrder(id, order.orderId)).status, "paid");
  assert.equal((await getWallet(id)).paidPoints, 220);
  assert.equal((await one("SELECT count(*)::int AS n FROM app.billing_admin_audit WHERE target=$1 AND action='refund_registered'", order.orderId)).n, 1);
  await assert.rejects(registerBillingRefund(id, { ...registration, orderId: wrong.orderId }));
});

test("Alipay WAP return query and worker close require signed responses", async () => {
  const id = await user("admin");
  const create = () => createBillingOrder(id, "points_5", "alipay", randomUUID(), { mobile: true, isAdmin: true });
  const order = await create();
  const url = new URL(order.paymentUrl);
  assert.equal(url.searchParams.get("method"), "alipay.trade.wap.pay");
  assert.equal(JSON.parse(url.searchParams.get("biz_content")).product_code, "QUICK_WAP_WAY");
  const merchant = alipayMerchant();
  const originalGateway = merchant.sdk.config.gateway;
  merchant.sdk.config.gateway = endpoint + "/gateway.do";
  try {
    const trade = { trade: String(Date.now()), state: "TRADE_SUCCESS", bad: true };
    alipayOrders.set(order.customOrderId, trade);
    await refreshAlipayOrder(randomUUID(), order.orderId);
    await assert.rejects(refreshAlipayOrder(id, order.orderId));
    assert.equal((await getWallet(id)).totalPoints, 0);
    trade.bad = false;
    await db.query("UPDATE app.billing_order SET last_query_at=NULL WHERE id=$1", [order.orderId]);
    await refreshAlipayOrder(id, order.orderId);
    assert.equal((await getWallet(id)).paidPoints, 50);
    const unpaid = await create();
    alipayOrders.set(unpaid.customOrderId, { trade: String(Date.now()), state: "WAIT_BUYER_PAY" });
    await db.query("UPDATE app.billing_order SET expires_at=now()-interval '1 minute' WHERE id=$1", [unpaid.orderId]);
    const other = await createBillingOrder(id, "points_10", "alipay", randomUUID(), { isAdmin: true });
    await db.query("UPDATE app.billing_order SET provider_product_id='other-merchant' WHERE id=$1", [other.orderId]);
    const scan = await reconcileAlipayPayments();
    assert.ok(scan.mismatched >= 1);
    assert.equal((await one("SELECT last_query_at FROM app.billing_order WHERE id=$1", other.orderId)).last_query_at, null);
    assert.ok(calls.includes("alipay.trade.close"));
    assert.equal((await one("SELECT status FROM app.billing_order WHERE id=$1", unpaid.orderId)).status, "expired");
    assert.equal((await getWallet(id)).totalPoints, 50);
    assert.ok(!calls.includes("alipay.trade.refund"));
  } finally { merchant.sdk.config.gateway = originalGateway; }
});

test("Missing merchant keys block checkout without a pending order", async () => {
  const id = await user("admin");
  process.env.ALIPAY_PRIVATE_KEY_PATH = "";
  try {
    const product = listBillingProducts(true).find(p => p.id === "points_5");
    assert.deepEqual(product.channels, ["afdian"]);
    assert.deepEqual(product.unavailableChannels, ["alipay"]);
    await assert.rejects(createBillingOrder(id, "points_5", "alipay", randomUUID(), { isAdmin: true }), { code: "checkout_unavailable" });
    assert.equal((await one("SELECT count(*)::int AS n FROM app.billing_order WHERE user_id=$1", id)).n, 0);
  } finally { process.env.ALIPAY_PRIVATE_KEY_PATH = secretPath; }
});

test("Legacy payment reviews suppress checkout and recover the original monthly order", async () => {
  const id = await user();
  const actor = await user("admin");
  const intent = await createBillingOrder(id, "monthly_19_9");
  const trade = purchase(intent, 12);
  upstream.set(trade.out_trade_no, trade);
  const paymentId = randomUUID();
  await db.query(`UPDATE app.billing_order SET product_kind=NULL,unit_amount_fen=NULL,unit_points=NULL,
    duration_days=NULL,provider_product_id=NULL,checkout_mode=NULL,expires_at=NULL,created_at=now()-interval '9 days'
    WHERE id=$1`, [intent.orderId]);
  await db.query(`INSERT INTO app.billing_payment(id,provider,provider_order_id,custom_order_id,amount_fen,provider_status,status,evidence)
    VALUES ($1,'afdian',$2,$3,23880,2,'review',$4)`, [paymentId, trade.out_trade_no, intent.customOrderId,
    { source: "webhook", planId: "monthly", providerBuyerId: "buyer" }]);
  await db.query("INSERT INTO app.billing_review(id,kind,evidence) VALUES ($1,'afdian_payment',$2)",
    ["payment:" + paymentId, { reason: "local_order_conflict", trade: trade.out_trade_no }]);
  const listed = (await listOrders(id))[0];
  assert.equal(listed.status, "review");
  assert.equal(listed.paymentUrl, null);
  assert.equal(await resumeCheckout(id, intent.orderId, false), null);
  assert.equal((await processAfdianPayment(trade)).accepted, false);
  const cases = await listBilling("payments", new URLSearchParams({ q: id + "@example.test", status: "open" }));
  assert.equal(cases.total, 1);
  assert.equal(cases.rows[0].email, undefined);
  assert.equal(cases.rows[0].reference_email_hint, id + "@example.test");
  assert.equal(cases.rows[0].payment_id, paymentId);
  const adjust = { action: "credit", userId: id, points: 3600, reason: "wrong bucket", providerOrderId: trade.out_trade_no, idempotencyKey: randomUUID() };
  await assert.rejects(adjustBilling(actor, adjust));
  assert.equal((await getWallet(id)).totalPoints, 0);
  await recoverBillingPayment(actor, { paymentId, targetUserId: id, reference: intent.customOrderId, reason: "Payment receipt checked" });
  assert.equal((await getOrder(id, intent.orderId)).status, "paid");
  assert.equal((await getWallet(id)).monthlyPoints, 300);
  assert.equal((await pendingPasses(id)).count, 11);
  assert.equal((await one("SELECT first_source FROM app.billing_payment WHERE id=$1", paymentId)).first_source, "webhook");
  const ordinary = { ...adjust, idempotencyKey: randomUUID(), points: 1, providerOrderId: null };
  await adjustBilling(actor, ordinary);
  assert.ok((await adjustBilling(actor, ordinary)).duplicate);
  assert.equal((await getWallet(id)).paidPoints, 1);
});

test("A ledger conflict rolls back payment, order and wallet together", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "points_5");
  const trade = purchase(order);
  await db.query(`INSERT INTO app.billing_ledger(id,user_id,kind,points_delta,paid_points_after,monthly_points_after,idempotency_key)
    VALUES ($1,$2,'test_conflict',0,0,0,$3)`, [randomUUID(), id, "order:" + order.orderId]);
  await assert.rejects(processAfdianPayment(trade), error => (error.cause?.code ?? error.code) === "23505");
  assert.equal((await getWallet(id)).paidPoints, 0);
  assert.equal((await getOrder(id, order.orderId)).status, "pending");
  assert.equal(await one("SELECT id FROM app.billing_payment WHERE provider_order_id=$1", trade.out_trade_no), undefined);
});

test("The rolling window goes back to the last complete scan after extended downtime", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "points_5");
  const stamp = days => Math.floor(Date.now() / 1000) - days * 86400;
  pages.set(1, [purchase(order, 1, { create_time: stamp(10) })]);
  pages.set(2, [purchase(order, 1, { create_time: stamp(21) })]);
  await db.query(`INSERT INTO app.billing_reconciliation(provider,next_page,next_run_at,updated_at)
    VALUES ('afdian:window',7,now()-interval '2 hours',now()-interval '20 days')
    ON CONFLICT (provider) DO UPDATE SET next_page=7,next_run_at=excluded.next_run_at,updated_at=excluded.updated_at`);
  const checkpoint = () => one(`SELECT next_page,updated_at > now()-interval '1 minute' AS complete
    FROM app.billing_reconciliation WHERE provider='afdian:window'`);
  const start = calls.length;
  await Promise.all([reconcileAfdianPayments(), reconcileAfdianPayments()]);
  assert.deepEqual(calls.slice(start), [1]);
  assert.deepEqual(await checkpoint(), { next_page: 2, complete: false });
  await db.query("UPDATE app.billing_reconciliation SET next_run_at=now() WHERE provider='afdian:window'");
  await reconcileAfdianPayments();
  assert.deepEqual(await checkpoint(), { next_page: 1, complete: true });
  assert.equal((await getWallet(id)).totalPoints, 0);
});

test("Invalid recovery boundary and partial credentials never issue money or create orders", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "points_5");
  try {
    for (const value of ["2020-01-01", "2026-02-30T00:00:00Z", "2026-12-21T24:00+08:00", "not-a-date"]) {
      process.env.AFDIAN_RECONCILE_FULFILL_AFTER = value;
      await assert.rejects(processAfdianPayment(purchase(order)));
      await assert.rejects(createBillingOrder(id, "points_10"), { code: "checkout_unavailable" });
      await assert.rejects(resumeCheckout(id, order.orderId, false), { code: "checkout_unavailable" });
      await assert.rejects(reconcileAfdianPayments());
      assert.equal((await getOrder(id, order.orderId)).paymentUrl, null);
      const product = listBillingProducts(true).find(p => p.id === "points_5");
      assert.deepEqual(product.channels, ["alipay"]);
      assert.deepEqual(product.unavailableChannels, ["afdian"]);
    }
    assert.equal((await getWallet(id)).totalPoints, 0);
    process.env.AFDIAN_RECONCILE_FULFILL_AFTER = "";
    process.env.AFDIAN_API_TOKEN = "";
    await assert.rejects(reconcileAfdianPayments());
    await assert.rejects(createBillingOrder(id, "points_10"), { code: "checkout_unavailable" });
    process.env.APP_DEPLOYMENT_ENV = "production";
    assert.throws(() => alipayMerchant(), { code: "checkout_unavailable" });
    assert.ok(!listBillingProducts(true).some(p => p.id === "points_1_test" || p.channels.length));
    assert.equal((await listOrders(id)).length, 1);
  } finally {
    process.env.AFDIAN_RECONCILE_FULFILL_AFTER = "";
    process.env.AFDIAN_API_TOKEN = token;
    process.env.APP_DEPLOYMENT_ENV = "local";
  }
});

test("Checkout never reuses an order from before the Afdian recovery boundary", async () => {
  const id = await user();
  const key = randomUUID();
  const prior = await createBillingOrder(id, "points_5", "afdian", key);
  const row = await one("UPDATE app.billing_order SET created_at=now()-interval '5 minutes' WHERE id=$1 RETURNING now()-interval '2 minutes' AS cutoff", prior.orderId);
  try {
    process.env.AFDIAN_RECONCILE_FULFILL_AFTER = new Date(Date.now() + 3600000).toISOString();
    await assert.rejects(createBillingOrder(id, "points_10"), { code: "checkout_unavailable" });
    process.env.AFDIAN_RECONCILE_FULFILL_AFTER = row.cutoff.toISOString();
    assert.equal((await listOrders(id))[0].paymentUrl, null);
    assert.equal(await resumeCheckout(id, prior.orderId, false), null);
    await assert.rejects(createBillingOrder(id, "points_5", "afdian", key), { code: "order_not_payable" });
    const current = await createBillingOrder(id, "points_5");
    assert.notEqual(current.orderId, prior.orderId);
    assert.ok((await getOrder(id, current.orderId)).paymentUrl);
    assert.equal(await resumeCheckout(id, current.orderId, false), current.paymentUrl);
    const oldPayment = await processAfdianPayment(purchase(prior));
    assert.equal(oldPayment.reason, "historical_payment_requires_review");
    assert.ok((await processAfdianPayment(purchase(current))).accepted);
    assert.equal((await getWallet(id)).totalPoints, 50);
    assert.equal((await listOrders(id)).length, 2);
  } finally {
    process.env.AFDIAN_RECONCILE_FULFILL_AFTER = "";
  }
});

test("CLI backfill is read-only by default and applies exact verified trades once", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "points_5");
  const payment = purchase(order, 2);
  upstream.set(payment.out_trade_no, payment);
  const cli = (flags, cutoff = "2025-01-01T00:00:00Z", line = payment.out_trade_no) => new Promise((resolve, reject) => {
    const worker = spawn(process.execPath, ["--experimental-strip-types", "--import", "./scripts/register-hooks.mjs",
      "scripts/backfill-afdian.mjs", ...flags], {
      env: { ...process.env, AFDIAN_RECONCILE_FULFILL_AFTER: cutoff }, windowsHide: true,
    });
    let output = "";
    worker.on("error", reject);
    worker.stdout.on("data", data => { output += data; });
    worker.stderr.on("data", data => { output += data; });
    worker.on("close", code => resolve({ code, output }));
    worker.stdin.end(line + "\n");
  });
  assert.equal((await cli(["--apply"], "")).code, 1);
  assert.equal((await cli([], undefined, payment.out_trade_no + ",invalid")).code, 1);
  const inspected = await cli([]);
  assert.equal(inspected.code, 0);
  assert.match(inspected.output, /"mode":"inspect"/);
  assert.ok(!inspected.output.includes(payment.out_trade_no) && !inspected.output.includes(order.customOrderId));
  assert.equal(await one("SELECT id FROM app.billing_payment WHERE provider_order_id=$1", payment.out_trade_no), undefined);
  assert.equal((await getOrder(id, order.orderId)).status, "pending");
  const first = await cli(["--apply"]);
  assert.equal(first.code, 0);
  assert.match(first.output, /"accepted":true/);
  assert.equal((await getWallet(id)).paidPoints, 100);
  const retry = await cli(["--apply"]);
  assert.match(retry.output, /"idempotent":true/);
  assert.equal((await getWallet(id)).paidPoints, 100);
  assert.equal((await one("SELECT first_source FROM app.billing_payment WHERE provider_order_id=$1", payment.out_trade_no)).first_source, "backfill");
});

test("Scan-only capture can be completed by a valid webhook but a cutoff rejection stays blocked", async () => {
  const id = await user();
  const order = await createBillingOrder(id, "points_5");
  const verified = purchase(order);
  const result = await processAfdianPayment(verified, { source: "reconciliation" });
  assert.equal(result.reason, "scan_only_requires_webhook");
  assert.equal((await getWallet(id)).totalPoints, 0);
  assert.equal((await processAfdianPayment(verified)).accepted, true);
  assert.equal((await getWallet(id)).totalPoints, 50);
  assert.equal((await one("SELECT first_source FROM app.billing_payment WHERE id=$1", result.paymentId)).first_source, "reconciliation");
  const other = await createBillingOrder(id, "points_5");
  const older = purchase(other);
  await processAfdianPayment(older, { source: "reconciliation", fulfillAfter: new Date(Date.now() + 60_000) });
  assert.equal((await processAfdianPayment(older)).accepted, false);
  assert.equal((await getOrder(id, other.orderId)).status, "review");
  assert.equal((await getWallet(id)).totalPoints, 50);
});

test("Concurrent renewals queue after the old wallet even when its available points are exhausted", async () => {
  const id = await user();
  const initial = await one(`INSERT INTO app.billing_wallet(user_id,monthly_points,monthly_expires_at,paid_points)
    VALUES ($1,0,date_trunc('milliseconds',now())+interval '9 days',12.3456) RETURNING monthly_expires_at`, id);
  const a = await createBillingOrder(id, "monthly_19_9");
  await hidePendingOrder(id, a.orderId);
  const b = await createBillingOrder(id, "monthly_19_9");
  const payments = [purchase(a, 2), purchase(b, 3)];
  await Promise.all(payments.flatMap(t => [processAfdianPayment(t), processAfdianPayment(t)]));
  const old = await getWallet(id);
  assert.equal(old.monthlyPoints, 0);
  assert.equal(old.totalPoints, 12.3456);
  assert.equal(old.monthlyExpiresAt, initial.monthly_expires_at.toISOString());
  const periods = (await db.query(`SELECT starts_at,expires_at FROM app.billing_monthly_grant WHERE user_id=$1 ORDER BY starts_at`, [id])).rows;
  assert.equal(periods.length, 5);
  let end = +initial.monthly_expires_at;
  for (const period of periods) {
    assert.equal(+period.starts_at, end);
    end += 30 * 86400_000;
    assert.equal(+period.expires_at, end);
  }
  // Emulate a 75-day outage. Two full unused periods expire before the next starts.
  await db.query("UPDATE app.billing_wallet SET monthly_expires_at=monthly_expires_at-interval '75 days' WHERE user_id=$1", [id]);
  await db.query("UPDATE app.billing_monthly_grant SET starts_at=starts_at-interval '75 days',expires_at=expires_at-interval '75 days' WHERE user_id=$1", [id]);
  await Promise.all([getWallet(id), advanceMonthlyPasses()]);
  assert.equal((await getWallet(id)).totalPoints, 312.3456);
  assert.equal((await pendingPasses(id)).count, 2);
  assert.deepEqual(await one(`SELECT count(*) FILTER (WHERE kind='monthly_grant')::int AS grants,
    count(*) FILTER (WHERE kind='monthly_expiry')::int AS expired FROM app.billing_ledger WHERE user_id=$1`, id),
    { grants: 3, expired: 2 });
});
