import "@tanstack/react-start/server-only";
import { createHash, randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import type { PoolClient } from "pg";
import { getDatabasePool } from "@riic/platform-server/db";
import { DEFAULT_FILTER_POLICY, parseFilterPolicy, type FilterPolicy } from "../agent/filter-policy.ts";
import { defaultModelPolicy, parseModelPolicy, type AgentModelPolicy } from "../agent/model-policy.ts";
import { budgetPoints, findModelRate, fitModelCallBudget, modelBudgetRoutes, parseRatePolicy, priceModelCall, tokenPoints, validateMeasuredUsage, type MeasuredUsage, type ModelCallBudget, type RatePolicy } from "./rate-policy.ts";
import { sumPoints, validPoints } from "./points.ts";
import { AGENT_MAX_MODEL_STEPS, AGENT_MAX_OUTPUT_TOKENS } from "../agent/execution-limits.ts";

type Run = { id: string; user_id: string; planning_session_id: string | null; state: string; settlement: string; policy: RatePolicy; held_paid: number; held_monthly: number; tool_points: number; rate_version: string; delivered: boolean; monthly_expires_at: Date | null; monthly_expired?: boolean };
type Wallet = { user_id: string; paid_points: number; monthly_points: number; held_paid_points: number; held_monthly_points: number; monthly_expires_at: Date | null; monthly_expired?: boolean };
export class AgentAccountingError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = "AgentAccountingError"; this.code = code; }
}
export async function billingTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getDatabasePool().connect();
  try { await client.query("BEGIN"); const result = await fn(client); await client.query("COMMIT"); return result; }
  catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
