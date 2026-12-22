import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";
import { and, desc, eq, getTableColumns, gt, gte, isNull, ne, or, sql } from "drizzle-orm";
import { getDatabase } from "@riic/platform-server/db";
import { billingCheckoutRequest, billingOrder } from "@riic/platform-server/db/schema";
import { PENDING_ORDER_VISIBLE_MS } from "../../billing-order-visibility.ts";
import { BillingError } from "./billing-error.ts";
import { BILLING_PRODUCTS, afdianPlanId, billingProduct, billingTestProductEnabled } from "./config.ts";
import { validQuantity } from "./payment-facts.ts";
import { checkoutChannels, paymentProvider } from "./providers.ts";

type Order = typeof billingOrder.$inferSelect;
function testAllowed(isAdmin: boolean) {
  return isAdmin && (billingTestProductEnabled() || (process.env.ALIPAY_MODE?.trim() === "live" && (process.env.ALIPAY_AUDIENCE?.trim() || "admin") === "admin"));
}

export function listBillingProducts(isAdmin = false) {
  return BILLING_PRODUCTS.filter(product => product.id !== "points_1_test" || testAllowed(isAdmin))
    .map(product => {
      const { channels, unavailableChannels } = checkoutChannels(product.id, isAdmin);
      return { ...product, checkoutConfigured: channels.length > 0, channels, unavailableChannels };
    });
}

// Old workers opened a payment review without changing the associated pending order.
// Suppress repeat checkout even for a hidden or expired legacy intent. Do not rewrite history.
const legacyStatus = sql<string>`CASE WHEN ${billingOrder.productKind} IS NULL
    AND ${billingOrder.status} IN ('pending','expired') THEN coalesce((
      SELECT CASE WHEN bool_or(p.status='review') THEN 'review' ELSE 'cancelled' END
        FROM app.billing_payment p WHERE p.provider=${billingOrder.provider}
        AND p.custom_order_id=${billingOrder.customOrderId} AND p.status IN ('review','closed','fulfilled')
        HAVING count(*)>0), ${billingOrder.status}) ELSE ${billingOrder.status} END`;
const projectedOrder = { ...getTableColumns(billingOrder), status: legacyStatus };

function resumeChannel(row: Order, isAdmin: boolean) {
  if (row.status !== "pending" || row.hiddenAt || (row.provider !== "alipay" && row.provider !== "afdian")
    || (row.productId === "points_1_test" && !testAllowed(isAdmin))) return null;
  const channel = paymentProvider(row.provider, row.productId, isAdmin);
  if (!channel || (channel.payableFrom && row.createdAt < channel.payableFrom)
    || (row.providerProductId && row.providerProductId !== channel.binding)) return null;
  if (row.provider === "afdian") {
    if (!row.paymentUrl || !URL.canParse(row.paymentUrl) || afdianPlanId(new URL(row.paymentUrl)) !== channel.binding) return null;
  } else if (!row.expiresAt || row.providerProductId !== channel.binding) return null;
  return channel;
}

function publicOrder(row: Order, isAdmin: boolean) {
  const pending = row.status === "pending";
  const expired = pending && (row.expiresAt?.getTime() ?? +row.createdAt + PENDING_ORDER_VISIBLE_MS) <= Date.now();
  let paymentUrl: string | null = null;
  if (pending && !expired) {
    try {
      if (resumeChannel(row, isAdmin)) paymentUrl = `/api/billing/orders/${encodeURIComponent(row.id)}?checkout=1`;
    } catch (error) {
      // Preserve order history even when one merchant is misconfigured.
      if (!(error instanceof BillingError) || error.code !== "checkout_unavailable") throw error;
    }
  }
  return {
    id: row.id, productId: row.productId, provider: row.provider, quantity: row.quantity,
    status: expired ? "expired" : row.status,
    amountFen: row.amountFen, points: row.points, customOrderId: row.customOrderId,
    paymentUrl,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(), paidAt: row.paidAt?.toISOString() ?? null,
  };
}

export async function listOrders(userId: string, limit = 20, isAdmin = false) {
  const rows = await getDatabase().select(projectedOrder).from(billingOrder)
    .where(and(eq(billingOrder.userId, userId), or(
      and(ne(billingOrder.status, "pending"), ne(billingOrder.status, "expired")),
      sql`${billingOrder.productKind} IS NULL AND ${legacyStatus}='review'`,
      and(isNull(billingOrder.hiddenAt), sql`created_at > now() - interval '72 hours'`),
    )))
    .orderBy(desc(billingOrder.createdAt)).limit(Math.max(1, Math.min(limit, 50)));
  return rows.map(row => publicOrder(row, isAdmin));
}

export async function getOrder(userId: string, orderId: string, isAdmin = false) {
  const [row] = await getDatabase().select(projectedOrder).from(billingOrder)
    .where(and(eq(billingOrder.id, orderId), eq(billingOrder.userId, userId))).limit(1);
  return row ? publicOrder(row, isAdmin) : null;
}

