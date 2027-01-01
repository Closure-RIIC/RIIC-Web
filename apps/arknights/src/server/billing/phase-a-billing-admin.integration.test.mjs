import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register, registerHooks } from "node:module";
import test from "node:test";
import process from "node:process";
import { URL, URLSearchParams } from "node:url";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@tanstack/react-start/server-only" || specifier === "server-only") {
      return { shortCircuit: true, url: "data:text/javascript,export{}" };
    }
    return next(specifier, context);
  },
});

const dbUrl = process.env.AUTH_INTEGRATION_DATABASE_URL;
if (!dbUrl || !new URL(dbUrl).pathname.endsWith("_test")) {
  throw new Error("Isolated *_test database URL in AUTH_INTEGRATION_DATABASE_URL is required");
}
process.env.DATABASE_URL = dbUrl;

const { getDatabasePool } = await import("@riic/platform-server/db");
const accounting = await import("./agent-accounting.ts");
const admin = await import("./admin.ts");
const { AGENT_MAX_OUTPUT_TOKENS, budgetPoints } = await import("./rate-policy.ts");
const { getWallet } = await import("./service.ts");

test.after(async () => {
  await getDatabasePool().end();
});

test("Phase A accounting: budgeted continuation lock, undelivered 0-charge, late tool lock, and DB clock_timestamp expiry", async () => {
  const pool = getDatabasePool();
  const userId = `phase-a-user-${randomUUID()}`;
  await pool.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$2,$3,$4)', [userId, "Tester", `${userId}@example.test`, "user"]);
  await pool.query("INSERT INTO app.billing_wallet (user_id,paid_points) VALUES ($1,20)", [userId]);

  const policies = await accounting.activeAgentPolicies();
  // Remove wall-clock peak variance for deterministic assertions.
  for (const model of policies.rates.policy.models) delete model.peak;

  // 1. Budgeted continuation: initial call + first continuation sets continuationLimitPoints + second trims outputTokenOverride + third exhausts continuation_budget
  const run1 = await accounting.beginAgentRun({
    userId,
    conversationId: `conv-${randomUUID()}`,
    idempotencyKey: `idem-${randomUUID()}`,
    requestHash: "hash-1",
    rates: policies.rates,
    filterVersion: policies.filter.id,
  });
  const call0 = await accounting.beginModelCall(run1, 0, { inputTokens: 10_000, maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS }, { continuation: false });
  assert.equal(call0.outputTokenOverride, undefined);
  await accounting.finishModelCall({
    id: call0.id,
    provider: "riic-deepseek",
    model: "deepseek-v4.1-flash",
    usage: { inputTokens: 8_000, outputTokens: 20_000, cachedInputTokens: 0 },
  });

  // First continuation locks continuationLimitPoints = spent + budget(call1)
  const call1 = await accounting.beginModelCall(run1, 1, { inputTokens: 15_000, maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS }, { continuation: true });
  const call1Row = (await pool.query("SELECT details FROM app.agent_model_call WHERE id=$1", [call1.id])).rows[0];
  assert.ok(typeof call1Row.details.continuationLimitPoints === "number" && call1Row.details.continuationLimitPoints > 0);
  // Consume roughly half of the continuation budget in call1 so call2 fits only with trimmed outputTokenOverride
  await accounting.finishModelCall({
    id: call1.id,
    provider: "riic-deepseek",
    model: "deepseek-v4.1-flash",
    usage: { inputTokens: 15_000, outputTokens: 10_000, cachedInputTokens: 0 },
  });
  // Verify JSONB details merge preserved continuationLimitPoints & budget
  const call1After = (await pool.query("SELECT details FROM app.agent_model_call WHERE id=$1", [call1.id])).rows[0];
  assert.equal(call1After.details.continuationLimitPoints, call1Row.details.continuationLimitPoints);
  assert.equal(call1After.details.budget.maxOutputTokens, AGENT_MAX_OUTPUT_TOKENS);

  // Second continuation must trim maxOutputTokens via fitModelCallBudget to stay inside continuationLimitPoints
  const call2 = await accounting.beginModelCall(run1, 2, { inputTokens: 15_000, maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS }, { continuation: true });
  assert.ok(call2.outputTokenOverride !== undefined && call2.outputTokenOverride < AGENT_MAX_OUTPUT_TOKENS);
  await accounting.finishModelCall({
    id: call2.id,
    provider: "riic-deepseek",
    model: "deepseek-v4.1-flash",
    usage: { inputTokens: 15_000, outputTokens: call2.outputTokenOverride, cachedInputTokens: 0 },
  });

  // Third continuation has zero/insufficient remaining continuation budget -> continuation_budget error
  await assert.rejects(
    accounting.beginModelCall(run1, 3, { inputTokens: 15_000, maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS }, { continuation: true }),
    (err) => err instanceof accounting.AgentAccountingError && err.code === "continuation_budget",
  );

  await accounting.markRunDelivered(run1);
  await accounting.settleAgentRun(run1, "completed");
  const walletAfterRun1 = await getWallet(userId);
  assert.equal(walletAfterRun1.reservedPoints, 0);
  assert.ok(walletAfterRun1.paidPoints < 20 && walletAfterRun1.paidPoints > 15);
  const ledgerRows = (await pool.query("SELECT * FROM app.billing_ledger WHERE reference_id=$1 AND kind='agent_settlement'", [run1])).rows;
  assert.equal(ledgerRows.length, 1, "multi-segment continuation settles as one ledger entry");

  // 2. Undelivered run (delivered=false) charges 0 token points while preserving upstream usage,
  //    and late finishToolCharge after settleAgentRun cannot mutate settled run.
  const balanceBeforeRun2 = walletAfterRun1.paidPoints;
  const run2 = await accounting.beginAgentRun({
    userId,
    conversationId: `conv-${randomUUID()}`,
    idempotencyKey: `idem-${randomUUID()}`,
    requestHash: "hash-2",
    rates: policies.rates,
    filterVersion: policies.filter.id,
  });
  const callEmpty = await accounting.beginModelCall(run2, 0, { inputTokens: 10_000, maxOutputTokens: 2048 }, { continuation: false });
  await accounting.finishModelCall({
    id: callEmpty.id,
    provider: "riic-deepseek",
    model: "deepseek-v4.1-flash",
    usage: { inputTokens: 5_000, outputTokens: 1_000, cachedInputTokens: 0 },
  });
  const lateToolId = await accounting.beginToolCharge(run2, "tc-late", "solve_schedule");
  await accounting.settleAgentRun(run2, "failed");

  // Late tool completion must be ignored after settlement
  await accounting.finishToolCharge(lateToolId, true);

  const walletAfterRun2 = await getWallet(userId);
  assert.equal(walletAfterRun2.paidPoints, balanceBeforeRun2, "undelivered run charges 0 points");
  assert.equal(walletAfterRun2.reservedPoints, 0);
  const run2Row = (await pool.query("SELECT tool_points,delivered,charged_points,settlement FROM app.agent_run WHERE id=$1", [run2])).rows[0];
  assert.equal(run2Row.tool_points, 0);
  assert.equal(run2Row.delivered, false);
  assert.equal(Number(run2Row.charged_points), 0);
  assert.equal(run2Row.settlement, "settled");
  const usage2Row = (await pool.query("SELECT points,input_tokens,output_tokens,upstream_cost_rmb_fen FROM app.agent_usage WHERE id=$1", [run2])).rows[0];
  assert.equal(Number(usage2Row.points), 0);
  assert.equal(usage2Row.input_tokens, 5_000, "upstream input tokens preserved on 0-charge undelivered run");
  assert.equal(usage2Row.output_tokens, 1_000);
  assert.ok(Number(usage2Row.upstream_cost_rmb_fen) > 0);
  const lateToolRow = (await pool.query("SELECT status FROM app.agent_tool_charge WHERE id=$1", [lateToolId])).rows[0];
  assert.equal(lateToolRow.status, "failed");

  // 3. Usage exceeding reserved budget triggers budgetExceeded review & DB clock_timestamp monthly expiry holds
  const expiryUser = `phase-a-exp-${randomUUID()}`;
  await pool.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$2,$3,$4)', [expiryUser, "Exp", `${expiryUser}@example.test`, "user"]);
  // Monthly points expired 10 seconds ago in DB clock, paid_points = 0 -> must reject insufficient_points
  await pool.query("INSERT INTO app.billing_wallet (user_id,paid_points,monthly_points,monthly_expires_at) VALUES ($1,0,100,clock_timestamp() - interval '10 seconds')", [expiryUser]);
  const runExp = await accounting.beginAgentRun({
    userId: expiryUser,
    conversationId: `conv-${randomUUID()}`,
    idempotencyKey: `idem-${randomUUID()}`,
    requestHash: "hash-exp",
    rates: policies.rates,
    filterVersion: policies.filter.id,
  });
  await assert.rejects(
    accounting.beginModelCall(runExp, 0, { inputTokens: 10_000, maxOutputTokens: 2048 }, { continuation: false }),
    (err) => err instanceof accounting.AgentAccountingError && err.code === "insufficient_points",
  );
  await accounting.settleAgentRun(runExp, "failed");

  // Verify budgetExceeded review when provider reports outputTokens > reserved maxOutputTokens
  const runOver = await accounting.beginAgentRun({
    userId,
    conversationId: `conv-${randomUUID()}`,
    idempotencyKey: `idem-${randomUUID()}`,
    requestHash: "hash-over",
    rates: policies.rates,
    filterVersion: policies.filter.id,
  });
  const callOver = await accounting.beginModelCall(runOver, 0, { inputTokens: 10_000, maxOutputTokens: 100 }, { continuation: false });
  assert.ok(budgetPoints(policies.rates.policy, { inputTokens: 10_000, maxOutputTokens: 100 }) > 0);
  await accounting.finishModelCall({
    id: callOver.id,
    provider: "riic-deepseek",
    model: "deepseek-v4.1-flash",
    usage: { inputTokens: 1_000, outputTokens: 500, cachedInputTokens: 0 },
  });
  const callOverRow = (await pool.query("SELECT status,details FROM app.agent_model_call WHERE id=$1", [callOver.id])).rows[0];
  assert.equal(callOverRow.status, "unknown_model_or_usage");
  assert.equal(callOverRow.details.budgetExceeded, true);
  await accounting.settleAgentRun(runOver, "failed");
});

