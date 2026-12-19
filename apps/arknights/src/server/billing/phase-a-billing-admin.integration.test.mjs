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
const { AGENT_MAX_OUTPUT_TOKENS } = await import("@riic/agent-core/gateway/execution-limits");
const { budgetPoints, defaultRatePolicy } = await import("./rate-policy.ts");
const route = { provider: "riic-deepseek", model: "deepseek-v4.1-flash" };
// Isolated snapshots keep this test independent of the admin publication suite.
const phasePolicies = () => ({
  rates: { id: "phase-a-rates", policy: defaultRatePolicy("1.2") },
  filter: { id: "phase-a-filter" },
});
const { getWallet } = await import("./service.ts");

test.after(async () => {
  await getDatabasePool().end();
});

test("Phase A accounting: budgeted continuation lock, undelivered 0-charge, late tool lock, and DB clock_timestamp expiry", async () => {
  const pool = getDatabasePool();
  const userId = `phase-a-user-${randomUUID()}`;
  await pool.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$2,$3,$4)', [userId, "Tester", `${userId}@example.test`, "user"]);
  await pool.query("INSERT INTO app.billing_wallet (user_id,paid_points) VALUES ($1,20)", [userId]);

  const policies = phasePolicies();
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
  const call0 = await accounting.beginModelCall(run1, 0, { ...route, inputTokens: 10_000, maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS }, { continuation: false });
  assert.equal(call0.outputTokenOverride, undefined);
  await accounting.finishModelCall({
    id: call0.id,
    provider: "riic-deepseek",
    model: "deepseek-v4.1-flash",
    usage: { inputTokens: 8_000, outputTokens: 20_000, cachedInputTokens: 0 },
  });

  // First continuation locks continuationLimitPoints = spent + budget(call1)
  const call1 = await accounting.beginModelCall(run1, 1, { ...route, inputTokens: 15_000, maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS }, { continuation: true });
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
  const call2 = await accounting.beginModelCall(run1, 2, { ...route, inputTokens: 15_000, maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS }, { continuation: true });
  assert.ok(call2.outputTokenOverride !== undefined && call2.outputTokenOverride < AGENT_MAX_OUTPUT_TOKENS);
  await accounting.finishModelCall({
    id: call2.id,
    provider: "riic-deepseek",
    model: "deepseek-v4.1-flash",
    usage: { inputTokens: 15_000, outputTokens: call2.outputTokenOverride, cachedInputTokens: 0 },
  });

  // Third continuation has zero/insufficient remaining continuation budget -> continuation_budget error
  await assert.rejects(
    accounting.beginModelCall(run1, 3, { ...route, inputTokens: 15_000, maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS }, { continuation: true }),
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
  const callEmpty = await accounting.beginModelCall(run2, 0, { ...route, inputTokens: 10_000, maxOutputTokens: 2048 }, { continuation: false });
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
    accounting.beginModelCall(runExp, 0, { ...route, inputTokens: 10_000, maxOutputTokens: 2048 }, { continuation: false }),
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
  const callOver = await accounting.beginModelCall(runOver, 0, { ...route, inputTokens: 10_000, maxOutputTokens: 100 }, { continuation: false });
  assert.ok(budgetPoints(policies.rates.policy, { ...route, inputTokens: 10_000, maxOutputTokens: 100 }) > 0);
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

  const policies = phasePolicies();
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
