import "@tanstack/react-start/server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { getDatabase } from "@riic/platform-server/db";
import {
  billingAdminAudit, billingLedger, billingOrder, billingPayment, billingReview, billingWallet,
} from "@riic/platform-server/db/schema";
import { findAfdianOrderByOutTradeNo, type AfdianOrder } from "./afdian.ts";
import { BillingError } from "./billing-error.ts";
import { afdianPlanId, billingProduct, billingTestProductEnabled } from "./config.ts";
import { lockCurrentWallet, schedulePasses } from "./monthly.ts";
import { afdianPaymentFacts, type PaymentSource, type VerifiedPayment } from "./payment-facts.ts";
import { sumPoints } from "./points.ts";

type Tx = Parameters<Parameters<ReturnType<typeof getDatabase>["transaction"]>[0]>[0];
type Order = typeof billingOrder.$inferSelect;
type Payment = typeof billingPayment.$inferSelect;
type Manual = { actor: string; reference: string; targetUserId: string; reason: string; paymentId: string };
type Options = { source: PaymentSource; fulfillAfter?: Date };

function planSnapshot(order: Order) {
  if (order.providerProductId) return order.providerProductId;
  if (order.provider !== "afdian" || !order.paymentUrl) return null;
  try { return afdianPlanId(new URL(order.paymentUrl)); } catch { return null; }
}

function mismatch(order: Order, facts: VerifiedPayment, manual: boolean) {
  if (order.provider !== facts.provider) return "channel_mismatch";
  if (order.providerOrderId && order.providerOrderId !== facts.trade) return "duplicate_trade_for_order";
  if (order.status !== "pending" && order.status !== "expired" && !(manual && order.status === "review")) return "order_not_payable";
  if (!facts.planId || facts.planId !== planSnapshot(order)) return "plan_mismatch";
  if (facts.provider === "afdian" && !facts.quantity) return "invalid_quantity";
  if ((order.unitAmountFen ?? order.amountFen) * (facts.quantity ?? order.quantity) !== facts.amountFen
    || (facts.provider === "alipay" && order.amountFen !== facts.amountFen)) return "amount_mismatch";
  if (!(order.productKind ?? billingProduct(order.productId)?.kind)) return "unknown_product";
  return null;
}

async function grant(tx: Tx, order: Order, trade: string, quantity: number) {
  const kind = order.productKind ?? billingProduct(order.productId)?.kind;
  const unitPoints = order.unitPoints ?? order.points;
  const points = unitPoints * quantity;
  const amountFen = (order.unitAmountFen ?? order.amountFen) * quantity;
  const durationDays = order.durationDays ?? billingProduct(order.productId)?.durationDays;
  if (points <= 0 || (kind !== "topup" && kind !== "monthly")) {
    throw new BillingError("invalid_product", "订单商品快照不可用。");
  }
  await tx.insert(billingWallet).values({ userId: order.userId }).onConflictDoNothing();
  const wallet = await lockCurrentWallet(tx, order.userId);
  if (kind === "monthly") {
    if (!durationDays || durationDays < 1) throw new BillingError("invalid_product", "月卡时长无效。");
    await schedulePasses(tx, wallet, order.id, quantity, unitPoints, durationDays);
  } else {
    const paidPoints = sumPoints(wallet.paidPoints, points);
    await tx.update(billingWallet).set({ paidPoints, updatedAt: wallet.dbNow }).where(eq(billingWallet.userId, order.userId));
    // A duplicate ledger key must roll back the entire wallet write.
    await tx.insert(billingLedger).values({
      id: randomUUID(), userId: order.userId, kind: "topup", pointsDelta: points,
      paidPointsAfter: paidPoints, monthlyPointsAfter: wallet.monthlyPoints,
      referenceType: "billing_order", referenceId: order.id, idempotencyKey: `order:${order.id}`,
      metadata: { productId: order.productId, provider: order.provider, providerOrderId: trade, quantity },
    });
  }
  await tx.update(billingOrder).set({
    status: "paid", providerOrderId: trade, paidAt: wallet.dbNow, updatedAt: wallet.dbNow,
    productKind: kind, unitPoints, unitAmountFen: order.unitAmountFen ?? order.amountFen,
    durationDays, amountFen, points, quantity,
  }).where(eq(billingOrder.id, order.id));
}

