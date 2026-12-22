import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { register, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(id, ctx, next) {
  return id === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(id, ctx);
} });
const database = process.env.AUTH_INTEGRATION_DATABASE_URL;
if (!database || !new URL(database).pathname.endsWith("_test")) throw Error("Isolated *_test database required");
process.env.DATABASE_URL = database;
const { getDatabasePool } = await import("@riic/platform-server/db");
const { defaultRatePolicy } = await import("../billing/rate-policy.ts");
const { activeAgentPolicies, agentSessionId, beginAgentRun, beginModelCall, finishModelCall, markRunDelivered,
  settleAgentRun } = await import("../billing/agent-accounting.ts");
const { maintainAgentGateway, recordGatewayMaintenanceFailure, gatewayUsageIdentity } = await import("./gateway-maintenance.ts");

test("gateway reconciliation paginates, verifies the full identity and records discrepancies once", async t => {
  const pool = getDatabasePool();
  const userId = randomUUID();
  const thread = randomUUID();
  const rateFixture = "gateway-test:" + randomUUID();
  const session = agentSessionId(userId, thread);
  const policyDir = await mkdtemp(path.join(tmpdir(), "riic-usage-"));
  const requests = [];
  let pages = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const offset = Number(url.searchParams.get("offset"));
    requests.push(offset);
    const page = pages[offset];
    response.writeHead(page ? 200 : 503, { "content-type": "application/json" });
    response.end(JSON.stringify(page ?? { error: "unavailable" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const previous = (await pool.query("SELECT * FROM app.agent_gateway_status WHERE id='gateway'")).rows[0];
  const ids = [];
  t.after(async () => {
    server.close();
    await rm(policyDir, { recursive: true, force: true });
    await pool.query("DELETE FROM app.agent_gateway_usage WHERE id=ANY($1::text[])", [ids]);
    await pool.query('DELETE FROM public."user" WHERE id=$1', [userId]);
    await pool.query("DELETE FROM app.agent_policy_version WHERE id=$1 AND kind='rates'", [rateFixture]);
    await pool.query("DELETE FROM app.agent_gateway_status WHERE id='gateway'");
    if (previous) await pool.query("INSERT INTO app.agent_gateway_status(id,status,filter_version,details,updated_at) VALUES ($1,$2,$3,$4,$5)",
      [previous.id, previous.status, previous.filter_version, previous.details, previous.updated_at]);
    await pool.end();
  });
  Object.assign(process.env, {
    AGENT_GATEWAY_ENABLED: "1", AGENT_GATEWAY_URL: "http://127.0.0.1:" + server.address().port + "/v1",
    AGENT_GATEWAY_KEY: "test-only", AGENT_GATEWAY_POLICY_DIR: policyDir,
  });
  await pool.query("DELETE FROM app.agent_gateway_status WHERE id='gateway'");
  await pool.query('INSERT INTO public."user" (id,name,email) VALUES ($1,$1,$2)', [userId, userId + "@example.test"]);
  await pool.query("INSERT INTO app.billing_wallet (user_id,paid_points) VALUES ($1,50)", [userId]);
  // A fresh database has no published prices. Keep any existing rate policy intact.
  await pool.query(`INSERT INTO app.agent_policy_version (id,kind,version,status,payload,published_at)
    SELECT $1,'rates',coalesce(max(version),0)+1,'active',$2,now()
    FROM app.agent_policy_version WHERE kind='rates' HAVING count(*) FILTER (WHERE status='active')=0`,
    [rateFixture, JSON.stringify(defaultRatePolicy("1.2"))]);
  const { rates, filter } = await activeAgentPolicies();
  const start = async (conversationId, gatewayRequestId, missing = false) => {
    const run = await beginAgentRun({ userId, conversationId, idempotencyKey: randomUUID(), requestHash: "probe", rates, filterVersion: filter.id });
    const call = await beginModelCall(run, 0, 2000, 2048);
    await finishModelCall({ id: call.id, provider: "riic-deepseek", model: "deepseek-v4.1-flash", gatewayRequestId,
      usage: missing ? undefined : { inputTokens: 10, cachedInputTokens: 3, cacheWriteTokens: 2, outputTokens: 2 } });
    await markRunDelivered(run);
    await settleAgentRun(run, "completed");
    return { id: call.id, run };
  };
  const responseId = randomUUID();
  const target = await start(thread, responseId);
  await start(randomUUID(), responseId);
  const duplicate = randomUUID();
  await start(thread, duplicate);
  await start(thread, duplicate);
  const balance = async () => (await pool.query("SELECT paid_points,held_paid_points FROM app.billing_wallet WHERE user_id=$1", [userId])).rows[0];
  const before = await balance();
  const row = { t: new Date().toISOString(), route_id: 1, session, provider: "riic-deepseek", model: "deepseek-v4.1-flash",
    response_id: responseId, in: 5, cache_read: 3, cache_write: 2, out: 3, status: 200, prompt: "must not be saved" };
  const ambiguous = { ...row, route_id: 2, response_id: duplicate };
  const wrong = { ...row, route_id: 3, session: agentSessionId(randomUUID(), thread) };
  ids.push(...[row, ambiguous, wrong].map(gatewayUsageIdentity));
  // No total on the first page. Identical rows are intentional, including
  // duplicates within the page and across the cursor boundary.
  pages[0] = { rows: Array(200).fill(ambiguous) };
  pages[200] = { rows: [ambiguous, wrong, row] };
  assert.equal((await maintainAgentGateway()).imported, 3);
  assert.deepEqual(requests, [0, 200]);
  const select = async id => (await pool.query("SELECT call_id,details FROM app.agent_gateway_usage WHERE id=$1", [id])).rows[0];
  const saved = await select(ids[0]);
  assert.equal(saved.call_id, target.id);
  assert.ok(!JSON.stringify(saved.details).includes("must not be saved"));
  assert.equal((await select(ids[1])).call_id, null);
  assert.equal((await select(ids[2])).call_id, null);
  assert.equal((await maintainAgentGateway()).imported, 0);
  const reviews = await pool.query("SELECT run_id,evidence FROM app.billing_review WHERE id=$1", ["gateway:" + ids[0]]);
  assert.deepEqual(reviews.rows, [{ run_id: target.run, evidence: { gatewayUsageId: ids[0], callId: target.id } }]);
  assert.deepEqual(await balance(), before);

  // Historical calls without a pinned route remain review-only.
  const late = { ...row, route_id: 4, response_id: randomUUID() };
  const missing = await start(thread, late.response_id, true);
  ids.push(gatewayUsageIdentity(late));
  pages = [{ rows: [late] }];
  assert.equal((await maintainAgentGateway()).imported, 1);
  assert.equal((await maintainAgentGateway()).imported, 0);
  assert.equal((await select(ids.at(-1))).call_id, missing.id);
  assert.equal((await pool.query("SELECT settlement FROM app.agent_run WHERE id=$1", [missing.run])).rows[0].settlement, "needs_review");
  assert.deepEqual(await balance(), before);

  // Only a unique successful gateway receipt may complete a new, delivered bill.
  const makeMissing = async (responseId, error = "missing_usage", state = "completed", multi = false) => {
    const run = await beginAgentRun({ userId, conversationId: thread, idempotencyKey: randomUUID(), requestHash: "late", rates, filterVersion: filter.id });
    const route = { provider: row.provider, model: row.model };
    const budget = { ...route, inputTokens: 1000, maxOutputTokens: 100 };
    if (multi) {
      const first = await beginModelCall(run, 0, budget);
      await finishModelCall({ id: first.id, ...route, gatewayRequestId: randomUUID(),
        usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } });
    }
    const call = await beginModelCall(run, multi ? 1 : 0, budget);
    await finishModelCall({ id: call.id, ...route, error, gatewayRequestId: responseId, source: "gateway" });
    if (state !== "cancelled") await markRunDelivered(run);
    await settleAgentRun(run, state);
    return run;
  };
  const receipt = (overrides = {}) => ({ ...row, t: new Date().toISOString(), response_id: randomUUID(), in: 900, out: 100, ...overrides });
  const good = receipt(), double = receipt(), bad = receipt({ status: 502 }), cancelled = receipt(), conflict = receipt();
  const inconsistent = receipt(), crossPage = receipt();
  const recovered = await makeMissing(good.response_id);
  const untouched = [await makeMissing(double.response_id), await makeMissing(bad.response_id),
    await makeMissing(cancelled.response_id, "missing_usage", "cancelled"), await makeMissing(conflict.response_id, "inconsistent_token_usage"),
    await makeMissing(inconsistent.response_id), await makeMissing(crossPage.response_id)];
  const batch = [good, double, { ...double, route_id: 222, in: 901 }, bad, cancelled, conflict,
    inconsistent, { ...inconsistent, out: 101 }, crossPage];
  ids.push(...batch.map(gatewayUsageIdentity));
  pages = [{ rows: batch, total: batch.length + 1 }];
  pages[batch.length] = { rows: [{ ...crossPage, in: 902 }], total: batch.length + 1 };
  await Promise.all([maintainAgentGateway(), maintainAgentGateway()]);
  await maintainAgentGateway();
  const { rows: [fixed] } = await pool.query(`SELECT r.settlement, r.charged_points::float8 AS paid, u.status, u.input_tokens, u.output_tokens,
    (SELECT count(*)::int FROM app.billing_review WHERE run_id=r.id AND status='open') AS reviews
    FROM app.agent_run r JOIN app.agent_usage u ON u.run_id=r.id WHERE r.id=$1`, [recovered]);
  assert.equal(fixed.settlement, "settled");
  assert.ok(fixed.paid > 0);
  assert.deepEqual([fixed.status, fixed.input_tokens, fixed.output_tokens, fixed.reviews], ["completed", 905, 100, 0]);
  const entries = await pool.query("SELECT reference_id,points_delta::float8 AS delta FROM app.billing_ledger WHERE reference_id=ANY($1::text[])", [[recovered, ...untouched]]);
  assert.deepEqual(entries.rows, [{ reference_id: recovered, delta: -fixed.paid }]);
  assert.equal(Number((await balance()).paid_points), Number((Number(before.paid_points) - fixed.paid).toFixed(4)));

  // The first step has already been paid. A late receipt fills only the
  // missing step. A subsequent correction must stop an automatic debit.
  const { reconcileAgentCharges } = await import("../billing/agent-reconciliation.ts");
  const delayed = receipt({ in: 1600 }), revised = receipt({ in: 1700 });
  const partial = await makeMissing(delayed.response_id, "missing_usage", "completed", true);
  const disputed = await makeMissing(revised.response_id);
  const prior = Number((await pool.query("SELECT charged_points FROM app.agent_run WHERE id=$1", [partial])).rows[0].charged_points);
  assert.ok(prior > 0);
  await pool.query("UPDATE app.billing_wallet SET paid_points=0 WHERE user_id=$1", [userId]);
  ids.push(gatewayUsageIdentity(delayed), gatewayUsageIdentity(revised));
  pages = [{ rows: [delayed, revised] }];
  await maintainAgentGateway();
  const pending = (await pool.query("SELECT metadata->'settlement' AS info FROM app.agent_usage WHERE id=$1", [partial])).rows[0].info;
  assert.deepEqual([pending.retry, pending.settledPoints], ["balance", prior]);
  assert.ok(pending.unsettledPoints > 0);
  // The gateway stores failed routing attempts next to the actual receipt.
  // They provide diagnostics only, so they must not block a valid top-up.
  const trace = "route:" + randomUUID() + ":0";
  ids.push(trace);
  await pool.query(`INSERT INTO app.agent_gateway_usage (id,call_id,details)
    SELECT $1,id,'{"kind":"route_attempt","status":502}'::jsonb FROM app.agent_model_call
    WHERE run_id=$2 AND gateway_request_id=$3`, [trace, partial, delayed.response_id]);
  pages = [{ rows: [{ ...revised, in: 1800 }] }];
  await maintainAgentGateway();
  await pool.query("UPDATE app.billing_wallet SET paid_points=1 WHERE user_id=$1", [userId]);
  assert.equal(await reconcileAgentCharges("balance"), 1);
  assert.equal(await reconcileAgentCharges("balance"), 0);
  const deltas = (await pool.query("SELECT points_delta::float8 AS delta FROM app.billing_ledger WHERE reference_id=ANY($1::text[]) ORDER BY created_at",
    [[partial, disputed]])).rows.map(row => row.delta);
  assert.deepEqual(deltas, [-prior, -pending.unsettledPoints]);
  assert.equal((await pool.query("SELECT status FROM app.agent_usage WHERE id=$1", [partial])).rows[0].status, "completed");

  // A post-import correction must also stop a pending stream-priced overrun.
  const streamed = receipt({ in: 3600, cache_read: 0, cache_write: 0 });
  ids.push(gatewayUsageIdentity(streamed));
  const run = await beginAgentRun({ userId, conversationId: thread, idempotencyKey: randomUUID(), requestHash: "stream", rates, filterVersion: filter.id });
  const route = { provider: streamed.provider, model: streamed.model };
  const call = await beginModelCall(run, 0, { ...route, inputTokens: 1000, maxOutputTokens: 100 });
  await pool.query("UPDATE app.billing_wallet SET paid_points=held_paid_points WHERE user_id=$1", [userId]);
  await finishModelCall({ id: call.id, ...route, gatewayRequestId: streamed.response_id, source: "gateway",
    usage: { inputTokens: 3600, outputTokens: 100, cachedInputTokens: 0, reportedTotalTokens: 3700 } });
  await markRunDelivered(run);
  await settleAgentRun(run, "completed");
  pages = [{ rows: [streamed] }];
  await maintainAgentGateway();
  const review = async () => (await pool.query("SELECT evidence FROM app.billing_review WHERE id=$1", ["run:" + run])).rows[0].evidence;
  assert.equal((await review()).retry, "balance");
  pages = [{ rows: [{ ...streamed, in: 3700 }] }];
  await maintainAgentGateway();
  await pool.query("UPDATE app.billing_wallet SET paid_points=1 WHERE user_id=$1", [userId]);
  assert.equal(await reconcileAgentCharges("balance"), 0, "a corrected stream receipt requires manual review");
  assert.equal((await review()).automaticSettlementBlocked, true);
  assert.equal(Number((await balance()).paid_points), 1);

  // A failed maintenance pass must not erase the cursor saved by the last good pass.
  await pool.query("UPDATE app.agent_gateway_status SET details='{\"nextOffset\":600}' WHERE id='gateway'");
  requests.length = 0;
  pages = [{ rows: Array(200).fill(ambiguous), total: 800 }];
  await assert.rejects(maintainAgentGateway(), /503/);
  await recordGatewayMaintenanceFailure();
  const status = (await pool.query("SELECT status,details FROM app.agent_gateway_status WHERE id='gateway'")).rows[0];
  assert.equal(status.status, "degraded");
  assert.equal(status.details.nextOffset, 600);
  pages[400] = { rows: [row], total: 401 };
  assert.equal((await maintainAgentGateway()).imported, 0);
  assert.deepEqual(requests, [0, 400, 0, 400]);
});
