import "@tanstack/react-start/server-only";
import { randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import type { PoolClient } from "pg";
import { tokenPoints, type RatePolicy } from "./rate-policy.ts";
import { sumPoints, validPoints } from "./points.ts";

export type Run = {
  id: string; user_id: string; conversation_id: string; planning_session_id: string | null; state: string; settlement: string;
  policy: RatePolicy; held_paid: number; held_monthly: number; charged_points: number; tool_points: number;
  rate_version: string; delivered: boolean; monthly_expires_at: Date | null; monthly_expired: boolean;
};
export type Wallet = {
  user_id: string; paid_points: number; monthly_points: number; held_paid_points: number; held_monthly_points: number;
  monthly_expires_at: Date | null; monthly_expired: boolean;
};
type PriorSettlement = { paidPoints: number; monthlyPoints: number; reservedPoints: number };
type ModelCall = {
  status: string; input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null;
  cache_write_tokens: number | null; charged_rmb: string | null; upstream_rmb: string | null;
  details: { lengthLimited?: boolean; awaitReceipt?: boolean; receiptId?: string; budgetExceeded?: boolean; exceedsReservation?: boolean;
    planLimitPoints?: number; continuationLimitPoints?: number } | null;
};

export function freeMonthlyPoints(wallet: Wallet) {
  return wallet.monthly_expires_at && !wallet.monthly_expired
    ? Math.max(0, sumPoints(wallet.monthly_points, -wallet.held_monthly_points)) : 0;
}

// Keep the original hold intact until delivery. Extra funds are taken only
// when the entire difference is available, never from another run's hold.
function allocate(run: Run, wallet: Wallet, due: number, ceiling: number, canSupplement: boolean) {
  const outstanding = sumPoints(due, -run.charged_points);
  if (outstanding < 0 || wallet.held_paid_points < run.held_paid || wallet.held_monthly_points < run.held_monthly) {
    throw new Error("Invalid outstanding balance or reservation");
  }
  const reserved = Math.min(outstanding, ceiling, sumPoints(run.held_paid, run.held_monthly));
  const monthly = Math.min(reserved, run.held_monthly);
  const difference = sumPoints(outstanding, -reserved);
  const available = sumPoints(wallet.paid_points, -wallet.held_paid_points);
  const supplement = canSupplement && difference <= available ? difference : 0;
  const paid = sumPoints(reserved, -monthly, supplement);
  const expiredRelease = run.monthly_expired ? Math.max(0, sumPoints(run.held_monthly, -monthly)) : 0;
  const nextPaid = sumPoints(wallet.paid_points, -paid);
  const nextMonthly = sumPoints(wallet.monthly_points, -monthly, -expiredRelease);
  if (nextPaid < sumPoints(wallet.held_paid_points, -run.held_paid) || nextMonthly < sumPoints(wallet.held_monthly_points, -run.held_monthly)) {
    throw new Error("Wallet reservation invariant failed");
  }
  const monthlyExpiresAt = run.monthly_expires_at;
  return { paid, monthly, monthlyExpiresAt, expiredRelease, nextPaid, nextMonthly, debit: sumPoints(monthly, paid) };
}

// The caller holds the wallet and run locks in that order. A retry updates the
// existing usage row, never the first debit or the original delivery timestamp.
export async function applyAgentSettlement(client: PoolClient, run: Run, wallet: Wallet, state: string, prior?: PriorSettlement) {
  const id = run.id;
  const { rows: calls } = await client.query<ModelCall>("SELECT * FROM app.agent_model_call WHERE run_id=$1 ORDER BY step", [id]);
  const missing = calls.filter(call => !["measured", "waived"].includes(call.status));
  const incomplete = missing.length > 0;
  const tokenFields = ["input_tokens", "output_tokens", "cached_input_tokens"] as const;
  const tokenTotals = Object.fromEntries(tokenFields.map(field => [field, calls.reduce((total, call) => total + Number(call[field] ?? 0), 0)]));
  const overflowFields = tokenFields.filter(field => !Number.isSafeInteger(tokenTotals[field]) || tokenTotals[field] < 0 || tokenTotals[field] > 2_147_483_647);
  const unknownUsage = overflowFields.length > 0 || calls.some(call => tokenFields.some(field => call[field] === null));
  const cacheWriteTotal = calls.reduce((total, call) => total + Number(call.cache_write_tokens ?? 0), 0);
  // Missing write details are independent of the historical input/read/output measurements.
  const cacheWriteTokens = calls.some(call => call.cache_write_tokens == null) || !Number.isSafeInteger(cacheWriteTotal) || cacheWriteTotal > 2_147_483_647 ? null : cacheWriteTotal;
  const unknownCost = calls.some(call => call.upstream_rmb === null);
  // Upstream usage is retained even when no answer or successful tool was delivered.
  const amounts = run.delivered ? calls.filter(call => call.status === "measured").map(call => String(call.charged_rmb)) : [];
  const due = sumPoints(tokenPoints(run.policy, amounts), run.tool_points);
  const held = sumPoints(run.held_paid, run.held_monthly);
  const reservedPoints = prior?.reservedPoints ?? held;
  // Estimates can be exceeded. Explicit plan and continuation limits cannot.
  const ceiling = Math.min(...calls.flatMap(call =>
    [call.details?.planLimitPoints, call.details?.continuationLimitPoints].filter(validPoints)));
  // A continuation refused at the budget boundary marks the message incomplete,
  // even though its last segment was delivered and returned a final receipt.
  const stoppedAtLimit = state === "failed" && calls.at(-1)?.details?.lengthLimited === true;
  const eligible = run.delivered && (state === "completed" || stoppedAtLimit) && !overflowFields.length && validPoints(due);
  const verifiedExcess = calls.some(call => call.details?.receiptId || (call.details?.exceedsReservation && call.details.budgetExceeded));
  const canSupplement = eligible && verifiedExcess && !incomplete && due <= ceiling;
  const { paid, monthly, monthlyExpiresAt, expiredRelease, nextPaid, nextMonthly, debit } = allocate(run, wallet, due, ceiling, canSupplement);
  const charged = sumPoints(run.charged_points, debit);
  const unknownDue = run.delivered && incomplete;
  const outstanding = sumPoints(due, -charged);
  const needsReview = incomplete || outstanding > 0 || overflowFields.length > 0;
  const awaiting = eligible && missing.length === 1 && missing[0].details?.awaitReceipt;
  const retry = awaiting ? "receipt" : canSupplement && outstanding > 0 ? "balance" : null;
  const metadata = {
    billingVersion: 6, rateVersion: run.rate_version, state, reservedPoints, retry,
    paidPoints: sumPoints(prior?.paidPoints ?? 0, paid), monthlyPoints: sumPoints(prior?.monthlyPoints ?? 0, monthly),
    monthlyExpiresAt, tokenPoints: Math.max(0, sumPoints(charged, -run.tool_points)), toolPoints: run.tool_points,
    duePoints: unknownDue ? null : due, unsettledPoints: unknownDue ? null : outstanding,
    ...(unknownDue ? { verifiedPoints: due } : {}),
    ...(overflowFields.length ? { usageOverflowFields: overflowFields } : {}),
  };

  if (!prior || debit) {
    await client.query(`UPDATE app.billing_wallet SET paid_points=$2,monthly_points=$3,
      monthly_expires_at=CASE WHEN $3::numeric=0 AND monthly_expires_at IS NOT NULL AND monthly_expires_at<=now() THEN NULL ELSE monthly_expires_at END,
      held_paid_points=held_paid_points-$4,held_monthly_points=held_monthly_points-$5,updated_at=now() WHERE user_id=$1`,
    [run.user_id, nextPaid, nextMonthly, run.held_paid, run.held_monthly]);
  }
  let ledgerId: string | undefined;
  if (debit) {
    ledgerId = randomUUID();
    // Refunds use this entry's exact paid/monthly split, never the cumulative one.
    const entry = prior ? { ...metadata, paidPoints: paid, monthlyPoints: monthly, toolPoints: 0, tokenPoints: debit } : metadata;
    await client.query(`INSERT INTO app.billing_ledger (id,user_id,kind,points_delta,paid_points_after,monthly_points_after,reference_type,reference_id,idempotency_key,metadata)
      VALUES ($1,$2,$3,$4,$5,$6,'agent_run',$7,$8,$9)`, [ledgerId, run.user_id, prior ? "token_settlement" : "agent_settlement",
      -debit, nextPaid, sumPoints(nextMonthly, expiredRelease), id, `agent_run:${prior ? "reconcile" : "settle"}:${id}`, JSON.stringify(entry)]);
  }
  if (expiredRelease) await client.query(`INSERT INTO app.billing_ledger (id,user_id,kind,points_delta,paid_points_after,monthly_points_after,reference_type,reference_id,idempotency_key)
    VALUES ($1,$2,'monthly_expiry',$3,$4,$5,'agent_run',$6,$7)`, [randomUUID(), run.user_id, -expiredRelease, nextPaid, nextMonthly, id, `agent_run:expiry:${id}`]);

  const upstream = calls.reduce((total, call) => total.add(call.upstream_rmb ?? "0"), new Decimal(0));
  const chargedRmb = new Decimal(charged).mul(run.policy.pointValueRmb);
  const usage = [id, run.user_id, needsReview ? "completed_unsettled" : "completed", charged,
    unknownUsage ? null : tokenTotals.input_tokens, unknownUsage ? null : tokenTotals.output_tokens, unknownUsage ? null : tokenTotals.cached_input_tokens,
    unknownCost ? null : upstream.mul(100).toDecimalPlaces(10).toNumber(), chargedRmb.mul(100).toNumber(),
    JSON.stringify({ ...metadata, settlement: { ...metadata, settledPoints: charged, settledTokenPoints: metadata.tokenPoints } }), cacheWriteTokens];
  if (prior) {
    const result = await client.query(`UPDATE app.agent_usage SET status=$3,points=$4,input_tokens=$5,output_tokens=$6,cached_input_tokens=$7,
      upstream_cost_rmb_fen=$8,charged_cost_rmb_fen=$9,metadata=$10,cache_write_tokens=$11,finalized_at=now()
      WHERE id=$1 AND run_id=$1 AND user_id=$2 AND status='completed_unsettled'`, usage);
    if (result.rowCount !== 1) throw new Error("Pending usage changed during settlement");
  } else {
    await client.query(`INSERT INTO app.agent_usage (id,user_id,run_id,tool_name,status,points,input_tokens,output_tokens,cached_input_tokens,upstream_cost_rmb_fen,charged_cost_rmb_fen,idempotency_key,metadata,cache_write_tokens,finalized_at)
      VALUES ($1,$2,$1,'agent_chat',$3,$4,$5,$6,$7,$8,$9,$12,$10,$11,now())`, [...usage, `agent_run:${id}`]);
  }
  await client.query(`UPDATE app.agent_run SET state=$2,settlement=$3,charged_points=$4,delivered=$5,held_paid=0,held_monthly=0,
    finished_at=coalesce(finished_at,now()),heartbeat_at=now() WHERE id=$1`, [id, state, needsReview ? "needs_review" : "settled", charged, run.delivered]);
  if (needsReview) {
    const evidence = { due: metadata.duePoints, verifiedPoints: due, charged, incomplete, retry, unsettledPoints: metadata.unsettledPoints };
    await client.query(`INSERT INTO app.billing_review (id,run_id,kind,evidence) VALUES ($1,$2,'settlement',$3)
      ON CONFLICT (id) DO UPDATE SET evidence=excluded.evidence WHERE app.billing_review.status='open'`,
    [`run:${id}`, id, JSON.stringify(evidence)]);
  } else if (prior) {
    await client.query(`UPDATE app.billing_review SET status='resolved',resolved_at=now(),resolution=$2 WHERE id=$1 AND status='open'`,
      [`run:${id}`, JSON.stringify({ resolution: "automatically_settled", ledgerId, charged })]);
  }
  return debit;
}