test("Phase A admin billing (#784): 7-table case-insensitive email search, orphan retention, exact counts, and clock_timestamp", async () => {
  const pool = getDatabasePool();
  const token = randomUUID().slice(0, 8);
  const userId = `u-${token}`;
  const adminId = `adm-${token}`;
  const userEmail = `Doctor.${token}@Rhodes.Test`;
  const adminEmail = `Closure.${token}@Rhodes.Test`;

  await pool.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$2,$3,$4),($5,$6,$7,$8)', [
    userId, "DrTester", userEmail, "user",
    adminId, "AdminClosure", adminEmail, "admin",
  ]);
  await pool.query("INSERT INTO app.billing_wallet (user_id,paid_points) VALUES ($1,10)", [userId]);

  const policies = await accounting.activeAgentPolicies();
  const runId = await accounting.beginAgentRun({
    userId,
    conversationId: `c-${token}`,
    idempotencyKey: `k-${token}`,
    requestHash: `h-${token}`,
    rates: policies.rates,
    filterVersion: policies.filter.id,
  });
  await accounting.settleAgentRun(runId, "completed");

  // Also insert an orphan agent_run row (user_id IS NULL, e.g. deleted user) to verify LEFT JOIN preserves orphans
  const orphanRunId = `orphan-${token}`;
  await pool.query(
    `INSERT INTO app.agent_run (id,user_id,conversation_id,idempotency_key,request_hash,policy,rate_version,filter_version,state,settlement)
     VALUES ($1,NULL,$2,$3,'orphan-hash',$4,$5,$6,'failed','needs_review')`,
    [orphanRunId, `orphan-conv-${token}`, `orphan-idem-${token}`, JSON.stringify(policies.rates.policy), policies.rates.id, policies.filter.id],
  );

  const orderId = `ord-${token}`;
  const customOrderId = `custom-${token}`;
  await pool.query(`INSERT INTO app.billing_order (id,user_id,product_id,provider,status,amount_fen,points,custom_order_id,idempotency_key) VALUES ($1,$2,'pack_50','afdian','pending',500,50,$3,$4)`, [
    orderId, userId, customOrderId, `ord-idem-${token}`,
  ]);

  const paymentId = `pay-${token}`;
  await pool.query(`INSERT INTO app.billing_payment (id,provider,provider_order_id,custom_order_id,amount_fen,provider_status,status,order_id,evidence) VALUES ($1,'afdian',$2,$3,500,2,'review',$4,$5)`, [
    paymentId, `trade-${token}`, customOrderId, orderId, JSON.stringify({ trade: `trade-${token}` }),
  ]);

  await pool.query(`INSERT INTO app.billing_review (id,run_id,kind,status,evidence) VALUES
    ($1,$2,'settlement','open',$3),($4,NULL,'afdian_payment','open',$5),($6,NULL,'afdian_payment','open',$7)`, [
    `rev-run-${token}`, runId, JSON.stringify({ note: "run" }),
    `rev-pay-${token}`, JSON.stringify({ paymentId, customOrderId, trade: `trade-${token}` }),
    `rev-ref-${token}`, JSON.stringify({ customOrderId }),
  ]);

  await pool.query(`INSERT INTO app.billing_ledger (id,user_id,kind,points_delta,paid_points_after,monthly_points_after,reference_type,reference_id,idempotency_key) VALUES ($1,$2,'admin_credit',5,15,0,'admin',$3,$4)`, [
    `led-${token}`, userId, adminId, `led-idem-${token}`,
  ]);
  await pool.query(`INSERT INTO app.billing_admin_audit (id,actor_id,action,target,reason,idempotency_key,details) VALUES ($1,$2,'credit',$3,'test',$4,'{}'::jsonb)`, [
    `aud-${token}`, adminId, userId, `aud-idem-${token}`,
  ]);
  await pool.query(`INSERT INTO app.agent_filter_event (id,request_id,user_id,version,stage,rule_ids) VALUES ($1,$2,$3,'filter:1','input','["r1"]'::jsonb)`, [
    `flt-${token}`, `req-${token}`, userId,
  ]);

  const qLowerUser = `doctor.${token}@rhodes.test`;
  const qLowerAdmin = `closure.${token}@rhodes.test`;

  // All 7 tables match case-insensitively by email and return email/actor_email
  const usageRes = await admin.listBilling("usage", new URLSearchParams({ q: qLowerUser }));
  assert.equal(usageRes.total, 1);
  assert.equal(usageRes.rows[0].email, userEmail);

  // Orphan agent_run row preserved when q=""
  const allUsageRes = await admin.listBilling("usage", new URLSearchParams({}));
  assert.ok(allUsageRes.rows.some(r => r.id === orphanRunId && r.email === null), "LEFT JOIN retains orphan usage/run rows");

  const walletRes = await admin.listBilling("wallets", new URLSearchParams({ q: qLowerUser }));
  assert.equal(walletRes.total, 1);
  assert.equal(walletRes.rows[0].email, userEmail);

  const ledgerRes = await admin.listBilling("ledger", new URLSearchParams({ q: qLowerUser }));
  assert.equal(ledgerRes.total, 1);
  assert.equal(ledgerRes.rows[0].email, userEmail);

  const orderRes = await admin.listBilling("orders", new URLSearchParams({ q: qLowerUser }));
  assert.equal(orderRes.total, 1);
  assert.equal(orderRes.rows[0].email, userEmail);

  // Only an explicit agent run identifies a user for a review.
  const reviewRes = await admin.listBilling("reviews", new URLSearchParams({ q: qLowerUser }));
  assert.equal(reviewRes.total, 1);
  assert.equal(reviewRes.rows[0].run_id, runId);
  assert.equal(reviewRes.rows[0].email, userEmail);
  assert.equal(reviewRes.rows[0].user_id, userId);

  // Both a linked payment and a bare order reference remain searchable without assigning an owner.
  const byOrder = await admin.listBilling("reviews", new URLSearchParams({ q: customOrderId }));
  assert.equal(byOrder.total, 2);
  assert.equal(byOrder.rows.length, 2);
  assert.ok(byOrder.rows.every(r => r.email === null && r.user_id === null));
  const byTrade = await admin.listBilling("reviews", new URLSearchParams({ q: `trade-${token}` }));
  assert.equal(byTrade.total, 1);
  assert.equal(byTrade.rows[0].id, `rev-pay-${token}`);

  const auditRes = await admin.listBilling("audit", new URLSearchParams({ q: qLowerAdmin }));
  assert.equal(auditRes.total, 1);
  assert.equal(auditRes.rows[0].actor_email, adminEmail);

  const filterRes = await admin.listBilling("filters", new URLSearchParams({ q: qLowerUser }));
  assert.equal(filterRes.total, 1);
  assert.equal(filterRes.rows[0].email, userEmail);

  // Overview with omitted `to` uses clock_timestamp() and includes freshly inserted records
  const range = admin.billingRange(new URLSearchParams({}));
  assert.equal(range.hasExplicitTo, false);
  const overview = await admin.billingOverview(range.from);
  assert.ok(overview.runs >= 1);
});