function withTransaction<T>(tx: PoolClient | undefined, fn: (client: PoolClient) => Promise<T>) {
  return tx ? fn(tx) : billingTransaction(fn);
}
async function initializeAgentPolicies(client: PoolClient) {
  await client.query(`INSERT INTO app.agent_policy_version (id,kind,version,status,payload,published_at)
    SELECT 'filter:1','filter',1,'active',$1,now() WHERE NOT EXISTS (SELECT 1 FROM app.agent_policy_version WHERE kind='filter')`, [JSON.stringify(DEFAULT_FILTER_POLICY)]);
  await client.query(`INSERT INTO app.agent_policy_version (id,kind,version,status,payload,published_at)
    SELECT 'models:' || next.version,'models',next.version,'active',$1,now()
    FROM (SELECT coalesce(max(version),0)+1 AS version FROM app.agent_policy_version WHERE kind='models') next
    WHERE NOT EXISTS (SELECT 1 FROM app.agent_policy_version WHERE kind='models' AND status='active')`, [JSON.stringify(defaultModelPolicy())]);
}
// Retained for callers that initialize administration before rates are published.
export async function ensureAgentFilterPolicy() {
  await billingTransaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('riic-agent-policy'))");
    await initializeAgentPolicies(client);
  });
}
export async function activeAgentPolicies(tx?: PoolClient) {
  return withTransaction(tx, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('riic-agent-policy'))");
    await initializeAgentPolicies(client);
    const { rows } = await client.query<{ id: string; kind: string; payload: unknown }>("SELECT id,kind,payload FROM app.agent_policy_version WHERE status='active' AND kind IN ('rates','filter','models')");
    const rates = rows.find(row => row.kind === "rates"); const filter = rows.find(row => row.kind === "filter"); const models = rows.find(row => row.kind === "models");
    if (!rates || !filter || !models) throw new AgentAccountingError("policy_unavailable", "Agent 计费配置尚未发布，请联系管理员。");
    try {
      return { rates: { id: rates.id, policy: parseRatePolicy(rates.payload) }, filter: { id: filter.id, policy: parseFilterPolicy(filter.payload) }, models: { id: models.id, policy: parseModelPolicy(models.payload) } };
    } catch {
      throw new AgentAccountingError("policy_unavailable", "Agent 计费配置无效，请联系管理员。");
    }
  });
}
export async function recordFilterEvent(input: { requestId: string; userId: string; version: string; stage: string; ruleIds: string[] }) {
  await getDatabasePool().query(`INSERT INTO app.agent_filter_event (id,request_id,user_id,version,stage,rule_ids) VALUES ($1,$2,$3,$4,$5,$6)`,
    [randomUUID(), input.requestId, input.userId, input.version, input.stage, JSON.stringify(input.ruleIds)]);
}
async function lockWallet(client: PoolClient, userId: string) {
  await client.query("INSERT INTO app.billing_wallet (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
  const { rows: [wallet] } = await client.query<Wallet>("SELECT *,(monthly_expires_at IS NOT NULL AND monthly_expires_at<=clock_timestamp()) AS monthly_expired FROM app.billing_wallet WHERE user_id=$1 FOR UPDATE", [userId]);
  return { ...wallet, paid_points: Number(wallet.paid_points), monthly_points: Number(wallet.monthly_points),
    held_paid_points: Number(wallet.held_paid_points), held_monthly_points: Number(wallet.held_monthly_points),
    monthly_expired: Boolean(wallet.monthly_expired) };
}
async function lockRun(client: PoolClient, id: string) {
  const { rows: [owner] } = await client.query<{ user_id: string | null }>("SELECT user_id FROM app.agent_run WHERE id=$1", [id]);
  if (!owner?.user_id) throw new Error("Unknown agent run owner");
  const wallet = await lockWallet(client, owner.user_id);
  const { rows: [run] } = await client.query<Run>("SELECT *,(monthly_expires_at IS NOT NULL AND monthly_expires_at<=clock_timestamp()) AS monthly_expired FROM app.agent_run WHERE id=$1 FOR UPDATE", [id]);
  return { run: { ...run, held_paid: Number(run.held_paid), held_monthly: Number(run.held_monthly), monthly_expired: Boolean(run.monthly_expired) }, wallet };
}
function freeMonthlyPoints(wallet: Wallet) {
  const active = wallet.monthly_expires_at && !(wallet.monthly_expired ?? (wallet.monthly_expires_at <= new Date()));
  return active ? Math.max(0, sumPoints(wallet.monthly_points, -wallet.held_monthly_points)) : 0;
}
function insufficientPoints() {
  return new AgentAccountingError("insufficient_points", "可用积分不足以继续本次请求，请充值或缩短对话后重试。");
}
async function ensureHold(client: PoolClient, run: Run, wallet: Wallet, target: number) {
  if (!validPoints(target)) throw new AgentAccountingError("budget_limit", "本次请求预算超出限制，请检查模型费率。");
  if (run.settlement !== "reserved" || run.state !== "running") throw new AgentAccountingError("run_closed", "本次请求已结束，请重新发送。");
  const extra = Math.max(0, sumPoints(target, -run.held_paid, -run.held_monthly));
  if (!extra) return;
  const monthly = Math.min(extra, freeMonthlyPoints(wallet)); const paid = sumPoints(extra, -monthly);
  if (sumPoints(wallet.paid_points, -wallet.held_paid_points) < paid) throw insufficientPoints();
  await client.query("UPDATE app.billing_wallet SET held_paid_points=held_paid_points+$2,held_monthly_points=held_monthly_points+$3,updated_at=now() WHERE user_id=$1", [run.user_id, paid, monthly]);
  await client.query("UPDATE app.agent_run SET held_paid=held_paid+$2,held_monthly=held_monthly+$3,monthly_expires_at=coalesce(monthly_expires_at,$4),heartbeat_at=now() WHERE id=$1", [run.id, paid, monthly, monthly ? wallet.monthly_expires_at : null]);
}
export async function beginAgentRun(input: { userId: string; conversationId: string; idempotencyKey: string; requestHash: string; rates: { id: string; policy: RatePolicy }; filterVersion: string; modelSelection?: unknown }, tx?: PoolClient) {
  return withTransaction(tx, async client => {
    await lockWallet(client, input.userId);
    const existing = await client.query("SELECT id,state,request_hash FROM app.agent_run WHERE user_id=$1 AND idempotency_key=$2", [input.userId, input.idempotencyKey]);
    if (existing.rowCount) throw new AgentAccountingError("duplicate_request", "这条请求已处理或正在处理，请等待结果；需要重试时请使用重试按钮。");
    const active = await client.query("SELECT id FROM app.agent_run WHERE user_id=$1 AND settlement='reserved'", [input.userId]);
    if ((active.rowCount ?? 0) >= 2) throw new AgentAccountingError("concurrency", "同时进行的请求过多，请等待已有请求结束。");
    if ((await client.query("SELECT id FROM app.agent_run WHERE user_id=$1 AND conversation_id=$2 AND settlement='reserved'", [input.userId,input.conversationId])).rowCount) throw new AgentAccountingError("conversation_busy", "当前对话仍在生成，请等待结束。");
    const id = randomUUID();
    await client.query(`INSERT INTO app.agent_run (id,user_id,conversation_id,idempotency_key,request_hash,policy,rate_version,filter_version,model_selection)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, input.userId, input.conversationId, input.idempotencyKey, input.requestHash, JSON.stringify(input.rates.policy), input.rates.id, input.filterVersion, JSON.stringify(input.modelSelection ?? null)]);
    return id;
  });
}
export function agentSessionId(userId: string, conversationId: string) {
  return createHash("sha256").update(`${userId}\0${conversationId}`).digest("hex");
}
type ModelCallReservation = { id: string; policy: RatePolicy; outputTokenOverride?: number };
export async function beginModelCall(runId: string, step: number, request: number, maxOutputTokens?: number): Promise<ModelCallReservation>;
export async function beginModelCall(runId: string, step: number, request: ModelCallBudget, options?: { continuation: boolean }): Promise<ModelCallReservation>;
export async function beginModelCall(runId: string, step: number, request: number | ModelCallBudget, options?: number | { continuation: boolean }) {
  if (!Number.isInteger(step) || step < 0 || step >= AGENT_MAX_MODEL_STEPS) throw new Error("Agent step limit exceeded");
  return billingTransaction(async client => {
    const { run, wallet } = await lockRun(client, runId);
    const { rows: calls } = await client.query<{ charged_rmb: string | null; status: string; budget_exceeded: boolean | null; continuation_limit_points: number | null }>(
      "SELECT charged_rmb,status,details->'budgetExceeded' AS budget_exceeded,details->'continuationLimitPoints' AS continuation_limit_points FROM app.agent_model_call WHERE run_id=$1", [runId]);
    if (calls.some(call => call.status !== "waived" && (call.status !== "measured" || call.charged_rmb === null))) throw new AgentAccountingError("usage_pending", "本次请求的用量尚未确认，已停止后续调用。");
    // Even a priced overrun invalidates the estimate for another step.
    if (calls.some(call => call.budget_exceeded)) throw new AgentAccountingError("usage_overrun", "本次用量超过预估，已停止后续调用。");
    // The SDK may start its next model step before the UI writer emits the previous tool result.
    const { rows: [pending] } = await client.query("SELECT coalesce(sum(points),0) AS points FROM app.agent_tool_charge WHERE run_id=$1 AND status='reserved'", [runId]);
    const spent = sumPoints(tokenPoints(run.policy, calls.flatMap(call => call.charged_rmb ? [call.charged_rmb] : [])), run.tool_points, Number(pending.points));
    // Store the first continuation's additive reservation target, not its
    // actual wallet hold (which can still include earlier worst-case calls).
    const limit = calls.find(call => call.continuation_limit_points !== null)?.continuation_limit_points;
    const firstContinuation = limit === undefined && typeof options === "object" && options.continuation;
    if (limit !== undefined && (!validPoints(limit) || typeof request === "number")) throw new Error("Invalid continuation reservation");
    let planLimit: number | undefined;
    if (run.planning_session_id) {
      // The wallet is already locked. A resume may create a new run, never a
      // new allowance. Include interrupted and waived attempts in the step cap.
      const { rows: [plan] } = await client.query(
        `SELECT p.budget_points,
          (SELECT count(*) FROM app.agent_model_call c JOIN app.agent_run r ON r.id=c.run_id
            WHERE r.planning_session_id=p.id) AS calls,
          (SELECT coalesce(sum(r.charged_points),0) FROM app.agent_run r WHERE r.planning_session_id=p.id AND r.id<>$3) AS charged,
          EXISTS (SELECT 1 FROM app.agent_run r WHERE r.planning_session_id=p.id AND r.id<>$3
            AND r.settlement <> 'settled') AS pending
         FROM app.agent_planning_session p WHERE p.id=$1 AND p.user_id=$2 AND p.expires_at>now()`,
        [run.planning_session_id, run.user_id, runId]);
      if (!plan || plan.pending) throw new AgentAccountingError("usage_pending", "规划已过期或前序用量尚未确认。");
      if (Number(plan.calls) >= AGENT_MAX_MODEL_STEPS) throw new AgentAccountingError("step_limit", "本次规划已达总步数上限。");
      planLimit = sumPoints(plan.budget_points, -Number(plan.charged));
    }
    let budget: number;
    let outputTokenOverride: number | undefined;
    if (typeof request === "number") {
      budget = budgetPoints(run.policy, request, typeof options === "number" ? options : AGENT_MAX_OUTPUT_TOKENS);
    } else {
      // Reuse this run's own hold. Never count another run's reservation or
      // discount the input, fallback rates or per-image cost to make it fit.
      const walletLimit = sumPoints(wallet.paid_points, -wallet.held_paid_points, freeMonthlyPoints(wallet),
        run.held_paid, run.held_monthly);
      const ceiling = Math.min(walletLimit, planLimit ?? Infinity, limit ?? Infinity);
      const fitted = fitModelCallBudget(run.policy, request, sumPoints(ceiling, -spent));
      if (!fitted) {
        if (ceiling === limit) throw new AgentAccountingError("continuation_budget", "本次回复的续写预算已用尽。");
        if (ceiling === planLimit) throw new AgentAccountingError("insufficient_points", "本次规划的初始积分预算已用尽。");
        throw insufficientPoints();
      }
      budget = fitted.points;
      if (fitted.maxOutputTokens !== request.maxOutputTokens) outputTokenOverride = fitted.maxOutputTokens;
    }
    const target = sumPoints(spent, budget);
    if (planLimit !== undefined && target > planLimit) throw new AgentAccountingError("insufficient_points", "本次规划的初始积分预算已用尽。");
    await ensureHold(client, run, wallet, target);
    const id = randomUUID();
    const details = typeof request === "number" ? {} : {
      budget: { ...request, maxOutputTokens: outputTokenOverride ?? request.maxOutputTokens },
      ...(firstContinuation ? { continuationLimitPoints: target } : {}),
    };
    await client.query("INSERT INTO app.agent_model_call (id,run_id,step,budget_points,rate_version,details) VALUES ($1,$2,$3,$4,$5,$6)", [id, runId, step, budget, run.rate_version, JSON.stringify(details)]);
    return { id, policy: run.policy, outputTokenOverride };
  });
}
export async function finishModelCall(input: { id: string; provider?: string; model?: string; gatewayRequestId?: string; usage?: MeasuredUsage; error?: string }) {
  return billingTransaction(async client => {
    const { rows: [call] } = await client.query("SELECT c.*,r.policy FROM app.agent_model_call c JOIN app.agent_run r ON r.id=c.run_id WHERE c.id=$1 FOR UPDATE OF c", [input.id]);
    if (!call || call.status !== "started") return;
    let pricing: ReturnType<typeof priceModelCall> | undefined;
    let status = input.error === "setup_failed" ? "waived" : "missing";
    let usage: MeasuredUsage | undefined;
    let invalidUsage = false;
    let budgetExceeded = false;
    let missingCacheWriteUsage = false;
    let overrunReason: string | undefined;
    if (input.usage) {
      try { validateMeasuredUsage(input.usage); usage = input.usage; }
      catch { invalidUsage = true; status = "unknown_model_or_usage"; }
    }
    if (usage && input.provider && input.model) {
      try {
        const selected = call.details?.budget;
        if (selected && !modelBudgetRoutes(selected).some(route => route.provider === input.provider && route.model === input.model)) throw new Error("Actual model differs from reserved model");
        budgetExceeded = Boolean(selected && (usage.inputTokens > selected.inputTokens || usage.outputTokens > selected.maxOutputTokens));
        missingCacheWriteUsage = findModelRate(call.policy, input.provider, input.model).cacheWrite !== undefined && usage.cacheWriteTokens === undefined;
        const actual = priceModelCall(call.policy, input.provider, input.model, usage, new Date(call.created_at));
        if (budgetExceeded) {
          // A per-image token estimate is not a price. Require a traceable,
          // internally consistent receipt and compare the unrounded price
          // against this step's own hold, never another step's spare balance.
          if (!input.gatewayRequestId?.trim() || usage.reportedTotalTokens === undefined || !usage.inputTokens) {
            overrunReason = "unverified_overrun";
          } else if (new Decimal(actual.chargedRmb).gt(new Decimal(call.budget_points).mul(call.policy.pointValueRmb))) {
            overrunReason = "amount_exceeds_reservation";
          }
        }
        if (overrunReason) status = "unknown_model_or_usage";
        else { pricing = actual; status = "measured"; }
      }
      catch { status = "unknown_model_or_usage"; }
    }
    const reason = input.error ?? overrunReason ?? (missingCacheWriteUsage ? "cache_write_usage_missing" : null);
    await client.query(`UPDATE app.agent_model_call SET provider=$2,model=$3,gateway_request_id=$4,status=$5,input_tokens=$6,output_tokens=$7,cached_input_tokens=$8,
      upstream_rmb=$9,charged_rmb=$10,details=coalesce(details,'{}'::jsonb) || $11::jsonb,cache_write_tokens=$12,finished_at=now() WHERE id=$1`,
    [input.id, input.provider ?? null, input.model ?? null, input.gatewayRequestId ?? null, status,
      usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.cachedInputTokens ?? null,
      pricing?.upstreamRmb ?? null, pricing?.chargedRmb ?? null, JSON.stringify({ reason, reportedTotalTokens: usage?.reportedTotalTokens,
        ...(invalidUsage ? { invalidUsage: true } : {}), ...(budgetExceeded ? { budgetExceeded: true } : {}), ...(missingCacheWriteUsage ? { missingCacheWriteUsage: true } : {}),
        reasoningTokens: usage?.reasoningTokens, imageTokens: usage?.imageTokens }), usage?.cacheWriteTokens ?? null]);
    if (!["measured", "waived"].includes(status)) await client.query("INSERT INTO app.billing_review (id,run_id,kind,evidence) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [`call:${input.id}`, call.run_id, status, JSON.stringify({ callId: input.id, reason })]);
    await client.query("UPDATE app.agent_run SET heartbeat_at=now() WHERE id=$1", [call.run_id]);
  });
}
export async function beginToolCharge(runId: string, toolCallId: string, name: string, tx?: PoolClient) {
  return withTransaction(tx, async client => {
    const { run, wallet } = await lockRun(client, runId);
    const existing = await client.query("SELECT id FROM app.agent_tool_charge WHERE run_id=$1 AND tool_call_id=$2", [runId, toolCallId]);
    if (existing.rowCount) throw new AgentAccountingError("duplicate_tool", "工具调用已处理，不能自动重复执行。");
    await ensureHold(client, run, wallet, sumPoints(run.held_paid, run.held_monthly, run.policy.toolPoints));
    const id = randomUUID();
    await client.query("INSERT INTO app.agent_tool_charge (id,run_id,tool_call_id,name,status,points) VALUES ($1,$2,$3,$4,'reserved',$5)", [id, runId, toolCallId, name, run.policy.toolPoints]);
    return id;
  });
}
export async function finishToolCharge(id: string, success: boolean, tx?: PoolClient) {
  return withTransaction(tx, async client => {
    if (tx) {
      const { rows: [owner] } = await client.query("SELECT r.user_id FROM app.agent_run r JOIN app.agent_tool_charge t ON t.run_id=r.id WHERE t.id=$1", [id]);
      if (!owner?.user_id) return false;
      await lockWallet(client, owner.user_id);
    }
    // Lock the parent before its charge, in the same order as settlement. Late tool
    // completions must never change the counters of an already settled run.
    const { rows: [parent] } = await client.query("SELECT r.settlement FROM app.agent_run r JOIN app.agent_tool_charge t ON t.run_id=r.id WHERE t.id=$1 FOR UPDATE OF r", [id]);
    if (parent?.settlement !== "reserved") return false;
    const { rows: [row] } = await client.query("UPDATE app.agent_tool_charge SET status=$2 WHERE id=$1 AND status='reserved' RETURNING run_id,points", [id, success ? "completed" : "failed"]);
    if (row && success) await client.query("UPDATE app.agent_run SET tool_points=tool_points+$2,delivered=true,heartbeat_at=now() WHERE id=$1", [row.run_id, row.points]);
    return Boolean(row);
  });
}
export async function markRunDelivered(id: string) {
  await getDatabasePool().query("UPDATE app.agent_run SET delivered=true,heartbeat_at=now() WHERE id=$1 AND state='running'", [id]);
}
export async function settleAgentRun(id: string, state: "completed" | "failed" | "cancelled" | "blocked",
  tx?: PoolClient, commitDelivery?: () => Promise<boolean>) {
  return withTransaction(tx, async client => {
    const { run, wallet } = await lockRun(client, id);
    if (run.settlement !== "reserved") return;
    // Execute the cloud write only for the winner of settlement, after the
    // wallet and run locks. A late callback after worker recovery does nothing.
    if (commitDelivery && await commitDelivery()) run.delivered = true;
    await client.query("UPDATE app.agent_tool_charge SET status='failed' WHERE run_id=$1 AND status='reserved'", [id]);
    const { rows: calls } = await client.query("SELECT * FROM app.agent_model_call WHERE run_id=$1 ORDER BY step", [id]);
    const incomplete = calls.some(call => !["measured", "waived"].includes(call.status));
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
    const charged = Math.min(due, held);
    const monthly = Math.min(charged, run.held_monthly); const paid = sumPoints(charged, -monthly);
    const runExpired = run.monthly_expired ?? Boolean(run.monthly_expires_at && run.monthly_expires_at <= new Date());
    const expiredRelease = run.monthly_expires_at && runExpired ? sumPoints(run.held_monthly, -monthly) : 0;
    const nextPaid = sumPoints(wallet.paid_points, -paid); const nextMonthly = sumPoints(wallet.monthly_points, -monthly, -expiredRelease);
    if (nextPaid < 0 || nextMonthly < 0 || wallet.held_paid_points < run.held_paid || wallet.held_monthly_points < run.held_monthly) throw new Error("Wallet reservation invariant failed");
    await client.query(`UPDATE app.billing_wallet SET paid_points=$2,monthly_points=$3,
      monthly_expires_at=CASE WHEN $3::numeric=0 AND monthly_expires_at IS NOT NULL AND monthly_expires_at<=now() THEN NULL ELSE monthly_expires_at END,
      held_paid_points=held_paid_points-$4,
      held_monthly_points=held_monthly_points-$5,updated_at=now() WHERE user_id=$1`, [run.user_id, nextPaid, nextMonthly, run.held_paid, run.held_monthly]);
    const needsReview = incomplete || due > held || overflowFields.length > 0;
    const unknownDue = run.delivered && incomplete;
    const metadata = { billingVersion: 5, rateVersion: run.rate_version, paidPoints: paid, monthlyPoints: monthly,
      monthlyExpiresAt: run.monthly_expires_at, tokenPoints: Math.max(0, sumPoints(charged, -run.tool_points)), toolPoints: run.tool_points,
      duePoints: unknownDue ? null : due, unsettledPoints: unknownDue ? null : Math.max(0, sumPoints(due, -charged)), state,
      ...(unknownDue ? { verifiedPoints: due } : {}),
      ...(overflowFields.length ? { usageOverflowFields: overflowFields } : {}) };
    if (charged) await client.query(`INSERT INTO app.billing_ledger (id,user_id,kind,points_delta,paid_points_after,monthly_points_after,reference_type,reference_id,idempotency_key,metadata)
      VALUES ($1,$2,'agent_settlement',$3,$4,$5,'agent_run',$6,$7,$8)`, [randomUUID(), run.user_id, -charged, nextPaid, sumPoints(nextMonthly, expiredRelease), id, `agent_run:settle:${id}`, JSON.stringify(metadata)]);
    if (expiredRelease) await client.query(`INSERT INTO app.billing_ledger (id,user_id,kind,points_delta,paid_points_after,monthly_points_after,reference_type,reference_id,idempotency_key)
      VALUES ($1,$2,'monthly_expiry',$3,$4,$5,'agent_run',$6,$7)`, [randomUUID(), run.user_id, -expiredRelease, nextPaid, nextMonthly, id, `agent_run:expiry:${id}`]);
    const upstream = calls.reduce((total, call) => total.add(call.upstream_rmb ?? "0"), new Decimal(0));
    const chargedRmb = new Decimal(charged).mul(run.policy.pointValueRmb);
    await client.query(`INSERT INTO app.agent_usage (id,user_id,run_id,tool_name,status,points,input_tokens,output_tokens,cached_input_tokens,upstream_cost_rmb_fen,charged_cost_rmb_fen,idempotency_key,metadata,cache_write_tokens,finalized_at)
      VALUES ($1,$2,$1,'agent_chat',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now())`, [id, run.user_id, needsReview ? "completed_unsettled" : "completed", charged,
      unknownUsage ? null : tokenTotals.input_tokens, unknownUsage ? null : tokenTotals.output_tokens, unknownUsage ? null : tokenTotals.cached_input_tokens,
      unknownCost ? null : upstream.mul(100).toDecimalPlaces(10).toNumber(), chargedRmb.mul(100).toNumber(), `agent_run:${id}`,
      JSON.stringify({ ...metadata, settlement: { ...metadata, settledPoints: charged, settledTokenPoints: metadata.tokenPoints } }), cacheWriteTokens]);
    await client.query("UPDATE app.agent_run SET state=$2,settlement=$3,charged_points=$4,delivered=$5,held_paid=0,held_monthly=0,finished_at=now(),heartbeat_at=now() WHERE id=$1", [id, state, needsReview ? "needs_review" : "settled", charged, run.delivered]);
    if (needsReview) await client.query("INSERT INTO app.billing_review (id,run_id,kind,evidence) VALUES ($1,$2,'settlement',$3) ON CONFLICT DO NOTHING", [`run:${id}`, id, JSON.stringify({ due: metadata.duePoints, verifiedPoints: due, charged, incomplete, resolution: "Verified portion settled; unused reservation released; unknown portion requires review." })]);
  });
}
export async function recoverAgentRuns() {
  await getDatabasePool().query("UPDATE app.agent_run SET state='failed',settlement='needs_review',held_paid=0,held_monthly=0,finished_at=now() WHERE user_id IS NULL AND settlement='reserved' AND created_at < now()-interval '15 minutes'");
  // Runs have a ten-minute hard deadline. Recover only after an additional five-minute grace period.
  const { rows } = await getDatabasePool().query("SELECT id FROM app.agent_run WHERE settlement='reserved' AND created_at < now()-interval '15 minutes' ORDER BY created_at LIMIT 50");
  for (const row of rows) await settleAgentRun(row.id, "failed");
  return rows.length;
}
export type ActiveAgentPolicies = { rates: { id: string; policy: RatePolicy }; filter: { id: string; policy: FilterPolicy }; models: { id: string; policy: AgentModelPolicy } };
