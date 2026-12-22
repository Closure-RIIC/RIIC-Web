import "@tanstack/react-start/server-only";
import { recoverPayment } from "./payments.ts";
import { BillingError } from "./billing-error.ts";
import { syncMonthlyWallet } from "./monthly.ts";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getDatabasePool } from "@riic/platform-server/db";
import { compileFilterPolicy, parseFilterPolicy } from "../agent/filter-policy.ts";
import { activeAgentPolicies, billingTransaction } from "./agent-accounting.ts";
import { OFFICIAL_DEEPSEEK_MODEL, OFFICIAL_DEEPSEEK_PROVIDER, parseRatePolicy } from "./rate-policy.ts";
import { parseResourcePolicy } from "../agent/resource-policy.ts";
import { sumPoints, validPoints } from "./points.ts";
import { MIN_POINT_AMOUNT } from "../../billing-points.ts";

export class BillingAdminError extends Error {}
function numericBillingFields(row: Record<string, unknown>) {
  for (const key of ["points", "points_delta", "paid_points", "monthly_points", "held_paid_points", "held_monthly_points",
    "paid_points_after", "monthly_points_after", "held_paid", "held_monthly", "charged_points", "budget_points",
    "upstream_cost_rmb_fen", "charged_cost_rmb_fen"]) {
    if (row[key] != null) row[key] = Number(row[key]);
  }
  return row;
}
function field(value: unknown, name: string, max = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new BillingAdminError(`${name}不能为空，且不能超过 ${max} 字符。`);
  return value.trim();
}
async function audit(client: PoolClient, actor: string, action: string, target: string, reason: string, key: string, details: unknown) {
  await client.query(`INSERT INTO app.billing_admin_audit (id,actor_id,action,target,reason,idempotency_key,details) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [randomUUID(), actor, action, target, reason, key, JSON.stringify(details)]);
}
export async function billingOverview(from: Date, to?: Date) {
  const pool = getDatabasePool();
  const hasExplicitTo = to !== undefined;
  const effectiveTo = to ?? new Date();
  const [usage, orders, wallet, exceptions, series] = await Promise.all([
    pool.query(`SELECT count(*)::int AS runs,coalesce(sum(points),0)::text AS points,
      count(*) FILTER (WHERE upstream_cost_rmb_fen IS NULL)::int AS unknown_cost_runs,
      (coalesce(sum(upstream_cost_rmb_fen) FILTER (WHERE coalesce(metadata->>'billingVersion','') NOT IN ('4','5')),0)
        +coalesce((SELECT sum(upstream_rmb)*100 FROM app.agent_model_call WHERE created_at >= $1 AND (($3 AND created_at < $2) OR (NOT $3 AND created_at <= clock_timestamp()))),0))::text AS known_cost_fen
      FROM app.agent_usage WHERE created_at >= $1 AND (($3 AND created_at < $2) OR (NOT $3 AND created_at <= clock_timestamp()))`, [from, effectiveTo, hasExplicitTo]),
    pool.query(`SELECT count(*)::int AS paid_orders,coalesce(sum(amount_fen),0)::text AS paid_fen FROM app.billing_order WHERE status='paid' AND paid_at >= $1 AND (($3 AND paid_at < $2) OR (NOT $3 AND paid_at <= clock_timestamp()))`, [from, effectiveTo, hasExplicitTo]),
    pool.query(`SELECT coalesce(sum(paid_points),0)::text AS paid_points,
      coalesce(sum(CASE WHEN monthly_expires_at > now() THEN monthly_points ELSE 0 END),0)::text AS monthly_points,
      coalesce(sum(held_paid_points+held_monthly_points),0)::text AS reserved_points FROM app.billing_wallet`),
    pool.query(`SELECT count(*)::int AS open_reviews,
      count(*) FILTER (WHERE kind IN ('afdian_payment','alipay_payment'))::int AS open_payments
      FROM app.billing_review WHERE status='open'`),
    pool.query(`SELECT (created_at AT TIME ZONE 'Asia/Shanghai')::date::text AS day,count(*)::int AS runs,
      sum(points)::text AS points,count(*) FILTER (WHERE upstream_cost_rmb_fen IS NULL)::int AS unknown_cost_runs,
      sum(upstream_cost_rmb_fen)::text AS known_cost_fen FROM app.agent_usage WHERE created_at >= $1 AND (($3 AND created_at < $2) OR (NOT $3 AND created_at <= clock_timestamp())) GROUP BY 1 ORDER BY 1`, [from, effectiveTo, hasExplicitTo]),
  ]);
  return { ...usage.rows[0], ...orders.rows[0], ...wallet.rows[0], ...exceptions.rows[0], series: series.rows };
}
export function billingRange(params: URLSearchParams) {
  const to = params.get("to") ? new Date(params.get("to")!) : new Date();
  const from = params.get("from") ? new Date(params.get("from")!) : new Date(to.getTime() - 30 * 86400_000);
  if (!Number.isFinite(+from) || !Number.isFinite(+to) || +from >= +to || +to - +from > 366 * 86400_000) throw new BillingAdminError("日期范围应在一年以内。");
  return { from, to, hasExplicitTo: Boolean(params.get("to")) };
}
const listings = {
  usage: {
    from: `(SELECT coalesce(u.id,r.id) AS id,coalesce(u.user_id,r.user_id) AS user_id,coalesce(r.id,u.run_id) AS run_id,
    coalesce(u.tool_name,'agent_chat') AS tool_name,coalesce(r.state,u.status) AS status,coalesce(r.settlement,'legacy') AS settlement,coalesce(u.points,r.charged_points) AS points,
    u.input_tokens,u.output_tokens,u.cached_input_tokens,u.upstream_cost_rmb_fen,u.charged_cost_rmb_fen,
    coalesce(r.created_at,u.created_at) AS created_at,u.metadata FROM app.agent_usage u FULL JOIN app.agent_run r ON r.id=u.id) t LEFT JOIN public."user" owner ON owner.id=t.user_id`,
    select: "t.*,owner.email",
    q: "concat_ws(' ',t.id,t.run_id,t.user_id,owner.email)",
    status: "t.status",
    time: "t.created_at",
  },
  wallets: {
    from: 'app.billing_wallet t JOIN public."user" u ON u.id=t.user_id',
    select: "t.user_id,u.name,u.email,t.paid_points,t.monthly_points,t.monthly_expires_at,t.held_paid_points,t.held_monthly_points,t.updated_at",
    q: "t.user_id || ' ' || u.name || ' ' || u.email",
    status: "''",
    time: "t.updated_at",
  },
  ledger: {
    from: 'app.billing_ledger t LEFT JOIN public."user" u ON u.id=t.user_id',
    select: "t.*,u.email",
    q: "concat_ws(' ',t.id,t.user_id,t.reference_id,u.email)",
    status: "t.kind",
    time: "t.created_at",
  },
  orders: {
    from: 'app.billing_order t LEFT JOIN public."user" u ON u.id=t.user_id LEFT JOIN app.billing_refund_registration f ON f.order_id=t.id',
    select: `t.id,t.user_id,u.email,t.product_id,t.provider,t.status,t.amount_fen,t.points,t.quantity,t.custom_order_id,
      t.provider_order_id,t.created_at,t.paid_at,f.created_at AS refund_registered_at,f.reason AS refund_reason,
      (t.status='paid' AND f.order_id IS NULL AND EXISTS (
        SELECT 1 FROM app.billing_payment p WHERE p.provider=t.provider AND p.provider_order_id=t.provider_order_id
          AND p.order_id=t.id AND p.amount_fen=t.amount_fen AND p.status='fulfilled'
      )) AS can_register_refund`,
    q: "concat_ws(' ',t.id,t.user_id,t.custom_order_id,t.provider_order_id,u.email)",
    status: "t.status",
    time: "t.created_at",
  },
  payments: {
    from: `app.billing_review t
      LEFT JOIN app.billing_payment p ON p.id=coalesce(t.evidence->>'paymentId',substring(t.id FROM '^payment:(.+)$'))
      LEFT JOIN app.billing_order o ON o.custom_order_id=p.custom_order_id AND o.provider=p.provider
      LEFT JOIN public."user" hint ON hint.id=o.user_id`,
    select: `t.*,p.id AS payment_id,p.provider,coalesce(p.provider_order_id,t.evidence->>'trade') AS provider_order_id,
      coalesce(p.custom_order_id,t.evidence->>'customOrderId') AS custom_order_id,p.amount_fen,p.quantity,
      t.evidence->>'reason' AS reason,o.user_id AS reference_user_id,hint.email AS reference_email_hint,o.product_id`,
    q: "concat_ws(' ',p.provider_order_id,p.custom_order_id,o.user_id,hint.email,t.evidence->>'trade',t.evidence->>'reason')",
    status: "t.status", time: "t.created_at",
  },
  reviews: {
    from: `app.billing_review t
    LEFT JOIN app.agent_run r ON r.id=t.run_id
    LEFT JOIN public."user" u ON u.id=r.user_id`,
    select: "t.*,r.user_id,u.email",
    q: "concat_ws(' ',t.id,t.run_id,t.evidence->>'trade',t.evidence->>'customOrderId',r.user_id,u.email)",
    status: "t.status",
    time: "t.created_at",
  },
  audit: {
    from: 'app.billing_admin_audit t LEFT JOIN public."user" u ON u.id=t.actor_id',
    select: "t.*,u.email AS actor_email",
    q: "concat_ws(' ',t.id,t.target,t.actor_id,u.email)",
    status: "t.action",
    time: "t.created_at",
  },
  filters: {
    from: 'app.agent_filter_event t LEFT JOIN public."user" u ON u.id=t.user_id',
    select: "t.*,u.email",
    q: "concat_ws(' ',t.request_id,t.user_id,u.email)",
    status: "t.stage",
    time: "t.created_at",
  },
  attempts: {
    from: "app.agent_gateway_usage t",
    select: "t.*",
    q: "t.id || ' ' || coalesce(t.call_id,'') || ' ' || t.session_id",
    status: "t.provider",
    time: "t.created_at",
  },
} as const;
/** Do one lookup per results page. A provider account can pay for different
 * people, so this hint must never be used to assign or fulfill an order. */
async function addHistoryHints(rows: Record<string, unknown>[]) {
  const missing = rows.filter(row => row.provider === "afdian" && row.status === "open"
    && row.reason === "missing_reference" && !row.custom_order_id && row.payment_id);
  if (!missing.length) return;
  const result = await getDatabasePool().query<{ payment_id: string; user_id: string }>(`
    SELECT p.id AS payment_id, min(o.user_id) AS user_id
    FROM app.billing_payment p
    JOIN app.billing_payment prior ON prior.provider='afdian' AND prior.status='fulfilled'
      AND prior.evidence->>'providerBuyerId'=p.evidence->>'providerBuyerId'
    LEFT JOIN app.billing_order o ON o.id=prior.order_id AND o.provider=prior.provider
      AND o.status='paid' AND o.provider_order_id=prior.provider_order_id AND o.amount_fen=prior.amount_fen
      AND o.custom_order_id=prior.evidence->>'customOrderId'
    WHERE p.id=ANY($1::text[]) AND p.provider='afdian' AND p.status='review' AND p.custom_order_id IS NULL
      AND (p.evidence->>'providerBuyerId') ~ '^[a-zA-Z0-9_-]{1,128}$'
    GROUP BY p.id
    HAVING count(*)=count(o.id) AND count(DISTINCT o.user_id)=1 AND min(o.paid_at) <= p.created_at`,
    [missing.map(row => row.payment_id)]);
  const hints = new Map(result.rows.map(row => [row.payment_id, row.user_id]));
  for (const row of missing) row.history_user_hint = hints.get(String(row.payment_id)) ?? null;
}

export async function listBilling(section: string, params: URLSearchParams) {
  if (!Object.hasOwn(listings, section)) throw new BillingAdminError("未知记录类型。");
  const config = listings[section as keyof typeof listings];
  const page = Number(params.get("page") || "1");
  if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) throw new BillingAdminError("页码无效。");
  const { from, to } = billingRange(params);
  const hasExplicitTo = Boolean(params.get("to"));
  const q = (params.get("q") ?? "").trim().slice(0, 200); const status = (params.get("status") ?? "").slice(0, 80);
  const queueFilter = section === "payments" ? "t.kind IN ('afdian_payment','alipay_payment') AND "
    : section === "reviews" && params.get("queue") === "agent"
    ? "t.kind NOT IN ('afdian_payment','alipay_payment') AND " : "";
  const where = `WHERE ${queueFilter}($1='' OR (${config.q}) ILIKE '%' || $1 || '%') AND ($2='' OR ${config.status}=$2)
    AND ($5 OR (${config.time} >= $3 AND (($6 AND ${config.time} < $4) OR (NOT $6 AND ${config.time} <= clock_timestamp()))))`;
  const values = [q, status, from, to, section === "wallets" || (section === "payments" && !hasExplicitTo && !params.get("from")), hasExplicitTo];
  const pool = getDatabasePool();
  const [rows, count] = await Promise.all([
    pool.query(`SELECT ${config.select} FROM ${config.from} ${where} ORDER BY ${config.time} DESC LIMIT 25 OFFSET $7`, [...values, (page - 1) * 25]),
    pool.query(`SELECT count(*)::int AS total FROM ${config.from} ${where}`, values),
  ]);
  if (section === "payments") await addHistoryHints(rows.rows);
  return { rows: rows.rows.map(numericBillingFields), total: count.rows[0].total, page, pages: Math.max(1, Math.ceil(count.rows[0].total / 25)) };
}
export async function billingRunDetail(id: string) {
  const pool = getDatabasePool();
  const [runs, calls, tools, ledger, reviews] = await Promise.all([
    pool.query("SELECT * FROM app.agent_run WHERE id=$1", [id]),
    pool.query("SELECT * FROM app.agent_model_call WHERE run_id=$1 ORDER BY step", [id]),
    pool.query("SELECT * FROM app.agent_tool_charge WHERE run_id=$1 ORDER BY created_at", [id]),
    pool.query("SELECT * FROM app.billing_ledger WHERE reference_id=$1 ORDER BY created_at", [id]),
    pool.query("SELECT * FROM app.billing_review WHERE run_id=$1 ORDER BY created_at", [id]),
  ]);
  return { run: runs.rows[0] ? numericBillingFields(runs.rows[0]) : null, calls: calls.rows.map(numericBillingFields), tools: tools.rows, ledger: ledger.rows.map(numericBillingFields), reviews: reviews.rows };
}
export async function adjustBilling(actor: string, input: unknown) {
  const body = input as Record<string, unknown>;
  const userId = field(body?.userId, "用户 ID"); const reason = field(body.reason, "操作原因", 500);
  const key = field(body.idempotencyKey, "操作 ID", 128); const action = field(body.action, "操作");
  const points = Number(body.points);
  if (!["credit", "debit", "refund"].includes(action) || !validPoints(points) || points < MIN_POINT_AMOUNT || points > 100_000) throw new BillingAdminError("积分必须在 0.0001–100000 之间，最多保留 4 位小数。");
  const referenceId = action === "refund" ? field(body.referenceId, "原扣费流水 ID") : null;
  const providerOrderId = body.providerOrderId ? field(body.providerOrderId, "爱发电交易号", 128) : null;
  if (providerOrderId && action !== "credit") throw new BillingAdminError("爱发电付款关联仅用于补入永久积分。");
  const fingerprint = createHash("sha256").update(JSON.stringify({ userId, reason, action, points, referenceId, ...(providerOrderId ? { providerOrderId } : {}) })).digest("hex");
  return billingTransaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`admin-billing:${key}`]);
    const prior = await client.query("SELECT details FROM app.billing_admin_audit WHERE idempotency_key=$1", [key]);
    if (prior.rowCount) {
      if (prior.rows[0].details.fingerprint !== fingerprint) throw new BillingAdminError("相同操作 ID 不能用于不同操作。");
      return { ...prior.rows[0].details, duplicate: true };
    }
    // Prior requests above stay idempotent. New payment-linked adjustments must
    // verify and fulfil the original product, quantity and owner in one transaction.
    if (providerOrderId) throw new BillingAdminError("请在资金异常中核验补单，禁止用普通调账认领交易。");
    if (!(await client.query('SELECT id FROM public."user" WHERE id=$1', [userId])).rowCount) throw new BillingAdminError("用户不存在。");
    await client.query("INSERT INTO app.billing_wallet (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
    await syncMonthlyWallet(client, userId);
    const wallet = (await client.query("SELECT *, clock_timestamp() AS db_now FROM app.billing_wallet WHERE user_id=$1 FOR UPDATE", [userId])).rows[0];
    for (const key of ["paid_points", "monthly_points", "held_paid_points", "held_monthly_points"]) wallet[key] = Number(wallet[key]);
    let paid = action === "debit" ? -points : points; let monthly = 0; let expiredPoints = 0;
    let monthlyExpiresAt = wallet.monthly_expires_at;
    if (action === "refund") {
      const original = (await client.query("SELECT * FROM app.billing_ledger WHERE id=$1 AND user_id=$2 FOR UPDATE", [referenceId, userId])).rows[0];
      if (!original || original.points_delta >= 0 || !["agent_settlement", "admin_debit", "agent_tool", "agent_token", "token_settlement", "tool_charge"].includes(original.kind)) throw new BillingAdminError("仅支持退还有明确扣费依据的消费流水。");
      if (original.kind === "tool_charge" && (await client.query("SELECT id FROM app.billing_ledger WHERE kind='tool_refund' AND reference_type='agent_usage' AND reference_id=$1", [original.reference_id])).rowCount) throw new BillingAdminError("失败工具的积分已自动退还，不能重复退款。");
      const refunds = (await client.query("SELECT coalesce(sum((metadata->>'requestedPoints')::numeric),0) AS points,coalesce(sum((metadata->>'paidPoints')::numeric),0) AS paid FROM app.billing_ledger WHERE kind='admin_refund' AND reference_id=$1", [referenceId])).rows[0];
      if (sumPoints(points, refunds.points) > -original.points_delta) throw new BillingAdminError("累计退还积分不能超过原扣费积分。");
      const meta = original.metadata ?? {};
      if (!validPoints(meta.paidPoints) || !validPoints(meta.monthlyPoints)) throw new BillingAdminError("旧流水缺少分桶依据，需先通过对账确认，不能自动退还。");
      paid = Math.min(points, Math.max(0, sumPoints(meta.paidPoints, -Number(refunds.paid)))); monthly = sumPoints(points, -paid);
      if (monthly) {
        const expiry = meta.monthlyExpiresAt ? new Date(meta.monthlyExpiresAt) : null;
        if (!expiry || !Number.isFinite(+expiry)) throw new BillingAdminError("原月卡有效期缺失，不能自动退还。");
        if (+expiry <= +(wallet.db_now ?? Date.now())) { expiredPoints = monthly; monthly = 0; }
        else if (wallet.monthly_points > 0 && +new Date(wallet.monthly_expires_at) !== +expiry) throw new BillingAdminError("月卡有效期已变化，请在对账中处理；不能延长原退款积分有效期。");
        else monthlyExpiresAt = expiry;
      }
    }
    if (sumPoints(wallet.paid_points, paid) < wallet.held_paid_points) throw new BillingAdminError("可用永久积分不足；预留积分不能补扣。");
    await client.query("UPDATE app.billing_wallet SET paid_points=paid_points+$2,monthly_points=monthly_points+$3,monthly_expires_at=$4,updated_at=now() WHERE user_id=$1", [userId, paid, monthly, monthlyExpiresAt]);
    const id = randomUUID();
    const details = { fingerprint, ledgerId: id, requestedPoints: points, paidPoints: Math.abs(paid), monthlyPoints: monthly, monthlyExpiresAt, expiredPoints, reason };
    await client.query(`INSERT INTO app.billing_ledger (id,user_id,kind,points_delta,paid_points_after,monthly_points_after,reference_type,reference_id,idempotency_key,metadata)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id,userId,`admin_${action}`,sumPoints(paid,monthly),sumPoints(wallet.paid_points,paid),sumPoints(wallet.monthly_points,monthly),referenceId ? "billing_ledger" : "admin",referenceId ?? actor,`admin:${key}`,JSON.stringify(details)]);
    await audit(client, actor, action, userId, reason, key, details);
    return details;
  });
}
export async function getAgentPolicies() {
  await activeAgentPolicies();
  const pool = getDatabasePool();
  const [versions, gateway] = await Promise.all([pool.query("SELECT * FROM app.agent_policy_version WHERE kind IN ('rates','filter') ORDER BY created_at DESC LIMIT 100"), pool.query("SELECT * FROM app.agent_gateway_status ORDER BY id")]);
  return { versions: versions.rows, gateway: gateway.rows };
}
export async function changeAgentPolicy(actor: string, input: unknown) {
  const body = input as Record<string, unknown>;
  const reason = field(body?.reason, "变更原因", 500); const action = field(body.action, "操作");
  const kind = field(body.kind, "配置类型");
  if (!["rates", "filter", "resources"].includes(kind) || !["draft", "publish", "rollback"].includes(action)) throw new BillingAdminError("配置操作无效。");
  return billingTransaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('riic-agent-policy'))");
    const active = (await client.query("SELECT * FROM app.agent_policy_version WHERE kind=$1 AND status='active'", [kind])).rows[0];
    if (body.expectedActive !== active?.id) throw new BillingAdminError("配置已更新，请刷新后重试。");
    let payload = body.payload; let id: string;
    if (action === "publish") {
      const draft = (await client.query("SELECT * FROM app.agent_policy_version WHERE id=$1 AND kind=$2 AND status='draft'", [body.id, kind])).rows[0];
      if (!draft) throw new BillingAdminError("草稿不存在或已经发布。");
      payload = draft.payload; id = draft.id;
    } else {
      if (action === "rollback") {
        const old = (await client.query("SELECT payload FROM app.agent_policy_version WHERE id=$1 AND kind=$2", [body.id, kind])).rows[0];
        if (!old) throw new BillingAdminError("回滚版本不存在。"); payload = old.payload;
      }
      try { payload = kind === "rates" ? parseRatePolicy(payload) : kind === "resources" ? parseResourcePolicy(payload) : parseFilterPolicy(payload); }
      catch { throw new BillingAdminError("配置格式无效，请检查费率、词条或规则上限。"); }
      const version = (await client.query("SELECT coalesce(max(version),0)+1 AS version FROM app.agent_policy_version WHERE kind=$1", [kind])).rows[0].version;
      id = `${kind}:${version}`;
      await client.query("INSERT INTO app.agent_policy_version (id,kind,version,payload,author_id) VALUES ($1,$2,$3,$4,$5)", [id,kind,version,JSON.stringify(payload),actor]);
    }
    if (action !== "draft") {
      if (kind === "rates") {
        let rates;
        try { rates = parseRatePolicy(payload); } catch { throw new BillingAdminError("费率版本校验失败，未发布。"); }
        if (process.env.AGENT_GATEWAY_OFFICIAL_FALLBACK_ENABLED === "1" &&
          !rates.models.some(rate => rate.provider === OFFICIAL_DEEPSEEK_PROVIDER && rate.model === OFFICIAL_DEEPSEEK_MODEL)) {
          throw new BillingAdminError("已配置官网兜底，发布或回滚的费率必须包含官网模型；撤销兜底后才能恢复旧费率。");
        }
      }
      if (kind === "resources") {
        try { parseResourcePolicy(payload); } catch { throw new BillingAdminError("资源版本校验失败，未发布。"); }
      }
      await client.query("UPDATE app.agent_policy_version SET status='retired' WHERE kind=$1 AND status='active'", [kind]);
      await client.query("UPDATE app.agent_policy_version SET status='active',published_at=now() WHERE id=$1", [id]);
    }
    await audit(client, actor, `policy_${action}`, id, reason, randomUUID(), { previous: active?.id });
    return { id, status: action === "draft" ? "draft" : "active" };
  });
}
export async function testAgentFilter(input: unknown) {
  const body = input as Record<string, unknown>;
  const text = typeof body?.text === "string" ? body.text : "";
  if (text.length > 8000) throw new BillingAdminError("测试文本不能超过 8000 字符。");
  const filter = compileFilterPolicy(body.policy);
  return { matches: filter.inspect(text), masked: filter.mask(text) };
}
export async function resolveBillingReview(actor: string, input: unknown) {
  const body = input as Record<string, unknown>; const id = field(body?.id, "对账记录");
  const reason = field(body.reason, "处理依据", 1000);
  const resolution = field(body.resolution, "处理方式");
  if (!["platform_absorbed", "verified", "adjusted"].includes(resolution)) throw new BillingAdminError("处理方式无效。");
  return billingTransaction(async client => {
    // Payment processing locks payment before review; keep the same order here.
    const review = (await client.query("SELECT kind,evidence FROM app.billing_review WHERE id=$1", [id])).rows[0];
    const paymentId = review?.evidence?.paymentId ?? (id.startsWith("payment:") ? id.slice(8) : null);
    if (["afdian_payment", "alipay_payment"].includes(review?.kind)) await client.query("SELECT id FROM app.billing_payment WHERE id=$1 FOR UPDATE", [paymentId]);
    const row = (await client.query("SELECT * FROM app.billing_review WHERE id=$1 FOR UPDATE", [id])).rows[0];
    if (!row) throw new BillingAdminError("对账记录不存在。");
    if (row.status !== "open") return { duplicate: true };
    const ledgerId = resolution === "adjusted" ? field(body.ledgerId, "调账流水") : null;
    if (["afdian_payment", "alipay_payment"].includes(row.kind)) {
      const payment = (await client.query("SELECT * FROM app.billing_payment WHERE id=$1 FOR UPDATE", [paymentId])).rows[0];
      if (!payment) throw new BillingAdminError("付款记录不存在。");
      if (row.kind === "alipay_payment" && ledgerId) throw new BillingAdminError("支付宝补单请使用付款核验。");
      if (ledgerId && !(await client.query("SELECT id FROM app.billing_ledger WHERE id=$1 AND kind='admin_credit' AND points_delta>0 AND (metadata->>'providerOrderId'=$2 OR (reference_type='afdian_order' AND reference_id=$2))", [ledgerId,payment.provider_order_id])).rowCount) throw new BillingAdminError("调账流水必须明确关联此付款交易号。");
      await client.query("UPDATE app.billing_payment SET status='closed',updated_at=now() WHERE id=$1 AND status<>'fulfilled'", [paymentId]);
      await client.query(`UPDATE app.billing_order SET status='cancelled',updated_at=now()
        WHERE provider=$1 AND custom_order_id=$2
        AND (status='review' OR (product_kind IS NULL AND status IN ('pending','expired')))
        AND NOT EXISTS (SELECT 1 FROM app.billing_payment WHERE provider=$1 AND custom_order_id=$2 AND status='review')`,
        [payment.provider, payment.custom_order_id]);
    } else if (ledgerId && !(await client.query("SELECT l.id FROM app.billing_ledger l JOIN app.agent_run r ON r.user_id=l.user_id WHERE l.id=$1 AND r.id=$2 AND l.kind LIKE 'admin_%'", [ledgerId,row.run_id])).rowCount) throw new BillingAdminError("调账流水与用户不匹配。");
    await client.query("UPDATE app.billing_review SET status='resolved',resolution=$2,actor_id=$3,resolved_at=now() WHERE id=$1", [id,JSON.stringify({ resolution, reason, ledgerId }),actor]);
    await audit(client, actor, "review_resolve", id, reason, `review:${id}`, { resolution, ledgerId });
    return { resolved: true };
  });
}

