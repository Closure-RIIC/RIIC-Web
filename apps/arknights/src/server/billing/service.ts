import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import { PENDING_ORDER_VISIBLE_MS } from "@/billing-order-visibility";

import { getDatabase } from "@riic/platform-server/db";
import { agentUsage, billingCdk, billingLedger, billingOrder, billingPayment, billingReview, billingWallet } from "@riic/platform-server/db/schema";
import { afdianCheckoutUrl, billingProduct, billingTestProductEnabled, type BillingProduct } from "./config";
import { cdkAvailability, hashCdk, randomCdk, validCdk } from "./cdk";
import { sumPoints } from "./points.ts";

export type BillingWalletView = {
  paidPoints: number;
  monthlyPoints: number;
  monthlyExpiresAt: string | null;
  totalPoints: number;
  reservedPoints: number;
};

export class BillingError extends Error {
  constructor(public readonly code: "invalid_product" | "insufficient_points" | "order_not_payable" | "invalid_cdk" | "checkout_unavailable", message: string) {
    super(message);
    this.name = "BillingError";
  }
}

type LockedWallet = {
  paidPoints: number;
  monthlyPoints: number;
  monthlyExpiresAt: Date | null;
  monthlyExpired?: boolean;
  dbNow: Date;
  heldPaidPoints?: number;
  heldMonthlyPoints?: number;
};

type BillingTransaction = Parameters<Parameters<ReturnType<typeof getDatabase>["transaction"]>[0]>[0];

function viewWallet(wallet: LockedWallet): BillingWalletView {
  const monthlyActive = Boolean(wallet.monthlyExpiresAt)
    && !(wallet.monthlyExpired ?? (wallet.monthlyExpiresAt!.getTime() <= Date.now()));
  const monthlyPoints = monthlyActive ? wallet.monthlyPoints : 0;
  return {
    paidPoints: wallet.paidPoints,
    monthlyPoints,
    monthlyExpiresAt: monthlyActive ? wallet.monthlyExpiresAt!.toISOString() : null,
    totalPoints: sumPoints(Math.max(0, sumPoints(wallet.paidPoints, -(wallet.heldPaidPoints ?? 0))), Math.max(0, sumPoints(monthlyPoints, -(wallet.heldMonthlyPoints ?? 0)))),
    reservedPoints: sumPoints(wallet.heldPaidPoints ?? 0, wallet.heldMonthlyPoints ?? 0),
  };
}

async function ensureWallet(tx: BillingTransaction, userId: string): Promise<void> {
  await tx.insert(billingWallet).values({ userId }).onConflictDoNothing({ target: billingWallet.userId });
}

async function lockWallet(tx: BillingTransaction, userId: string): Promise<LockedWallet> {
  const result = await tx.execute(sql`
    SELECT "paid_points" AS "paidPoints", "monthly_points" AS "monthlyPoints", "monthly_expires_at" AS "monthlyExpiresAt",
      ("monthly_expires_at" IS NOT NULL AND "monthly_expires_at" <= clock_timestamp()) AS "monthlyExpired",
      clock_timestamp() AS "dbNow",
      "held_paid_points" AS "heldPaidPoints", "held_monthly_points" AS "heldMonthlyPoints"
    FROM "app"."billing_wallet"
    WHERE "user_id" = ${userId}
    FOR UPDATE
  `);
  const row = (result as { rows: Array<Record<string, unknown>> }).rows[0];
  if (!row) throw new Error("计费钱包不存在。");
  return {
    paidPoints: Number(row.paidPoints ?? 0),
    monthlyPoints: Number(row.monthlyPoints ?? 0),
    monthlyExpiresAt: row.monthlyExpiresAt ? new Date(String(row.monthlyExpiresAt)) : null,
    monthlyExpired: Boolean(row.monthlyExpired),
    dbNow: row.dbNow ? new Date(String(row.dbNow)) : new Date(),
    heldPaidPoints: Number(row.heldPaidPoints ?? 0), heldMonthlyPoints: Number(row.heldMonthlyPoints ?? 0),
  };
}