async function recordReview(tx: Tx, payment: Payment, facts: VerifiedPayment, reason: string, order?: Order) {
  const id = "payment:" + payment.id;
  const evidence = { ...facts, reason, paymentId: payment.id, source: payment.firstSource ?? (payment.evidence as { source?: string }).source };
  await tx.update(billingPayment).set({ status: "review", updatedAt: sql`now()` }).where(eq(billingPayment.id, payment.id));
  await tx.insert(billingReview).values({ id, kind: facts.provider + "_payment", evidence }).onConflictDoNothing();
  if (order && order.provider === facts.provider && ["pending", "expired"].includes(order.status)
    && reason !== "provider_facts_conflict") {
    await tx.update(billingOrder).set({ status: "review", updatedAt: sql`now()` }).where(eq(billingOrder.id, order.id));
  }
  return { recorded: true, accepted: false, paymentId: payment.id, reason, idempotent: false };
}

async function alreadyCredited(tx: Tx, facts: VerifiedPayment) {
  const { rows } = await tx.execute<{ order_id: string | null }>(sql`
    SELECT id AS order_id FROM app.billing_order
      WHERE provider=${facts.provider} AND provider_order_id=${facts.trade} AND status IN ('paid','refunded')
    UNION ALL SELECT NULL FROM app.billing_ledger WHERE points_delta>0 AND (
      (metadata->>'providerOrderId'=${facts.trade} AND coalesce(metadata->>'provider','afdian')=${facts.provider})
      OR (${facts.provider}='afdian' AND reference_type='afdian_order' AND reference_id=${facts.trade}))
    LIMIT 1`);
  return rows[0];
}

async function finish(tx: Tx, paymentId: string, orderId: string | null, resolution: string, actor?: string) {
  await tx.update(billingPayment).set({ status: "fulfilled", orderId, updatedAt: sql`now()` })
    .where(eq(billingPayment.id, paymentId));
  await tx.update(billingReview).set({ status: "resolved", resolution, actorId: actor, resolvedAt: sql`now()` })
    .where(and(eq(billingReview.id, "payment:" + paymentId), eq(billingReview.status, "open")));
}

function conflict(payment: Payment, facts: VerifiedPayment) {
  const evidence = payment.evidence as { planId?: string; providerBuyerId?: string };
  return (payment.customOrderId && facts.customOrderId && payment.customOrderId !== facts.customOrderId)
    || (payment.amountFen != null && facts.amountFen != null && payment.amountFen !== facts.amountFen)
    || (payment.quantity && facts.quantity && payment.quantity !== facts.quantity)
    || (evidence.planId && facts.planId && evidence.planId !== facts.planId)
    || (evidence.providerBuyerId && facts.providerBuyerId && evidence.providerBuyerId !== facts.providerBuyerId);
}

/** Verified inputs only. Lock order is payment -> order -> wallet -> review.
 * Ambiguous payments are durable, while a transient failure rolls back every financial write. */
