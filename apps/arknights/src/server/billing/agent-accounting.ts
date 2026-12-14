import "@tanstack/react-start/server-only";
import { createHash, randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import type { PoolClient } from "pg";
import { getDatabasePool } from "@riic/platform-server/db";
import { DEFAULT_FILTER_POLICY, parseFilterPolicy, type FilterPolicy } from "../agent/filter-policy.ts";
import { defaultModelPolicy, parseModelPolicy, type AgentModelPolicy } from "./model-policy.ts";
import {
  budgetPoints,
  DEFAULT_MAX_OUTPUT_TOKENS,
  fitModelCallBudget,
  findModelRate,
  MAX_AGENT_MODEL_STEPS,
  modelBudgetRoutes,
  parseRatePolicy,
  priceModelCall,
  tokenPoints,
  validateMeasuredUsage,
  type MeasuredUsage,
  type ModelCallBudget,
  type RatePolicy,
} from "./rate-policy.ts";
import { sumPoints, validPoints } from "./points.ts";

type Run = {
  id: string;
  user_id: string;
  state: string;
  settlement: string;
  policy: RatePolicy;
  held_paid: number;
  held_monthly: number;
  tool_points: number;
  rate_version: string;
  delivered: boolean;
  monthly_expires_at: Date | null;
  monthly_expired?: boolean;
};

type Wallet = {
  user_id: string;
  paid_points: number;
  monthly_points: number;
  held_paid_points: number;
  held_monthly_points: number;
  monthly_expires_at: Date | null;
  monthly_expired?: boolean;
};

export class AgentAccountingError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AgentAccountingError";
    this.code = code;
  }
}

export async function billingTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getDatabasePool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function initializeAgentPolicies(client: PoolClient) {
  await client.query(
    `INSERT INTO app.agent_policy_version (id,kind,version,status,payload,published_at)
     SELECT 'filter:1','filter',1,'active',$1,now()
     WHERE NOT EXISTS (SELECT 1 FROM app.agent_policy_version WHERE kind='filter')`,
    [JSON.stringify(DEFAULT_FILTER_POLICY)],
  );
  await client.query(
    `INSERT INTO app.agent_policy_version (id,kind,version,status,payload,published_at)
     SELECT 'models:' || next.version,'models',next.version,'active',$1,now()
     FROM (SELECT coalesce(max(version),0)+1 AS version FROM app.agent_policy_version WHERE kind='models') next
     WHERE NOT EXISTS (SELECT 1 FROM app.agent_policy_version WHERE kind='models' AND status='active')`,
    [JSON.stringify(defaultModelPolicy())],
  );
}

/** Retained for callers that initialize administration before rates are published. */
export async function ensureAgentFilterPolicy() {
  await billingTransaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('riic-agent-policy'))");
    await initializeAgentPolicies(client);
  });
}

export async function activeAgentPolicies(): Promise<ActiveAgentPolicies> {
  return billingTransaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('riic-agent-policy'))");
    await initializeAgentPolicies(client);
    const { rows } = await client.query<{ id: string; kind: string; payload: unknown }>(
      "SELECT id,kind,payload FROM app.agent_policy_version WHERE status='active' AND kind IN ('rates','filter','models')",
    );
    const rates = rows.find(row => row.kind === "rates");
    const filter = rows.find(row => row.kind === "filter");
    const models = rows.find(row => row.kind === "models");
    if (!rates || !filter || !models) {
      throw new AgentAccountingError("policy_unavailable", "Agent 计费配置尚未发布，请联系管理员。");
    }
    try {
      return {
        rates: { id: rates.id, policy: parseRatePolicy(rates.payload) },
        filter: { id: filter.id, policy: parseFilterPolicy(filter.payload) },
        models: { id: models.id, policy: parseModelPolicy(models.payload) },
      };
    } catch {
      throw new AgentAccountingError("policy_unavailable", "Agent 计费配置无效，请联系管理员。");
    }
  });
}