async function expireWalletIfNeeded(tx: BillingTransaction, userId: string, wallet: LockedWallet): Promise<LockedWallet> {
  const expired = wallet.monthlyExpired ?? Boolean(wallet.monthlyExpiresAt && wallet.monthlyExpiresAt.getTime() <= Date.now());
  if (!wallet.monthlyExpiresAt || !expired || wallet.monthlyPoints <= (wallet.heldMonthlyPoints ?? 0)) return wallet;
  const remaining = wallet.heldMonthlyPoints ?? 0;
  const next = { ...wallet, monthlyPoints: remaining, monthlyExpiresAt: remaining ? wallet.monthlyExpiresAt : null, monthlyExpired: true };
  await tx.update(billingWallet).set({ monthlyPoints: remaining, monthlyExpiresAt: next.monthlyExpiresAt, updatedAt: new Date() }).where(eq(billingWallet.userId, userId));
  await tx.insert(billingLedger).values({ id: randomUUID(), userId, kind: "monthly_expiry", pointsDelta: sumPoints(remaining, -wallet.monthlyPoints),
    paidPointsAfter: wallet.paidPoints, monthlyPointsAfter: remaining, idempotencyKey: `monthly_expiry:${userId}:${wallet.monthlyExpiresAt.toISOString()}` });
  return next;
}

export async function getWallet(userId: string): Promise<BillingWalletView> {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    await ensureWallet(tx, userId);
    const wallet = await lockWallet(tx, userId);
    return viewWallet(await expireWalletIfNeeded(tx, userId, wallet));
  });
}

export function listBillingProducts(): readonly (BillingProduct & { checkoutConfigured: boolean })[] {
  return [...(billingTestProductEnabled() ? ["points_1_test"] : []), "points_5", "points_10", "monthly_19_9"]
    .map((id) => billingProduct(id))
    .filter((product): product is BillingProduct => Boolean(product))
    .map((product) => ({ ...product, checkoutConfigured: Boolean(afdianCheckoutUrl(product.id)) }));
}