async function processPayment(facts: VerifiedPayment, options: Options, manual?: Manual) {
  const configured = facts.provider === "afdian" && process.env.AFDIAN_RECONCILE_FULFILL_AFTER?.trim();
  const cutoff = options.fulfillAfter ?? (configured ? new Date(configured) : undefined);
  if ((configured && !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(configured))
    || (cutoff && !Number.isFinite(+cutoff))) throw new Error("Invalid AFDIAN_RECONCILE_FULFILL_AFTER.");
  const evidence = { ...facts, source: options.source };
  const outcome = await getDatabase().transaction(async tx => {
    if (!manual) {
      await tx.insert(billingPayment).values({
        id: randomUUID(), provider: facts.provider, providerOrderId: facts.trade,
        customOrderId: facts.customOrderId, amountFen: facts.amountFen, providerStatus: facts.providerStatus,
        providerState: facts.state, quantity: facts.quantity, evidence, firstSource: options.source,
      }).onConflictDoNothing({ target: [billingPayment.provider, billingPayment.providerOrderId] });
    }
    const [payment] = await tx.select().from(billingPayment).where(and(
      eq(billingPayment.provider, facts.provider), eq(billingPayment.providerOrderId, facts.trade),
    )).for("update");
    const reject = (reason: string): never => { throw new BillingError("order_not_payable", "付款无法补单：" + reason); };
    if (!payment || (manual && payment.id !== manual.paymentId)) return reject("payment_not_found");
    const result = { recorded: true, paymentId: payment.id, idempotent: true };
    if (manual) {
      if (payment.status !== "review") return reject("payment_not_in_review");
      const [review] = await tx.select().from(billingReview).where(and(
        eq(billingReview.id, "payment:" + payment.id), eq(billingReview.status, "open"),
        eq(billingReview.kind, facts.provider + "_payment")));
      if (!review) return reject("review_not_open");
    }
    if (payment.status === "closed") return { ...result, accepted: false };
    if (payment.status === "fulfilled") {
      // A verified replay is idempotent only for the same facts. Do not acknowledge
      // a conflicting notification or change the original successful transaction.
      if (conflict(payment, facts) || (facts.provider === "alipay" && (payment.customOrderId !== facts.customOrderId
        || payment.amountFen !== facts.amountFen || facts.amountFen == null))) {
        return { ...result, accepted: false, reason: "provider_facts_conflict" };
      }
      return { ...result, accepted: true };
    }
    if (!facts.success) {
      if (manual) return reject("payment_not_success");
      return { ...result, accepted: false, reason: "payment_not_success" };
    }
    const reference = manual?.reference ?? facts.customOrderId;
    const prior = await alreadyCredited(tx, facts);
    if (prior) {
      if (manual) return reject("previously_fulfilled");
      await finish(tx, payment.id, prior.order_id, "previously_fulfilled");
      return { ...result, accepted: true };
    }
    const [order] = reference ? await tx.select().from(billingOrder)
      .where(eq(billingOrder.customOrderId, reference)).for("update") : [];
    if (manual && (order?.userId !== manual.targetUserId
      || (payment.customOrderId && payment.customOrderId !== reference)
      || (facts.customOrderId && facts.customOrderId !== reference))) return reject("reference_conflict");
    // A legacy payment may already have been manually credited while its order stayed pending.
    // Do not grant a second trade to that order or silently bypass an unresolved older review.
    if (order && !order.productKind && order.provider === facts.provider) {
      const { rows } = await tx.execute(sql`SELECT id FROM app.billing_payment
        WHERE provider=${facts.provider} AND custom_order_id=${order.customOrderId} AND id<>${payment.id}
        AND (status='fulfilled' OR (status='review' AND ${!manual})) LIMIT 1`);
      if (rows.length) {
        if (manual) return reject("duplicate_trade_for_order");
        return recordReview(tx, payment, facts, "duplicate_trade_for_order", order);
      }
    }
    const historical = !manual && facts.provider === "afdian" && order && cutoff && order.createdAt < cutoff;
    const scanOnly = !manual && facts.provider === "afdian" && !cutoff && options.source !== "webhook";
    // Never re-open historical cases automatically. A webhook racing the first read-only
    // scan may complete a newly created order if the scan was the only reason for review.
    let allowAfterScan = false;
    if (!manual && payment.status === "review") {
      const [review] = await tx.select().from(billingReview).where(eq(billingReview.id, "payment:" + payment.id));
      allowAfterScan = Boolean(order?.productKind && options.source === "webhook" && !historical
        && review?.status === "open" && (review.evidence as { reason?: string }).reason === "scan_only_requires_webhook");
      if (!allowAfterScan) return { ...result, accepted: false, reason: "payment_in_review" };
    }
    const reason = conflict(payment, facts) ? "provider_facts_conflict"
      : facts.problem ?? (!reference ? "missing_reference" : !order ? "order_not_found"
        : facts.amountFen == null || facts.amountFen <= 0 ? "invalid_amount"
        : mismatch(order, facts, Boolean(manual) || allowAfterScan) ?? (historical ? "historical_payment_requires_review"
          : scanOnly ? "scan_only_requires_webhook" : null));
    if (reason || !order) {
      if (manual) return reject(reason ?? "order_not_found");
      return recordReview(tx, payment, facts, reason ?? "order_not_found", order);
    }
    const quantity = facts.quantity ?? order.quantity;
    await grant(tx, order, facts.trade, quantity);
    await tx.update(billingPayment).set({
      providerState: facts.state, providerStatus: facts.providerStatus, quantity, amountFen: facts.amountFen,
      customOrderId: order.customOrderId, firstSource: sql`coalesce(first_source, evidence->>'source', ${options.source})`,
    }).where(eq(billingPayment.id, payment.id));
    if (manual) {
      await tx.insert(billingAdminAudit).values({
        id: randomUUID(), actorId: manual.actor, action: "payment_recover", target: order.id, reason: manual.reason,
        idempotencyKey: "recover:" + payment.id, details: { paymentId: payment.id, quantity, userId: order.userId, amountFen: facts.amountFen },
      });
    }
    await finish(tx, payment.id, order.id, manual ? JSON.stringify({ resolution: "recovered", reason: manual.reason }) : "automatically_fulfilled", manual?.actor);
    return { ...result, accepted: true, idempotent: false };
  });
  if (!outcome.accepted && !outcome.idempotent && "reason" in outcome) {
    console.warn(JSON.stringify({ event: "billing_payment_review", provider: facts.provider, reason: outcome.reason, source: options.source }));
  }
  return outcome;
}

