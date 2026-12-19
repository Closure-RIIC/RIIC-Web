import "@tanstack/react-start/server-only";
import { Decimal } from "decimal.js";
import type { PoolClient } from "pg";
import { getDatabasePool } from "@riic/platform-server/db";
import { agentSessionId, billingTransaction, lockRun } from "./agent-accounting.ts";
import { applyAgentSettlement, type Run } from "./agent-settlement.ts";
import { findModelRate, modelBudgetRoutes, priceModelCall, tokenPoints } from "./rate-policy.ts";
import { sumPoints, validPoints } from "./points.ts";

type Retry = "receipt" | "balance";

// A request ID alone is not unique. Recheck both directions after import,
// including other receipts that may not have been linked in this batch.
async function verifyReceipt(client: PoolClient, run: Run, mode: Retry) {
  // A previously linked record can be corrected long after its first import.
  // Lock these rows through the debit even when the stream supplied the price.
  const { rows: linked } = await client.query(`SELECT g.call_id, g.details->'status' AS status, g.details ? 'conflicting' AS conflict
    FROM app.agent_model_call c JOIN app.agent_gateway_usage g ON g.call_id=c.id
    WHERE c.run_id=$1 AND c.status='measured' AND g.details->>'responseId'=c.gateway_request_id
    ORDER BY g.id FOR UPDATE OF g`, [run.id]);
  if (linked.some(row => row.conflict || row.status !== 200) || new Set(linked.map(row => row.call_id)).size !== linked.length) return false;
  const { rows: calls } = await client.query(`SELECT * FROM app.agent_model_call
    WHERE run_id=$1 AND (details ? 'awaitReceipt' OR details ? 'receiptId') FOR UPDATE`, [run.id]);
  // A bill priced directly from the stream has no late receipt to restore.
  if (!calls.length && mode === "balance") return true;
  const call = calls[0];
  if (calls.length !== 1 || !call.gateway_request_id || call.rate_version !== run.rate_version) return false;
  const session = agentSessionId(run.user_id, run.conversation_id);
  const { rows } = await client.query(`SELECT g.id,g.call_id,g.details,
      g.created_at BETWEEN $5::timestamptz - interval '1 minute' AND $6::timestamptz + interval '1 minute' AS timely
    FROM app.agent_gateway_usage g
    WHERE g.session_id=$1 AND g.provider=$2 AND g.model=$3 AND g.details->>'responseId'=$4
      AND NOT EXISTS (SELECT 1 FROM app.agent_model_call c JOIN app.agent_run r ON r.id=c.run_id
        WHERE c.provider=$2 AND c.model=$3 AND c.gateway_request_id=$4
          AND r.user_id=$7 AND r.conversation_id=$8 AND c.id<>$9)
    LIMIT 2 FOR UPDATE`, [session, call.provider, call.model, call.gateway_request_id, call.created_at, call.finished_at,
    run.user_id, run.conversation_id, call.id]);
  const receipt = rows[0];
  if (rows.length !== 1 || receipt.call_id !== call.id || !receipt.timely || receipt.details.status !== 200 || receipt.details.conflicting) return false;
  const { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens } = receipt.details;
  if (!inputTokens || !outputTokens || cacheWriteTokens == null
    || (call.input_tokens != null && inputTokens !== call.input_tokens)
    || (call.output_tokens != null && outputTokens !== call.output_tokens)
    || (call.cached_input_tokens != null && cachedInputTokens !== call.cached_input_tokens)
    || (call.cache_write_tokens != null && cacheWriteTokens !== call.cache_write_tokens)) return false;

  if (mode === "balance") return call.status === "measured" && call.details.receiptId === receipt.id;
  if (!call.details.awaitReceipt || !["missing", "unknown_model_or_usage"].includes(call.status)) return false;
  const budget = call.details.budget;
  let cost: ReturnType<typeof priceModelCall>;
  try {
    if (!modelBudgetRoutes(budget).some(r => r.provider === call.provider && r.model === call.model)) return false;
    // An omitted zero in the gateway ledger cannot substantiate an independently priced write.
    if (findModelRate(run.policy, call.provider, call.model).cacheWrite !== undefined && !receipt.details.writeReported) return false;
    // Always use the original rate version, time and inclusive input, not
    // the gateway's currency amount or the currently published policy.
    cost = priceModelCall(run.policy, call.provider, call.model, { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens }, call.created_at);
    if (!validPoints(tokenPoints(run.policy, [cost.chargedRmb])) || new Decimal(cost.upstreamRmb).gte("1e12")) return false;
  } catch { return false; }
  const budgetExceeded = inputTokens > budget.inputTokens || outputTokens > budget.maxOutputTokens;
  await client.query(`UPDATE app.agent_model_call SET status='measured', input_tokens=$2,output_tokens=$3,cached_input_tokens=$4,
    cache_write_tokens=$5,upstream_rmb=$6,charged_rmb=$7,details=(details-'awaitReceipt') || $8::jsonb WHERE id=$1`,
  [call.id, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, cost.upstreamRmb, cost.chargedRmb,
    JSON.stringify({ receiptId: receipt.id, budgetExceeded })]);
  await client.query(`UPDATE app.billing_review SET status='resolved',resolved_at=now(),resolution=$3,
      evidence=evidence || jsonb_build_object('verifiedReceiptId',$4::text)
    WHERE run_id=$1 AND status='open' AND id=ANY($2::text[])`, [run.id, [`call:${call.id}`, `gateway:${receipt.id}`],
    JSON.stringify({ resolution: "verified_receipt", receiptId: receipt.id }), receipt.id]);
  return true;
}