export async function listLedger(userId: string, limit = 40) {
  const rows = await getDatabase()
    .select({
      id: billingLedger.id,
      kind: billingLedger.kind,
      pointsDelta: billingLedger.pointsDelta,
      referenceType: billingLedger.referenceType,
      referenceId: billingLedger.referenceId,
      metadata: billingLedger.metadata,
      createdAt: billingLedger.createdAt,
    })
    .from(billingLedger)
    .where(eq(billingLedger.userId, userId))
    .orderBy(desc(billingLedger.createdAt))
    .limit(Math.max(1, Math.min(limit, 100)));
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

export async function listOrders(userId: string, limit = 20) {
  const rows = await getDatabase()
    .select({
      id: billingOrder.id,
      productId: billingOrder.productId,
      provider: billingOrder.provider,
      status: billingOrder.status,
      amountFen: billingOrder.amountFen,
      points: billingOrder.points,
      customOrderId: billingOrder.customOrderId,
      paymentUrl: billingOrder.paymentUrl,
      createdAt: billingOrder.createdAt,
      paidAt: billingOrder.paidAt,
    })
    .from(billingOrder)
    .where(and(eq(billingOrder.userId, userId), or(
      ne(billingOrder.status, "pending"),
      and(isNull(billingOrder.hiddenAt), gt(billingOrder.createdAt, new Date(Date.now() - PENDING_ORDER_VISIBLE_MS))),
    )))
    .orderBy(desc(billingOrder.createdAt))
    .limit(Math.max(1, Math.min(limit, 50)));
  return rows.map((row) => ({
    ...row,
    createdAt: row.createdAt.toISOString(),
    paidAt: row.paidAt?.toISOString() ?? null,
  }));
}

/** Hide only the owner's pending record; settlement remains independent. */
export async function hidePendingOrder(userId: string, orderId: string): Promise<boolean> {
  const rows = await getDatabase().update(billingOrder).set({ hiddenAt: new Date(), updatedAt: new Date() })
    .where(and(eq(billingOrder.userId, userId), eq(billingOrder.id, orderId), eq(billingOrder.status, "pending")))
    .returning({ id: billingOrder.id });
  return rows.length > 0;
}

export async function hideAllPendingOrders(userId: string): Promise<number> {
  const now = new Date();
  const rows = await getDatabase().update(billingOrder).set({ hiddenAt: now, updatedAt: now })
    .where(and(eq(billingOrder.userId, userId), eq(billingOrder.status, "pending"), isNull(billingOrder.hiddenAt)))
    .returning({ id: billingOrder.id });
  return rows.length;
}

export async function getOrder(userId: string, orderId: string) {
  const [row] = await getDatabase().select({
    id: billingOrder.id, productId: billingOrder.productId, provider: billingOrder.provider, status: billingOrder.status,
    amountFen: billingOrder.amountFen, points: billingOrder.points, customOrderId: billingOrder.customOrderId,
    paymentUrl: billingOrder.paymentUrl, createdAt: billingOrder.createdAt, paidAt: billingOrder.paidAt,
  }).from(billingOrder).where(and(eq(billingOrder.id, orderId), eq(billingOrder.userId, userId))).limit(1);
  if (!row) return null;
  return { ...row, createdAt: row.createdAt.toISOString(), paidAt: row.paidAt?.toISOString() ?? null };
}

export async function createBillingOrder(userId: string, productId: string, provider = "afdian", idempotencyKey: string = randomUUID()) {
  const product = billingProduct(productId);
  if (!product || (product.id === "points_1_test" && !billingTestProductEnabled())) throw new BillingError("invalid_product", "积分产品不存在。");
  if (provider !== "afdian") throw new Error("当前原型仅支持爱发电测试支付。");

  const [existing] = await getDatabase().select().from(billingOrder).where(and(eq(billingOrder.userId, userId), eq(billingOrder.idempotencyKey, idempotencyKey))).limit(1);
  if (existing) {
    if (existing.productId !== productId || existing.provider !== provider) throw new BillingError("order_not_payable", "同一请求编号不能用于不同商品。");
    return { orderId: existing.id, customOrderId: existing.customOrderId, paymentUrl: existing.paymentUrl, product };
  }

  const base = afdianCheckoutUrl(product.id);
  if (!base) throw new BillingError("checkout_unavailable", "该档位尚未配置独立的爱发电支付链接，请稍后再试。");

  const id = randomUUID();
  const customOrderId = `riic-${id.replaceAll("-", "").slice(0, 24)}`;
  const checkout = new URL(base);
  checkout.searchParams.set("custom_order_id", customOrderId);
  checkout.searchParams.set("product_id", product.id);
  const paymentUrl = checkout.toString();
  const [order] = await getDatabase().insert(billingOrder).values({
    id,
    userId,
    productId: product.id,
    provider,
    amountFen: product.amountFen,
    points: product.points,
    customOrderId,
    idempotencyKey,
    paymentUrl,
  }).returning();
  return { orderId: order.id, customOrderId, paymentUrl, product };
}

/** 订单成功回调与本地模拟支付共用；重复回调只返回当前钱包，不重复发放。 */
export async function fulfillBillingOrder(input: { orderId?: string; customOrderId?: string; providerOrderId?: string; userId?: string; amountFen?: number; paymentId?: string }) {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    if (input.paymentId) {
      const [payment] = await tx.select().from(billingPayment).where(eq(billingPayment.id, input.paymentId)).for("update").limit(1);
      if (!payment || ["closed", "fulfilled"].includes(payment.status) || payment.providerOrderId !== input.providerOrderId
        || payment.providerStatus !== 2 || payment.amountFen !== input.amountFen
        || payment.customOrderId !== input.customOrderId) {
        throw new BillingError("order_not_payable", "付款已关闭或付款依据不一致。");
      }
    }
    const orderCondition = input.orderId
      ? eq(billingOrder.id, input.orderId)
      : input.customOrderId
        ? eq(billingOrder.customOrderId, input.customOrderId)
        : null;
    if (!orderCondition) throw new Error("缺少订单号。");
    const [order] = await tx.select().from(billingOrder)
      .where(input.userId ? and(orderCondition, eq(billingOrder.userId, input.userId)) : orderCondition)
      .for("update")
      .limit(1);
    if (!order) throw new BillingError("order_not_payable", "订单不存在。");
    if (input.providerOrderId) {
      if (order.provider !== "afdian") throw new BillingError("order_not_payable", "付款渠道与订单不一致。");
      const [prior] = await tx.select().from(billingOrder).where(and(eq(billingOrder.provider, "afdian"), eq(billingOrder.providerOrderId, input.providerOrderId))).limit(1);
      if ((prior && prior.id !== order.id) || (order.status === "paid" && order.providerOrderId !== input.providerOrderId)) {
        throw new BillingError("order_not_payable", "付款交易已绑定其他订单，或订单已由另一笔交易支付。");
      }
    }
    const finishPayment = async () => {
      if (input.paymentId) {
        await tx.update(billingPayment).set({ status: "fulfilled", orderId: order.id, updatedAt: new Date() }).where(eq(billingPayment.id, input.paymentId));
        await tx.execute(sql`UPDATE app.billing_review SET status='resolved',resolution='automatically_fulfilled',resolved_at=now() WHERE id=${"payment:" + input.paymentId} AND status='open'`);
      }
    };
    await ensureWallet(tx, order.userId);
    let wallet = await lockWallet(tx, order.userId);
    wallet = await expireWalletIfNeeded(tx, order.userId, wallet);
    if (order.status === "paid") { await finishPayment(); return { order, wallet: viewWallet(wallet), idempotent: true }; }
    if (order.status !== "pending") throw new BillingError("order_not_payable", "订单当前状态不可发放积分。");

    const product = billingProduct(order.productId);
    if (!product) throw new BillingError("invalid_product", "订单绑定的积分产品不存在。");
    if (input.amountFen === undefined) {
      throw new BillingError("order_not_payable", "支付回调缺少实付金额，暂不入账。");
    }
    if (input.amountFen !== order.amountFen) {
      throw new BillingError("order_not_payable", "支付金额与订单商品不一致，暂不入账。");
    }
    const next = product.kind === "monthly"
      ? { ...wallet, monthlyPoints: sumPoints(wallet.monthlyPoints, order.points), monthlyExpiresAt: new Date(wallet.dbNow.getTime() + (product.durationDays ?? 30) * 86_400_000), monthlyExpired: false }
      : { ...wallet, paidPoints: sumPoints(wallet.paidPoints, order.points) };
    await tx.update(billingWallet).set({
      paidPoints: next.paidPoints,
      monthlyPoints: next.monthlyPoints,
      monthlyExpiresAt: next.monthlyExpiresAt,
      updatedAt: new Date(),
    }).where(eq(billingWallet.userId, order.userId));
    await tx.insert(billingLedger).values({
      id: randomUUID(), userId: order.userId, kind: product.kind === "monthly" ? "monthly_grant" : "topup",
      pointsDelta: order.points, paidPointsAfter: next.paidPoints, monthlyPointsAfter: next.monthlyPoints,
      referenceType: "billing_order", referenceId: order.id, idempotencyKey: `order:${order.id}`,
      metadata: { productId: product.id, providerOrderId: input.providerOrderId ?? null },
    }).onConflictDoNothing({ target: billingLedger.idempotencyKey });
    const now = new Date();
    const [updated] = await tx.update(billingOrder).set({ status: "paid", providerOrderId: input.providerOrderId ?? order.providerOrderId, paidAt: now, updatedAt: now }).where(eq(billingOrder.id, order.id)).returning();
    await finishPayment();
    return { order: updated, wallet: viewWallet(next), idempotent: false };
  });
}