export function processAfdianPayment(order: AfdianOrder, options: Options = { source: "webhook" }) {
  return processPayment(afdianPaymentFacts(order), options);
}

export function processAlipayPayment(facts: VerifiedPayment, source: PaymentSource) {
  if (facts.provider !== "alipay" || !facts.success) throw new Error("Expected verified Alipay payment.");
  return processPayment(facts, { source });
}

export async function recoverPayment(manual: Manual) {
  const [payment] = await getDatabase().select().from(billingPayment).where(eq(billingPayment.id, manual.paymentId));
  if (!payment || payment.status !== "review") throw new BillingError("order_not_payable", "付款不在待处理队列。");
  if (payment.provider === "afdian") {
    const verified = await findAfdianOrderByOutTradeNo(payment.providerOrderId);
    if (!verified) throw new BillingError("order_not_payable", "未查到可核验的爱发电付款。");
    return processPayment(afdianPaymentFacts(verified), { source: "manual" }, manual);
  }
  const facts = payment.evidence as VerifiedPayment;
  if (payment.provider !== "alipay" || facts.provider !== "alipay" || !facts.success || !payment.customOrderId) {
    throw new BillingError("order_not_payable", "缺少支付宝付款依据。");
  }
  return processPayment(facts, { source: "manual" }, manual);
}

/** Admin-only local simulator. Never simulate a real Alipay order. */
export async function fulfillBillingOrder(input: { orderId: string; userId: string; amountFen: number; providerOrderId: string }) {
  return getDatabase().transaction(async tx => {
    const [order] = await tx.select().from(billingOrder).where(and(eq(billingOrder.id, input.orderId),
      eq(billingOrder.userId, input.userId))).for("update");
    if (!order || order.provider !== "afdian" || input.providerOrderId !== "prototype-" + order.id || input.amountFen !== order.amountFen
      || !billingTestProductEnabled()) {
      throw new BillingError("order_not_payable", "无法模拟此订单。");
    }
    if (order.status === "paid" && order.providerOrderId === input.providerOrderId) return { idempotent: true };
    if (order.status !== "pending" || !order.productKind || order.hiddenAt || !order.expiresAt || +order.expiresAt <= Date.now()) {
      throw new BillingError("order_not_payable", "订单状态已变更。");
    }
    await grant(tx, order, input.providerOrderId, order.quantity);
    return { idempotent: false };
  });
}