async function monthlyFixture() {
  const pool = getDatabasePool();
  const actor = randomUUID();
  const userId = randomUUID();
  await pool.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$2,$3,$4),($5,$6,$7,$8)',
    [actor, "Admin", actor + "@example.test", "admin", userId, "Player", userId + "@example.test", "user"]);
  const input = { action: "monthly", userId, reason: "private verification", idempotencyKey: randomUUID() };
  const grant = (overrides = {}) => admin.adjustBilling(actor, { ...input, ...overrides });
  return { actor, userId, pool, input, grant };
}

test("Monthly grants preserve active credit, use server terms, audit once and hide private information", async () => {
  const { userId, pool, grant, actor, input } = await monthlyFixture();
  await pool.query(`INSERT INTO app.billing_wallet (user_id,paid_points,monthly_points,monthly_expires_at)
    VALUES ($1,7.5,20.25,now()+interval '1 day')`, [userId]);
  for (const invalid of [{ points: 1 }, { durationDays: 365 }, { reason: " " }, { providerOrderId: false }]) {
    await assert.rejects(grant(invalid), admin.BillingAdminError);
  }
  const results = await Promise.all([grant(), grant()]);
  assert.equal(results.filter(r => r.duplicate).length, 1);
  assert.equal(results[0].ledgerId, results[1].ledgerId);
  await assert.rejects(grant({ reason: "changed" }), admin.BillingAdminError);
  const wallet = (await pool.query(`SELECT *,extract(epoch from monthly_expires_at-clock_timestamp()) AS ttl
    FROM app.billing_wallet WHERE user_id=$1`, [userId])).rows[0];
  assert.equal(Number(wallet.paid_points), 7.5);
  assert.equal(Number(wallet.monthly_points), 320.25);
  assert.ok(Math.abs(Number(wallet.ttl) - 30 * 86400) < 15);
  const audit = await pool.query("SELECT * FROM app.billing_admin_audit WHERE target=$1", [userId]);
  assert.equal(audit.rowCount, 1);
  assert.equal(audit.rows[0].actor_id, actor);
  assert.equal(audit.rows[0].reason, input.reason);
  const { listLedger } = await import("./service.ts");
  const rows = await listLedger(userId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "monthly_grant");
  assert.equal(Number(rows[0].pointsDelta), 300);
  for (const privateValue of [actor, input.reason, input.idempotencyKey]) assert.ok(!JSON.stringify(rows).includes(privateValue));
});