export async function listUsage(userId: string, limit = 40) {
  const rows = await getDatabase().select({
    id: agentUsage.id, toolName: agentUsage.toolName, status: agentUsage.status, points: agentUsage.points,
    inputTokens: agentUsage.inputTokens, outputTokens: agentUsage.outputTokens, cachedInputTokens: agentUsage.cachedInputTokens, cacheWriteTokens: agentUsage.cacheWriteTokens,
    upstreamCostRmbFen: agentUsage.upstreamCostRmbFen, chargedCostRmbFen: agentUsage.chargedCostRmbFen,
    metadata: agentUsage.metadata, createdAt: agentUsage.createdAt,
    pendingAction: sql<string | null>`CASE WHEN ${billingReview.status}='open' THEN ${billingReview.evidence}->>'retry'
      WHEN ${billingReview.status}='resolved' AND ${agentUsage.status}='completed_unsettled' THEN 'closed' END`,
  }).from(agentUsage)
    .leftJoin(billingReview, eq(billingReview.id, sql`'run:' || ${agentUsage.id}`))
    .where(eq(agentUsage.userId, userId)).orderBy(desc(agentUsage.createdAt)).limit(Math.max(1, Math.min(limit, 100)));
  return rows.map((row) => {
    const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata as Record<string, unknown> : {};
    const settlement = metadata.settlement && typeof metadata.settlement === "object" ? metadata.settlement as Record<string, unknown> : {};
    return {
      ...row,
      unsettledPoints: typeof settlement.unsettledPoints === "number" ? settlement.unsettledPoints : null,
      toolFeePoints: Number.isFinite(Number(settlement.toolPoints)) ? Number(settlement.toolPoints) : (row.toolName === "solve_schedule" ? 1 : 0),
      tokenPoints: settlement.tokenPoints != null && Number.isFinite(Number(settlement.tokenPoints)) ? Number(settlement.tokenPoints) : null,
      createdAt: row.createdAt.toISOString(),
      upstreamCostRmb: row.upstreamCostRmbFen == null ? null : row.upstreamCostRmbFen / 100,
      chargedCostRmb: row.chargedCostRmbFen == null ? null : row.chargedCostRmbFen / 100,
    };
  });
}