export async function recordFilterEvent(input: { requestId: string; userId: string; version: string; stage: string; ruleIds: string[] }) {
  await getDatabasePool().query(
    `INSERT INTO app.agent_filter_event (id,request_id,user_id,version,stage,rule_ids) VALUES ($1,$2,$3,$4,$5,$6)`,
    [randomUUID(), input.requestId, input.userId, input.version, input.stage, JSON.stringify(input.ruleIds)],
  );
}

async function lockWallet(client: PoolClient, userId: string) {
  await client.query("INSERT INTO app.billing_wallet (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
  const { rows: [wallet] } = await client.query<Wallet>(
    "SELECT *,(monthly_expires_at IS NOT NULL AND monthly_expires_at<=clock_timestamp()) AS monthly_expired FROM app.billing_wallet WHERE user_id=$1 FOR UPDATE",
    [userId],
  );
  return {
    ...wallet,
    paid_points: Number(wallet.paid_points),
    monthly_points: Number(wallet.monthly_points),
    held_paid_points: Number(wallet.held_paid_points),
    held_monthly_points: Number(wallet.held_monthly_points),
    monthly_expired: Boolean(wallet.monthly_expired),
  };
}

async function lockRun(client: PoolClient, id: string) {
  const { rows: [owner] } = await client.query<{ user_id: string | null }>("SELECT user_id FROM app.agent_run WHERE id=$1", [id]);
  if (!owner?.user_id) throw new Error("Unknown agent run owner");
  const wallet = await lockWallet(client, owner.user_id);
  const { rows: [run] } = await client.query<Run>(
    "SELECT *,(monthly_expires_at IS NOT NULL AND monthly_expires_at<=clock_timestamp()) AS monthly_expired FROM app.agent_run WHERE id=$1 FOR UPDATE",
    [id],
  );
  return {
    run: {
      ...run,
      held_paid: Number(run.held_paid),
      held_monthly: Number(run.held_monthly),
      monthly_expired: Boolean(run.monthly_expired),
    },
    wallet,
  };
}

async function ensureHold(client: PoolClient, run: Run, wallet: Wallet, target: number) {
  if (!validPoints(target)) throw new AgentAccountingError("budget_limit", "本次请求预算超出限制，请检查模型费率。");
  if (run.settlement !== "reserved" || run.state !== "running") throw new AgentAccountingError("run_closed", "本次请求已结束，请重新发送。");
  const extra = Math.max(0, sumPoints(target, -run.held_paid, -run.held_monthly));
  if (!extra) return;
  const monthlyActive = Boolean(wallet.monthly_expires_at) && !(wallet.monthly_expired ?? (wallet.monthly_expires_at! <= new Date()));
  const monthlyAvailable = monthlyActive ? Math.max(0, sumPoints(wallet.monthly_points, -wallet.held_monthly_points)) : 0;
  const monthly = Math.min(extra, monthlyAvailable);
  const paid = sumPoints(extra, -monthly);
  if (sumPoints(wallet.paid_points, -wallet.held_paid_points) < paid) {
    throw new AgentAccountingError("insufficient_points", "可用积分不足以继续本次请求，请充值或缩短对话后重试。");
  }
  await client.query(
    "UPDATE app.billing_wallet SET held_paid_points=held_paid_points+$2,held_monthly_points=held_monthly_points+$3,updated_at=now() WHERE user_id=$1",
    [run.user_id, paid, monthly],
  );
  await client.query(
    "UPDATE app.agent_run SET held_paid=held_paid+$2,held_monthly=held_monthly+$3,monthly_expires_at=coalesce(monthly_expires_at,$4),heartbeat_at=now() WHERE id=$1",
    [run.id, paid, monthly, monthly ? wallet.monthly_expires_at : null],
  );
}

export async function beginAgentRun(input: {
  userId: string;
  conversationId: string;
  idempotencyKey: string;
  requestHash: string;
  rates: { id: string; policy: RatePolicy };
  filterVersion: string;
  modelSelection?: unknown;
}) {
  return billingTransaction(async client => {
    await lockWallet(client, input.userId);
    const existing = await client.query(
      "SELECT id,state,request_hash FROM app.agent_run WHERE user_id=$1 AND idempotency_key=$2",
      [input.userId, input.idempotencyKey],
    );
    if (existing.rowCount) {
      throw new AgentAccountingError("duplicate_request", "这条请求已处理或正在处理，请等待结果；需要重试时请使用重试按钮。");
    }
    const active = await client.query("SELECT id FROM app.agent_run WHERE user_id=$1 AND settlement='reserved' AND state='running'", [input.userId]);
    if ((active.rowCount ?? 0) >= 2) {
      throw new AgentAccountingError("concurrency", "同时进行的请求过多，请等待已有请求结束。");
    }
    if ((await client.query(`SELECT r.id FROM app.agent_run r WHERE r.user_id=$1 AND r.conversation_id=$2 AND r.settlement='reserved'
      AND (r.state='running' OR (r.state='suspended' AND EXISTS (
        SELECT 1 FROM app.agent_task_run t WHERE t.id=r.id AND t.status='suspended' AND t.expires_at>clock_timestamp())))`,
      [input.userId, input.conversationId])).rowCount) {
      throw new AgentAccountingError("conversation_busy", "当前对话仍在生成或等待确认，请先完成或取消。");
    }
    const id = randomUUID();
    await client.query(
      `INSERT INTO app.agent_run (id,user_id,conversation_id,idempotency_key,request_hash,policy,rate_version,filter_version,model_selection)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        input.userId,
        input.conversationId,
        input.idempotencyKey,
        input.requestHash,
        JSON.stringify(input.rates.policy),
        input.rates.id,
        input.filterVersion,
        JSON.stringify(input.modelSelection ?? null),
      ],
    );
    return id;
  });
}

export function agentSessionId(userId: string, conversationId: string) {
  return createHash("sha256").update(`${userId}\0${conversationId}`).digest("hex");
}

export type ModelCallReservation = { id: string; policy: RatePolicy; outputTokenOverride?: number };

export async function beginModelCall(runId: string, step: number, request: number, maxOutputTokens?: number): Promise<ModelCallReservation>;
export async function beginModelCall(runId: string, step: number, request: ModelCallBudget, options?: { continuation: boolean }): Promise<ModelCallReservation>;
export async function beginModelCall(runId: string, step: number, request: number | ModelCallBudget, options?: number | { continuation: boolean }): Promise<ModelCallReservation> {
  if (!Number.isInteger(step) || step < 0 || step >= MAX_AGENT_MODEL_STEPS) {
    throw new Error("Agent step limit exceeded");
  }
  return billingTransaction(async client => {
    const { run, wallet } = await lockRun(client, runId);
    const { rows: calls } = await client.query<{ charged_rmb: string | null; status: string; continuation_limit: number | null }>(
      "SELECT charged_rmb,status,details->'continuationLimitPoints' AS continuation_limit FROM app.agent_model_call WHERE run_id=$1",
      [runId],
    );
    if (calls.some(call => call.status !== "waived" && (call.status !== "measured" || call.charged_rmb === null))) {
      throw new AgentAccountingError("usage_pending", "本次请求的用量尚未确认，已停止后续调用。");
    }
    const { rows: [pending] } = await client.query(
      "SELECT coalesce(sum(points),0) AS points FROM app.agent_tool_charge WHERE run_id=$1 AND status='reserved'",
      [runId],
    );
    const spent = sumPoints(
      tokenPoints(run.policy, calls.flatMap(call => call.charged_rmb ? [call.charged_rmb] : [])),
      run.tool_points,
      Number(pending.points),
    );
    const limit = calls.find(call => call.continuation_limit != null)?.continuation_limit;
    const continuation = typeof options === "object" && options.continuation;
    let budget: number;
    let outputTokenOverride: number | undefined;
    if (limit != null) {
      if (!continuation || typeof request === "number" || !validPoints(limit)) throw new Error("Invalid continuation reservation");
      const fitted = fitModelCallBudget(run.policy, request, sumPoints(limit, -spent));
      if (!fitted) throw new AgentAccountingError("continuation_budget", "本次回复的续写预算已用尽。");
      budget = fitted.points;
      if (fitted.maxOutputTokens !== request.maxOutputTokens) outputTokenOverride = fitted.maxOutputTokens;
    } else {
      budget = typeof request === "number"
        ? budgetPoints(run.policy, request, typeof options === "number" ? options : DEFAULT_MAX_OUTPUT_TOKENS)
        : budgetPoints(run.policy, request);
    }
    const target = sumPoints(spent, budget);
    await ensureHold(client, run, wallet, target);
    const id = randomUUID();
    const details = typeof request === "number" ? {} : {
      budget: { ...request, maxOutputTokens: outputTokenOverride ?? request.maxOutputTokens },
      ...(continuation && limit == null ? { continuationLimitPoints: target } : {}),
    };
    await client.query(
      "INSERT INTO app.agent_model_call (id,run_id,step,budget_points,rate_version,details) VALUES ($1,$2,$3,$4,$5,$6)",
      [id, runId, step, budget, run.rate_version, JSON.stringify(details)],
    );
    return { id, policy: run.policy, outputTokenOverride };
  });
}

export async function finishModelCall(input: {
  id: string;
  provider?: string;
  model?: string;
  gatewayRequestId?: string;
  usage?: MeasuredUsage;
  error?: string;
}) {
  return billingTransaction(async client => {
    const { rows: [call] } = await client.query(
      "SELECT c.*,r.policy FROM app.agent_model_call c JOIN app.agent_run r ON r.id=c.run_id WHERE c.id=$1 FOR UPDATE OF c",
      [input.id],
    );
    if (!call || call.status !== "started") return;
    let pricing: ReturnType<typeof priceModelCall> | undefined;
    let status = input.error === "setup_failed" ? "waived" : "missing";
    let usage: MeasuredUsage | undefined;
    let invalidUsage = false;
    let budgetExceeded = false;
    let missingCacheWriteUsage = false;
    if (input.usage) {
      try {
        validateMeasuredUsage(input.usage);
        usage = input.usage;
      } catch {
        invalidUsage = true;
        status = "unknown_model_or_usage";
      }
    }
    if (usage && input.provider && input.model) {
      try {
        const selected = call.details?.budget as ModelCallBudget | undefined;
        if (selected && !modelBudgetRoutes(selected).some(route => route.provider === input.provider && route.model === input.model)) {
          throw new Error("Actual model differs from reserved model");
        }
        if (selected && (usage.inputTokens > selected.inputTokens || usage.outputTokens > selected.maxOutputTokens)) {
          budgetExceeded = true;
          throw new Error("Actual usage exceeds reserved token bounds");
        }
        missingCacheWriteUsage = findModelRate(call.policy, input.provider, input.model).cacheWrite !== undefined && usage.cacheWriteTokens === undefined;
        pricing = priceModelCall(call.policy, input.provider, input.model, usage, new Date(call.created_at));
        status = "measured";
      } catch {
        status = "unknown_model_or_usage";
      }
    }
    await client.query(
      `UPDATE app.agent_model_call
       SET provider=$2,model=$3,gateway_request_id=$4,status=$5,input_tokens=$6,output_tokens=$7,cached_input_tokens=$8,
           upstream_rmb=$9,charged_rmb=$10,details=coalesce(details,'{}'::jsonb) || $11::jsonb,cache_write_tokens=$12,finished_at=now()
       WHERE id=$1`,
      [
        input.id,
        input.provider ?? null,
        input.model ?? null,
        input.gatewayRequestId ?? null,
        status,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.cachedInputTokens ?? null,
        pricing?.upstreamRmb ?? null,
        pricing?.chargedRmb ?? null,
        JSON.stringify({
          reason: input.error ?? (missingCacheWriteUsage ? "cache_write_usage_missing" : null),
          ...(missingCacheWriteUsage ? { missingCacheWriteUsage } : {}),
          ...(invalidUsage ? { invalidUsage: true } : {}),
          ...(budgetExceeded ? { budgetExceeded: true } : {}),
          reasoningTokens: usage?.reasoningTokens,
          imageTokens: usage?.imageTokens,
        }),
        usage?.cacheWriteTokens ?? null,
      ],
    );
    if (!["measured", "waived"].includes(status)) {
      await client.query(
        "INSERT INTO app.billing_review (id,run_id,kind,evidence) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [`call:${input.id}`, call.run_id, status, JSON.stringify({ callId: input.id })],
      );
    }
    await client.query("UPDATE app.agent_run SET heartbeat_at=now() WHERE id=$1", [call.run_id]);
  });
}

/** Hold only measured use while awaiting consent. The caller persists the task in the same transaction. */
export async function suspendAgentBilling(client: PoolClient, id: string) {
  const { run, wallet } = await lockRun(client, id);
  if (run.state !== "running" || run.settlement !== "reserved") throw new AgentAccountingError("run_closed", "该任务已结束。");
  const { rows } = await client.query("SELECT charged_rmb,status FROM app.agent_model_call WHERE run_id=$1", [id]);
  if (rows.some(row => row.status !== "waived" && (row.status !== "measured" || row.charged_rmb == null))) {
    throw new AgentAccountingError("usage_pending", "本次请求的用量尚未确认，已停止后续调用。");
  }
  const due = sumPoints(tokenPoints(run.policy, rows.flatMap(row => row.status === "measured" ? [row.charged_rmb] : [])), run.tool_points);
  const monthly = wallet.monthly_expired ? run.held_monthly : Math.min(run.held_monthly, due);
  const paid = Math.max(0, sumPoints(due, -monthly));
  if (paid > run.held_paid) throw new Error("Insufficient reservation on suspension");
  await client.query(
    "UPDATE app.billing_wallet SET held_paid_points=held_paid_points-$2,held_monthly_points=held_monthly_points-$3,updated_at=now() WHERE user_id=$1",
    [run.user_id, sumPoints(run.held_paid, -paid), sumPoints(run.held_monthly, -monthly)],
  );
  await client.query("UPDATE app.agent_run SET state='suspended',held_paid=$2,held_monthly=$3,heartbeat_at=now() WHERE id=$1", [id, paid, monthly]);
}

/** Wallet → run → task is the shared lock order for resume, expiry and settlement. */
export async function resumeAgentBilling(client: PoolClient, id: string, userId: string, solveCall?: string) {
  const { run, wallet } = await lockRun(client, id);
  if (run.user_id !== userId || run.state !== "suspended" || run.settlement !== "reserved") {
    throw new AgentAccountingError("run_closed", "该任务已结束或已确认。");
  }
  if (solveCall) {
    const active = await client.query(
      `SELECT id,conversation_id=(SELECT conversation_id FROM app.agent_run WHERE id=$2) AS same
       FROM app.agent_run WHERE user_id=$1 AND state='running' AND settlement='reserved'`, [userId, id]);
    if (active.rows.length >= 2 || active.rows.some(row => row.same)) {
      throw new AgentAccountingError("concurrency", "当前对话仍在生成，请等待结束。");
    }
    await ensureHold(client, { ...run, state: "running" }, wallet, sumPoints(run.held_paid, run.held_monthly, run.policy.toolPoints));
    await client.query(
      "INSERT INTO app.agent_tool_charge (id,run_id,tool_call_id,name,status,points) VALUES ($1,$2,$3,'solve_schedule','authorized',$4)",
      [randomUUID(), id, solveCall, run.policy.toolPoints],
    );
  }
  await client.query("UPDATE app.agent_run SET state='running',heartbeat_at=now() WHERE id=$1", [id]);
}

export async function beginToolCharge(runId: string, toolCallId: string, name: string) {
  return billingTransaction(async client => {
    const { run, wallet } = await lockRun(client, runId);
    const existing = await client.query(
      "SELECT id,status,name FROM app.agent_tool_charge WHERE run_id=$1 AND tool_call_id=$2",
      [runId, toolCallId],
    );
    if (existing.rowCount) {
      const previous = existing.rows[0];
      if (previous.status !== "authorized" || previous.name !== name || run.state !== "running" || run.settlement !== "reserved") {
        throw new AgentAccountingError("duplicate_tool", "工具调用已处理，不能自动重复执行。");
      }
      await client.query("UPDATE app.agent_tool_charge SET status='reserved' WHERE id=$1", [previous.id]);
      return String(previous.id);
    }
    await ensureHold(client, run, wallet, sumPoints(run.held_paid, run.held_monthly, run.policy.toolPoints));
    const id = randomUUID();
    await client.query(
      "INSERT INTO app.agent_tool_charge (id,run_id,tool_call_id,name,status,points) VALUES ($1,$2,$3,$4,'reserved',$5)",
      [id, runId, toolCallId, name, run.policy.toolPoints],
    );
    return id;
  });
}

export async function finishToolCharge(id: string, success: boolean, onSuccess?: (client: PoolClient) => Promise<void>) {
  await billingTransaction(async client => {
    const { rows: [parent] } = await client.query(
      "SELECT r.settlement FROM app.agent_run r JOIN app.agent_tool_charge t ON t.run_id=r.id WHERE t.id=$1 FOR UPDATE OF r",
      [id],
    );
    if (parent?.settlement !== "reserved") return;
    const { rows: [row] } = await client.query(
      "UPDATE app.agent_tool_charge SET status=$2 WHERE id=$1 AND status='reserved' RETURNING run_id,points",
      [id, success ? "completed" : "failed"],
    );
    if (row && success) {
      await onSuccess?.(client);
      await client.query(
        "UPDATE app.agent_run SET tool_points=tool_points+$2,delivered=true,heartbeat_at=now() WHERE id=$1",
        [row.run_id, row.points],
      );
    }
  });
}

export async function markRunDelivered(id: string) {
  await getDatabasePool().query("UPDATE app.agent_run SET delivered=true,heartbeat_at=now() WHERE id=$1 AND state='running'", [id]);
}

export async function settleAgentRun(id: string, state: "completed" | "failed" | "cancelled" | "blocked", recovery = false) {
  return billingTransaction(async client => {
    const { run, wallet } = await lockRun(client, id);
    if (run.settlement !== "reserved") return;
    if (recovery) {
      const stale = await client.query(`SELECT 1 FROM app.agent_run r WHERE r.id=$1 AND
        ((r.state='running' AND r.heartbeat_at < now()-interval '15 minutes') OR
         (r.state='suspended' AND EXISTS (SELECT 1 FROM app.agent_task_run WHERE id=r.id AND status='suspended' AND expires_at<=now())))`, [id]);
      if (!stale.rowCount) return;
      if (run.state === "suspended") state = "cancelled";
    }
    await client.query("UPDATE app.agent_tool_charge SET status='failed' WHERE run_id=$1 AND status IN ('reserved','authorized')", [id]);
    await client.query("UPDATE app.agent_task_run SET status=$2,updated_at=now() WHERE id=$1 AND status IN ('running','suspended')", [id, state === "blocked" ? "failed" : state]);
    const { rows: calls } = await client.query("SELECT * FROM app.agent_model_call WHERE run_id=$1 ORDER BY step", [id]);
    const incomplete = calls.some(call => !["measured", "waived"].includes(call.status));
    const tokenFields = ["input_tokens", "output_tokens", "cached_input_tokens"] as const;
    const tokenTotals = Object.fromEntries(
      tokenFields.map(field => [field, calls.reduce((total, call) => total + Number(call[field] ?? 0), 0)]),
    );
    const overflowFields = tokenFields.filter(
      field => !Number.isSafeInteger(tokenTotals[field]) || tokenTotals[field] < 0 || tokenTotals[field] > 2_147_483_647,
    );
    const unknownUsage = overflowFields.length > 0 || calls.some(call => tokenFields.some(field => call[field] === null));
    const cacheWriteTotal = calls.reduce((total, call) => total + Number(call.cache_write_tokens ?? 0), 0);
    const cacheWriteTokens = calls.length === 0 || calls.some(call => call.cache_write_tokens == null)
      || !Number.isSafeInteger(cacheWriteTotal) || cacheWriteTotal > 2_147_483_647
      ? null
      : cacheWriteTotal;
    const unknownCost = calls.some(call => call.upstream_rmb === null);
    const amounts = run.delivered ? calls.filter(call => call.status === "measured").map(call => String(call.charged_rmb)) : [];
    const due = sumPoints(tokenPoints(run.policy, amounts), run.tool_points);
    const held = sumPoints(run.held_paid, run.held_monthly);
    const charged = Math.min(due, held);
    const monthly = Math.min(charged, run.held_monthly);
    const paid = sumPoints(charged, -monthly);
    const runExpired = run.monthly_expired ?? Boolean(run.monthly_expires_at && run.monthly_expires_at <= new Date());
    const expiredRelease = run.monthly_expires_at && runExpired ? sumPoints(run.held_monthly, -monthly) : 0;
    const nextPaid = sumPoints(wallet.paid_points, -paid);
    const nextMonthly = sumPoints(wallet.monthly_points, -monthly, -expiredRelease);
    if (nextPaid < 0 || nextMonthly < 0 || wallet.held_paid_points < run.held_paid || wallet.held_monthly_points < run.held_monthly) {
      throw new Error("Wallet reservation invariant failed");
    }
    await client.query(
      `UPDATE app.billing_wallet
       SET paid_points=$2,monthly_points=$3,
           monthly_expires_at=CASE WHEN $3::numeric=0 AND monthly_expires_at IS NOT NULL AND monthly_expires_at<=now() THEN NULL ELSE monthly_expires_at END,
           held_paid_points=held_paid_points-$4,
           held_monthly_points=held_monthly_points-$5,updated_at=now()
       WHERE user_id=$1`,
      [run.user_id, nextPaid, nextMonthly, run.held_paid, run.held_monthly],
    );
    const needsReview = incomplete || due > held || overflowFields.length > 0;
    const metadata = {
      billingVersion: 5,
      rateVersion: run.rate_version,
      paidPoints: paid,
      monthlyPoints: monthly,
      monthlyExpiresAt: run.monthly_expires_at,
      tokenPoints: Math.max(0, sumPoints(charged, -run.tool_points)),
      toolPoints: run.tool_points,
      duePoints: due,
      unsettledPoints: Math.max(0, sumPoints(due, -charged)),
      state,
      ...(overflowFields.length ? { usageOverflowFields: overflowFields } : {}),
    };
    if (charged) {
      await client.query(
        `INSERT INTO app.billing_ledger (id,user_id,kind,points_delta,paid_points_after,monthly_points_after,reference_type,reference_id,idempotency_key,metadata)
         VALUES ($1,$2,'agent_settlement',$3,$4,$5,'agent_run',$6,$7,$8)`,
        [randomUUID(), run.user_id, -charged, nextPaid, sumPoints(nextMonthly, expiredRelease), id, `agent_run:settle:${id}`, JSON.stringify(metadata)],
      );
    }
    if (expiredRelease) {
      await client.query(
        `INSERT INTO app.billing_ledger (id,user_id,kind,points_delta,paid_points_after,monthly_points_after,reference_type,reference_id,idempotency_key)
         VALUES ($1,$2,'monthly_expiry',$3,$4,$5,'agent_run',$6,$7)`,
        [randomUUID(), run.user_id, -expiredRelease, nextPaid, nextMonthly, id, `agent_run:expiry:${id}`],
      );
    }
    const upstream = calls.reduce((total, call) => total.add(call.upstream_rmb ?? "0"), new Decimal(0));
    const chargedRmb = new Decimal(charged).mul(run.policy.pointValueRmb);
    await client.query(
      `INSERT INTO app.agent_usage (id,user_id,run_id,tool_name,status,points,input_tokens,output_tokens,cached_input_tokens,upstream_cost_rmb_fen,charged_cost_rmb_fen,idempotency_key,metadata,cache_write_tokens,finalized_at)
       VALUES ($1,$2,$1,'agent_chat',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now())`,
      [
        id,
        run.user_id,
        needsReview ? "completed_unsettled" : "completed",
        charged,
        unknownUsage ? null : tokenTotals.input_tokens,
        unknownUsage ? null : tokenTotals.output_tokens,
        unknownUsage ? null : tokenTotals.cached_input_tokens,
        unknownCost ? null : upstream.mul(100).toDecimalPlaces(10).toNumber(),
        chargedRmb.mul(100).toNumber(),
        `agent_run:${id}`,
        JSON.stringify({ ...metadata, settlement: { ...metadata, settledPoints: charged, settledTokenPoints: metadata.tokenPoints } }),
        cacheWriteTokens,
      ],
    );
    await client.query(
      "UPDATE app.agent_run SET state=$2,settlement=$3,charged_points=$4,held_paid=0,held_monthly=0,finished_at=now(),heartbeat_at=now() WHERE id=$1",
      [id, state, needsReview ? "needs_review" : "settled", charged],
    );
    if (needsReview) {
      await client.query(
        "INSERT INTO app.billing_review (id,run_id,kind,evidence) VALUES ($1,$2,'settlement',$3) ON CONFLICT DO NOTHING",
        [`run:${id}`, id, JSON.stringify({ due, charged, incomplete, resolution: "Verified portion settled; unused reservation released; unknown portion requires review." })],
      );
    }
  });
}

export async function recoverAgentRuns() {
  await getDatabasePool().query(
    "UPDATE app.agent_run SET state='failed',settlement='needs_review',held_paid=0,held_monthly=0,finished_at=now() WHERE user_id IS NULL AND settlement='reserved' AND created_at < now()-interval '15 minutes'",
  );
  const { rows } = await getDatabasePool().query(
    `SELECT r.id FROM app.agent_run r WHERE r.user_id IS NOT NULL AND r.settlement='reserved' AND
      ((r.state='running' AND r.heartbeat_at < now()-interval '15 minutes') OR
       (r.state='suspended' AND EXISTS (SELECT 1 FROM app.agent_task_run WHERE id=r.id AND status='suspended' AND expires_at<=now())))
     ORDER BY r.heartbeat_at LIMIT 50`,
  );
  for (const row of rows) await settleAgentRun(row.id, "failed", true);
  await getDatabasePool().query(
    `UPDATE app.agent_task_run SET status=CASE WHEN status='suspended' THEN 'cancelled' ELSE 'failed' END,updated_at=now()
     WHERE NOT gateway AND ((status='suspended' AND expires_at<=now()) OR (status='running' AND updated_at<now()-interval '15 minutes'))`);
  // Also retry checkpoint deletion if a worker died after committing settlement.
  const finished = await getDatabasePool().query<{ thread_id: string }>(
    `SELECT DISTINCT c.thread_id FROM agent_langgraph.checkpoints c
       LEFT JOIN app.agent_run r ON r.id=c.thread_id
       LEFT JOIN app.agent_task_run t ON t.id=c.thread_id
     WHERE r.settlement<>'reserved' OR (NOT t.gateway AND t.status IN ('completed','failed','cancelled')) LIMIT 50`);
  if (finished.rowCount) {
    const { getAgentCheckpointer } = await import("../agent/checkpointer.ts");
    const saver = await getAgentCheckpointer();
    for (const row of finished.rows) await saver.deleteThread(row.thread_id);
  }
  return rows.length;
}

export type ActiveAgentPolicies = {
  rates: { id: string; policy: RatePolicy };
  filter: { id: string; policy: FilterPolicy };
  models: { id: string; policy: AgentModelPolicy };
};