test("Monthly grants block unsettled holds, expire old monthly credit and keep permanent points intact", async () => {
  const { pool, userId, grant } = await monthlyFixture();
  await pool.query(`INSERT INTO app.billing_wallet (user_id,paid_points,monthly_points,monthly_expires_at,held_monthly_points)
    VALUES ($1,42,55,now()-interval '1 day',3)`, [userId]);
  await assert.rejects(grant(), admin.BillingAdminError);
  assert.equal((await pool.query("SELECT * FROM app.billing_ledger WHERE user_id=$1", [userId])).rowCount, 0);
  await pool.query("UPDATE app.billing_wallet SET held_monthly_points=0 WHERE user_id=$1", [userId]);
  await grant();
  const rows = await pool.query("SELECT * FROM app.billing_ledger WHERE user_id=$1 ORDER BY points_delta", [userId]);
  assert.deepEqual(rows.rows.map(r => [r.kind, Number(r.points_delta), Number(r.monthly_points_after), Number(r.paid_points_after)]),
    [["monthly_expiry", -55, 0, 42], ["monthly_grant", 300, 300, 42]]);
});

test("Verified payment grants are atomic with review and order, reject wrong owners and repeated fulfillment", async () => {
  const { processAfdianPayment } = await import("./payments.ts");
  const { pool, userId, grant, actor } = await monthlyFixture();
  const providerOrderId = randomUUID();
  const custom = "riic-" + randomUUID().replaceAll("-", "");
  const order = { out_trade_no: providerOrderId, total_amount: "19.90", custom_order_id: custom, status: 2 };
  await pool.query(`INSERT INTO app.billing_order (id,user_id,product_id,amount_fen,points,custom_order_id,idempotency_key)
    VALUES ($1,$2,'monthly_19_9',1990,300,$3,$4)`, [randomUUID(), userId, custom, randomUUID()]);
  const payment = await processAfdianPayment(order, { source: "reconciliation", fulfillAfter: new Date(Date.now() + 60000) });
  const state = async () => (await pool.query(`SELECT p.status AS payment,r.status AS review,o.status AS purchase
    FROM app.billing_payment p JOIN app.billing_review r ON r.id='payment:'||p.id
    JOIN app.billing_order o ON o.custom_order_id=p.custom_order_id WHERE p.id=$1`, [payment.paymentId])).rows[0];
  await assert.rejects(grant({ providerOrderId, userId: actor }), admin.BillingAdminError);
  assert.deepEqual(await state(), { payment: "review", review: "open", purchase: "pending" });
  const attempts = await Promise.allSettled([grant({ providerOrderId }), grant({ providerOrderId, idempotencyKey: randomUUID() })]);
  assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
  assert.deepEqual(await state(), { payment: "fulfilled", review: "resolved", purchase: "paid" });
  assert.equal((await processAfdianPayment(order)).idempotent, true);
  const { listLedger } = await import("./service.ts");
  const rows = await listLedger(userId);
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes(providerOrderId));
});