export async function issueGiftCdk(userId: string, points: number) {
  if (points !== 50 && points !== 110) throw new BillingError("invalid_cdk", "目前只可生成 50 或 110 积分赠送码。");
  const code = randomCdk();
  const cdkId = randomUUID();
  const db = getDatabase();
  const wallet = await db.transaction(async (tx) => {
    await ensureWallet(tx, userId);
    const current = await expireWalletIfNeeded(tx, userId, await lockWallet(tx, userId));
    if (sumPoints(current.paidPoints, -(current.heldPaidPoints ?? 0)) < points) throw new BillingError("insufficient_points", "赠送码只能使用可用永久积分生成，当前永久积分不足。");
    const paidPoints = sumPoints(current.paidPoints, -points);
    await tx.update(billingWallet).set({ paidPoints, updatedAt: new Date() }).where(eq(billingWallet.userId, userId));
    await tx.insert(billingCdk).values({ id: cdkId, codeHash: hashCdk(code), issuerUserId: userId, points });
    await tx.insert(billingLedger).values({
      id: randomUUID(), userId, kind: "cdk_issue", pointsDelta: -points,
      paidPointsAfter: paidPoints, monthlyPointsAfter: current.monthlyPoints,
      referenceType: "billing_cdk", referenceId: cdkId, idempotencyKey: `cdk:issue:${cdkId}`,
    });
    return viewWallet({ ...current, paidPoints });
  });
  return { code, points, wallet, note: "兑换码只显示这一次，请自行保存并交给接收者。" };
}

export async function redeemGiftCdk(userId: string, code: string) {
  if (!validCdk(code)) throw new BillingError("invalid_cdk", "兑换码格式无效。");
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const [cdk] = await tx.select().from(billingCdk).where(eq(billingCdk.codeHash, hashCdk(code))).for("update").limit(1);
    if (!cdk) throw new BillingError("invalid_cdk", "兑换码不存在，请检查后重试。");
    // Use the database clock after acquiring the row lock, so delayed requests
    // and application-host clock skew cannot redeem an expired code.
    const clock = await tx.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
    const now = new Date(clock.rows[0].now);
    const availability = cdkAvailability(cdk, now);
    if (availability === "revoked") throw new BillingError("invalid_cdk", "兑换码已作废，请联系发放方。");
    if (availability === "redeemed") throw new BillingError("invalid_cdk", "兑换码已被使用，不能重复兑换。");
    if (availability === "expired") throw new BillingError("invalid_cdk", "兑换码已过期，请联系发放方。");
    if (availability === "scheduled") throw new BillingError("invalid_cdk", "兑换码尚未到启用时间，请稍后再试。");
    if (availability !== "issued") throw new BillingError("invalid_cdk", "兑换码当前不可用。");
    await ensureWallet(tx, userId);
    const current = await expireWalletIfNeeded(tx, userId, await lockWallet(tx, userId));
    const paidPoints = sumPoints(current.paidPoints, cdk.points);
    await tx.update(billingWallet).set({ paidPoints, updatedAt: new Date() }).where(eq(billingWallet.userId, userId));
    await tx.update(billingCdk).set({ status: "redeemed", redeemerUserId: userId, redeemedAt: new Date() }).where(eq(billingCdk.id, cdk.id));
    await tx.insert(billingLedger).values({
      id: randomUUID(), userId, kind: "cdk_redeem", pointsDelta: cdk.points,
      paidPointsAfter: paidPoints, monthlyPointsAfter: current.monthlyPoints,
      referenceType: "billing_cdk", referenceId: cdk.id, idempotencyKey: `cdk:redeem:${cdk.id}`,
    });
    return { points: cdk.points, wallet: viewWallet({ ...current, paidPoints }) };
  });
}