async function retryCharge(client: PoolClient, id: string, mode: Retry) {
  const { run, wallet } = await lockRun(client, id);
  if (run.settlement !== "needs_review" || !["completed", "failed"].includes(run.state) || !run.delivered || run.held_paid || run.held_monthly) return;
  const { rows: reviews } = await client.query(`SELECT b.id,b.status,b.kind,b.evidence,c.status AS call_status
    FROM app.billing_review b LEFT JOIN app.agent_model_call c ON c.id=b.evidence->>'callId' AND c.run_id=b.run_id
    WHERE b.run_id=$1 ORDER BY b.id FOR UPDATE OF b`, [id]);
  const review = reviews.find(row => row.id === `run:${id}`);
  if (review?.status !== "open" || review.evidence.retry !== mode) return;
  // Never resume from an operator's decision, a refund or a conflict with a measured step.
  const manual = reviews.some(row => row.kind !== "route_trace_missing" && (row.status !== "open"
    ? !row.evidence?.verifiedReceiptId : row.kind === "gateway_usage_mismatch" && row.call_status === "measured"));
  const { rows: [bill] } = await client.query(`SELECT u.metadata FROM app.agent_usage u
    WHERE u.id=$1 AND u.run_id=$1 AND u.user_id=$2 AND u.status='completed_unsettled' AND u.points=$3
    AND NOT EXISTS (SELECT 1 FROM app.billing_ledger l JOIN app.billing_ledger refund ON refund.reference_id=l.id
      WHERE l.idempotency_key=$4 AND refund.kind='admin_refund')
    FOR UPDATE`, [id, run.user_id, run.charged_points, `agent_run:settle:${id}`]);
  const prior = bill?.metadata?.settlement;
  if (manual || prior?.billingVersion !== 6 || prior.retry !== mode || prior.rateVersion !== run.rate_version
    || !validPoints(prior.paidPoints) || !validPoints(prior.monthlyPoints) || !validPoints(prior.reservedPoints)
    || prior.settledPoints !== run.charged_points || sumPoints(prior.paidPoints, prior.monthlyPoints) !== run.charged_points
    || (mode === "balance" && (!validPoints(prior.unsettledPoints) || prior.unsettledPoints <= 0
      || sumPoints(run.charged_points, prior.unsettledPoints) !== prior.duePoints))
    || !await verifyReceipt(client, run, mode)) {
    await client.query(`UPDATE app.billing_review SET evidence=(evidence-'retry') || '{"automaticSettlementBlocked":true}'::jsonb
      WHERE id=$1 AND status='open'`, [review.id]);
    return;
  }
  return applyAgentSettlement(client, run, wallet, run.state, prior);
}

// Select work without taking review locks ahead of the wallet. A second worker
// must recheck the terminal state inside the same transaction as the debit.
export async function reconcileAgentCharges(mode: Retry) {
  const { rows } = await getDatabasePool().query(`SELECT r.id FROM app.agent_run r
    JOIN app.billing_review b ON b.id='run:'||r.id AND b.status='open' AND b.evidence->>'retry'=$1
    JOIN app.billing_wallet w ON w.user_id=r.user_id
    WHERE r.settlement='needs_review' AND r.delivered AND r.state IN ('completed','failed')
      AND CASE WHEN $1='balance' THEN w.paid_points-w.held_paid_points >= (b.evidence->>'unsettledPoints')::numeric
      ELSE EXISTS (SELECT 1 FROM app.agent_model_call c JOIN app.agent_gateway_usage g ON g.call_id=c.id
        WHERE c.run_id=r.id AND c.details->>'awaitReceipt'='true' AND g.details ? 'responseId') END
    ORDER BY r.heartbeat_at,r.id LIMIT 50`, [mode]);
  let charged = 0;
  for (const { id } of rows) {
    const debit = await billingTransaction(client => retryCharge(client, id, mode));
    if (debit) charged++;
  }
  return charged;
}