test("Missing-reference monthly recovery requires successful exact payment and an open review", async () => {
  const { processAfdianPayment } = await import("./payments.ts");
  const { userId, pool, grant } = await monthlyFixture();
  for (const [status, total_amount] of [[2,"5.00"],[1,"19.90"],[2,"19.90"]]) {
    const providerOrderId = randomUUID();
    const order = { out_trade_no: providerOrderId, total_amount, status };
    await processAfdianPayment(order);
    if (status === 2 && total_amount === "19.90") {
      await grant({ providerOrderId });
      assert.equal((await processAfdianPayment(order)).idempotent, true);
    } else {
      await assert.rejects(grant({ providerOrderId }), admin.BillingAdminError);
      assert.equal((await pool.query("SELECT * FROM app.billing_wallet WHERE user_id=$1", [userId])).rowCount, 0);
    }
  }
});

test("Monthly grant rolls back order, payment and expiry when ledger insertion fails", async () => {
  const { processAfdianPayment } = await import("./payments.ts");
  const { pool, userId, grant, input } = await monthlyFixture();
  const providerOrderId = randomUUID();
  const custom = "riic-" + randomUUID().replaceAll("-", "");
  await pool.query(`INSERT INTO app.billing_order (id,user_id,product_id,amount_fen,points,custom_order_id,idempotency_key)
    VALUES ($1,$2,'monthly_19_9',1990,300,$3,$4)`, [randomUUID(), userId, custom, randomUUID()]);
  await processAfdianPayment({ out_trade_no: providerOrderId, total_amount: "19.90", custom_order_id: custom, status: 2 },
    { source: "reconciliation", fulfillAfter: new Date(Date.now() + 60000) });
  await pool.query(`INSERT INTO app.billing_wallet(user_id, monthly_points, monthly_expires_at)
    VALUES ($1,5,now()-interval '1 day')`, [userId]);
  await pool.query(`INSERT INTO app.billing_ledger(id,user_id,kind,points_delta,paid_points_after,monthly_points_after,idempotency_key)
    VALUES ($1,$2,'monthly_grant',5,0,5,$3)`, [randomUUID(), userId, "admin:" + input.idempotencyKey]);
  await assert.rejects(grant({ providerOrderId }), { code: "23505" });
  const result = await pool.query(`SELECT o.status AS purchase,p.status AS payment,r.status AS review,w.monthly_points::int AS balance,
      (SELECT count(*)::int FROM app.billing_ledger WHERE user_id=w.user_id) AS entries,
      (SELECT count(*)::int FROM app.billing_admin_audit WHERE target=w.user_id) AS audits
    FROM app.billing_wallet w JOIN app.billing_order o ON w.user_id=o.user_id
    JOIN app.billing_payment p ON p.custom_order_id=o.custom_order_id JOIN app.billing_review r ON r.id='payment:'||p.id
    WHERE w.user_id=$1`, [userId]);
  assert.deepEqual(result.rows, [{ purchase: "pending", payment: "review", review: "open", balance: 5, entries: 1, audits: 0 }]);
});