export async function resumeCheckout(userId: string, orderId: string, isAdmin: boolean) {
  const [row] = await getDatabase().select(projectedOrder).from(billingOrder)
    .where(and(eq(billingOrder.id, orderId), eq(billingOrder.userId, userId), eq(billingOrder.status, "pending"),
      isNull(billingOrder.hiddenAt), sql`coalesce(expires_at, created_at + interval '72 hours') > clock_timestamp()`)).limit(1);
  if (!row) return null;
  const channel = resumeChannel(row, isAdmin);
  if (!channel) return null;
  return channel.checkout({ ...row, expiresAt: row.expiresAt ?? new Date(+row.createdAt + PENDING_ORDER_VISIBLE_MS),
    mobile: row.checkoutMode === "wap",
    subject: `${billingProduct(row.productId)?.name ?? row.productId} × ${row.quantity}` });
}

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

export async function createBillingOrder(userId: string, productId: string, provider = "afdian", idempotencyKey: string = randomUUID(),
  { quantity = 1, mobile = false, isAdmin = false }: { quantity?: number; mobile?: boolean; isAdmin?: boolean } = {}) {
  const product = billingProduct(productId);
  if (!product || (product.id === "points_1_test" && !testAllowed(isAdmin))
    || (provider !== "afdian" && provider !== "alipay") || !validQuantity(quantity)
    || (provider === "afdian" && quantity !== 1)) throw new BillingError("invalid_product", "商品、支付渠道或份数无效。");
  const channel = paymentProvider(provider, productId, isAdmin);
  if (!channel) throw new BillingError("checkout_unavailable", "此支付渠道未开放或未配置完整。");
  const checkoutMode = provider === "alipay" ? (mobile ? "wap" : "page") : "item";
  const amountFen = product.amountFen * quantity;
  const points = product.points * quantity;
  return getDatabase().transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"checkout:" + userId}))`);
    const { rows: [clock] } = await tx.execute<{ now: Date }>(sql`SELECT clock_timestamp() AS now`);
    const now = new Date(clock.now);
    if (channel.payableFrom && now < channel.payableFrom) throw new BillingError("checkout_unavailable", "支付渠道尚未开放。");
    const [previous] = await tx.select().from(billingOrder).where(and(eq(billingOrder.userId, userId),
      or(eq(billingOrder.idempotencyKey, idempotencyKey),
        eq(billingOrder.id, sql`(SELECT order_id FROM app.billing_checkout_request WHERE user_id=${userId} AND key=${idempotencyKey})`))))
      .for("update").limit(1);
    const [reusable] = previous ? [] : await tx.select().from(billingOrder).where(and(
      eq(billingOrder.userId, userId), eq(billingOrder.status, "pending"), isNull(billingOrder.hiddenAt),
      eq(billingOrder.productId, productId), eq(billingOrder.provider, provider), eq(billingOrder.checkoutMode, checkoutMode),
      eq(billingOrder.providerProductId, channel.binding), eq(billingOrder.quantity, quantity),
      eq(billingOrder.amountFen, amountFen), eq(billingOrder.points, points), gt(billingOrder.expiresAt, now),
      gt(billingOrder.createdAt, new Date(+now - 30 * 60_000)),
      channel.payableFrom ? gte(billingOrder.createdAt, channel.payableFrom) : undefined,
    )).orderBy(desc(billingOrder.createdAt)).for("update").limit(1);
    const existing = previous ?? reusable;
    if (existing && (existing.productId !== productId || existing.provider !== provider || existing.quantity !== quantity
      || existing.checkoutMode !== checkoutMode || existing.providerProductId !== channel.binding
      || existing.amountFen !== amountFen || existing.points !== points || existing.status !== "pending"
      || (channel.payableFrom && existing.createdAt < channel.payableFrom)
      || existing.hiddenAt || !existing.expiresAt || +existing.expiresAt <= +now)) {
      throw new BillingError("order_not_payable", "原请求已处理或商品信息变化，请刷新订单。");
    }
    const id = existing?.id ?? randomUUID();
    const customOrderId = existing?.customOrderId ?? `riic-${id.replaceAll("-", "").slice(0, 24)}`;
    const expiresAt = existing?.expiresAt ?? new Date(+now + (provider === "alipay" ? 30 * 60_000 : PENDING_ORDER_VISIBLE_MS));
    const paymentUrl = channel.checkout({
      id, customOrderId, expiresAt, amountFen, mobile, subject: `${product.name} × ${quantity}`,
    });
    if (!existing) {
      await tx.insert(billingOrder).values({
        id, userId, productId, provider, customOrderId, idempotencyKey, amountFen, points, quantity,
        unitAmountFen: product.amountFen, unitPoints: product.points, durationDays: product.durationDays,
        productKind: product.kind, providerProductId: channel.binding, checkoutMode, expiresAt,
        paymentUrl: provider === "afdian" ? paymentUrl : null, createdAt: now,
      });
    } else if (!previous) {
      await tx.insert(billingCheckoutRequest).values({ userId, key: idempotencyKey, orderId: id });
    }
    return { orderId: id, customOrderId, paymentUrl, product, quantity, amountFen, points, expiresAt, reused: Boolean(existing) };
  });
}
