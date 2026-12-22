import type { AfdianOrder } from "./afdian.ts";

export type PaymentChannel = "afdian" | "alipay";
export type PaymentSource = "webhook" | "reconciliation" | "return" | "backfill" | "manual";
export type VerifiedPayment = {
  provider: PaymentChannel;
  trade: string;
  customOrderId: string | null;
  amountFen: number | null;
  providerStatus: number | null;
  state: string;
  success: boolean;
  quantity: number | null;
  planId: string | null;
  providerBuyerId: string | null;
  problem?: string;
  details?: Record<string, unknown>;
};

export function exactFen(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) return null;
  const fen = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return fen <= 2_147_483_647 ? fen : null;
}

export function validQuantity(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 24;
}

export function afdianPaymentFacts(order: AfdianOrder): VerifiedPayment {
  if (typeof order.out_trade_no !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(order.out_trade_no)) {
    throw new Error("Invalid verified payment transaction.");
  }
  const explicit = typeof order.custom_order_id === "string" ? order.custom_order_id.trim() : "";
  const remark = typeof order.remark === "string" ? order.remark.slice(0, 2000) : "";
  const references = new Set(remark.match(/\briic-[a-f0-9]{24}\b/gi) ?? []);
  if (explicit) references.add(explicit);
  const reference = [...references][0];
  const customOrderId = references.size === 1 && /^riic-[a-f0-9]{24}$/.test(reference) ? reference : null;
  const amountFen = exactFen(order.total_amount);
  const discountFen = order.discount == null ? 0 : exactFen(order.discount);
  const displayFen = order.show_amount == null ? amountFen : exactFen(order.show_amount);
  const items = order.sku_detail;
  const sku = Array.isArray(items) && items.length === 1 ? items[0] : null;
  const detail = sku && typeof sku === "object" ? sku as Record<string, unknown> : null;
  // Never infer a larger entitlement by dividing a payment amount by a price.
  // Multiple SKU variants in one transaction need human review.
  const quantity = order.product_type === 1 ? detail?.count
    : order.product_type === 0 ? order.month : undefined;
  const problem = references.size > 1 ? "reference_conflict"
    : order.redeem_id || discountFen !== 0 || displayFen !== amountFen ? "discount_or_redemption"
    : !validQuantity(quantity) ? "invalid_quantity"
    : undefined;
  const providerStatus = Number.isSafeInteger(order.status) ? order.status! : null;
  return {
    provider: "afdian", trade: order.out_trade_no, customOrderId, amountFen, providerStatus,
    state: String(providerStatus ?? "unknown"), success: providerStatus === 2,
    planId: typeof order.plan_id === "string" ? order.plan_id : null,
    providerBuyerId: typeof order.user_id === "string" ? order.user_id : null,
    quantity: validQuantity(quantity) ? quantity : null, problem,
    details: {
      productType: order.product_type, month: order.month, displayFen, discountFen,
      redeemed: Boolean(order.redeem_id), skuId: detail?.sku_id, skuCount: detail?.count,
      variants: Array.isArray(items) ? items.length : null,
    },
  };
}