test("Billing API checks admin access, rejects client-supplied terms and issues one card", async t => {
  const { pool, userId, input } = await monthlyFixture();
  const { POST } = await import("../../app/api/admin/billing/route.ts");
  const { localTestSession } = await import("@riic/platform-server/auth/local-test-account");
  const prior = process.env.APP_DEPLOYMENT_ENV;
  process.env.APP_DEPLOYMENT_ENV = "local";
  t.after(() => {
    if (prior === undefined) delete process.env.APP_DEPLOYMENT_ENV;
    else process.env.APP_DEPLOYMENT_ENV = prior;
  });
  const request = body => new globalThis.Request("http://localhost/api/admin/billing?section=adjust", {
    method: "POST", headers: { host: "localhost", origin: "http://localhost", cookie: "aic_local_test_account=enabled", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const actor = localTestSession(request(input)).user;
  await pool.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$2,$3,$4)', [actor.id, "Test fixture", randomUUID()+"@example.test", "user"]);
  t.after(async () => { await pool.query('DELETE FROM public."user" WHERE id=$1', [actor.id]); });
  assert.equal((await POST(request(input))).status, 403);
  await pool.query('UPDATE public."user" SET role=$1 WHERE id=$2', ["admin", actor.id]);
  const invalid = await POST(request({ ...input, points: 5000 }));
  assert.equal(invalid.status, 400);
  assert.equal((await pool.query("SELECT * FROM app.billing_wallet WHERE user_id=$1", [userId])).rowCount, 0);
  const response = await POST(request(input));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.monthlyPoints, 300);
  const balance = await pool.query("SELECT monthly_points FROM app.billing_wallet WHERE user_id=$1", [userId]);
  assert.equal(Number(balance.rows[0].monthly_points), 300);
});

test("A monthly grant waiting on a wallet lock cannot revive points that expired while waiting", async () => {
  const { pool, userId, grant } = await monthlyFixture();
  await pool.query(`INSERT INTO app.billing_wallet(user_id,monthly_points,monthly_expires_at)
    VALUES ($1,9,clock_timestamp()+interval '1 second')`, [userId]);
  const blocker = await pool.connect();
  let pending;
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT user_id FROM app.billing_wallet WHERE user_id=$1 FOR UPDATE", [userId]);
    pending = grant();
    let blocked = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const result = await blocker.query(`SELECT pg_backend_pid() = ANY(pg_blocking_pids(pid)) AS waiting
        FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`);
      if (result.rows.some(row => row.waiting)) { blocked = true; break; }
      await blocker.query("SELECT pg_sleep(0.01)");
    }
    assert.ok(blocked);
    await blocker.query(`SELECT pg_sleep(greatest(0,extract(epoch from monthly_expires_at-clock_timestamp()))+0.02)
      FROM app.billing_wallet WHERE user_id=$1`, [userId]);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  assert.equal((await pending).expiredPoints, 9);
  const wallet = await pool.query("SELECT monthly_points FROM app.billing_wallet WHERE user_id=$1", [userId]);
  assert.equal(Number(wallet.rows[0].monthly_points), 300);
});
