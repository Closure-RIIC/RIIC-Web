import "@tanstack/react-start/server-only";

import { afdianApiConfigured, afdianFulfillmentCutoff } from "./afdian.ts";
import { alipayCheckout, alipayMerchant, type Checkout } from "./alipay.ts";
import { BillingError } from "./billing-error.ts";
import { afdianCheckoutUrl, afdianPlanId, billingTestProductEnabled, hasAfdianLink } from "./config.ts";
import type { PaymentChannel } from "./payment-facts.ts";

export interface PaymentProvider {
  id: PaymentChannel;
  binding: string;
  payableFrom?: Date;
  checkout(input: Checkout): string;
}

function afdian(productId: string): PaymentProvider | null {
  if (productId === "points_1_test" && !billingTestProductEnabled()) return null;
  const base = afdianCheckoutUrl(productId);
  if (!hasAfdianLink(productId)) return null;
  if (!base || !afdianApiConfigured()) throw new BillingError("checkout_unavailable", "爱发电商品或查单配置不可用。");
  const payableFrom = afdianFulfillmentCutoff();
  if (payableFrom && +payableFrom > Date.now()) throw new BillingError("checkout_unavailable", "爱发电入账尚未开放。");
  return {
    id: "afdian", payableFrom, binding: afdianPlanId(new URL(base))!,
    checkout(input) {
      const url = new URL(base);
      url.searchParams.set("custom_order_id", input.customOrderId);
      return url.toString();
    },
  };
}

function alipay(_productId: string, isAdmin: boolean): PaymentProvider | null {
  if (!isAdmin && process.env.ALIPAY_AUDIENCE?.trim() !== "all") return null;
  const merchant = alipayMerchant();
  if (!merchant || (!isAdmin && !merchant.publicCheckout)) return null;
  return { id: "alipay", binding: merchant.binding, checkout: input => alipayCheckout(merchant, input) };
}

const providers: Record<PaymentChannel, (productId: string, isAdmin: boolean) => PaymentProvider | null> = { alipay, afdian };
export function paymentProvider(channel: PaymentChannel, productId: string, isAdmin: boolean) {
  return providers[channel](productId, isAdmin);
}

export function checkoutChannels(productId: string, isAdmin: boolean) {
  const channels: PaymentChannel[] = [];
  const unavailableChannels: PaymentChannel[] = [];
  for (const channel of Object.keys(providers) as PaymentChannel[]) {
    try {
      if (paymentProvider(channel, productId, isAdmin)) channels.push(channel);
    } catch (error) {
      if (!(error instanceof BillingError) || error.code !== "checkout_unavailable") throw error;
      unavailableChannels.push(channel);
    }
  }
  return { channels, unavailableChannels };
}