export async function recoverBillingPayment(actor: string, input: unknown) {
  const body = input as Record<string, unknown>;
  const paymentId = field(body?.paymentId, "付款记录");
  const reference = field(body.reference, "网站订单号", 64);
  const targetUserId = field(body.targetUserId, "核验后的网站用户 ID");
  const reason = field(body.reason, "核验依据", 500);
  if (!/^riic-[0-9a-f]{24}$/.test(reference)) throw new BillingAdminError("网站订单号无效。");
  try {
    return await recoverPayment({ actor, paymentId, targetUserId, reference, reason });
  } catch (error) {
    if (error instanceof BillingError) throw new BillingAdminError(error.message);
    throw error;
  }
}

/** Exactly one registration per paid order. Never reverse the wallet or report a cash refund. */
export async function registerBillingRefund(actor: string, input: unknown) {
  const body = input as Record<string, unknown>;
  const orderId = field(body?.orderId, "网站订单");
  const reason = field(body.reason, "退款登记原因", 500);
  return billingTransaction(async client => {
    const { rows: [order] } = await client.query(`SELECT o.amount_fen FROM app.billing_order o JOIN app.billing_payment p
      ON p.order_id=o.id AND p.provider=o.provider AND p.provider_order_id=o.provider_order_id AND p.amount_fen=o.amount_fen
      WHERE o.id=$1 AND o.status='paid' AND p.status='fulfilled' FOR UPDATE OF o`, [orderId]);
    if (!order) throw new BillingAdminError("仅已核验且已付款的订单可登记退款。");
    const inserted = await client.query(`INSERT INTO app.billing_refund_registration(order_id,actor_id,reason,amount_fen)
      VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [orderId, actor, reason, order.amount_fen]);
    if (inserted.rowCount) await audit(client, actor, "refund_registered", orderId, reason, "register-refund:" + orderId, { amountFen: order.amount_fen });
    return { registered: true, duplicate: !inserted.rowCount };
  });
}
