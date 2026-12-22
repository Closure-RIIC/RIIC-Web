import "@tanstack/react-start/server-only";

import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { AlipaySdk } from "alipay-sdk";
import { BillingError } from "./billing-error.ts";
import { exactFen, type VerifiedPayment } from "./payment-facts.ts";

type Merchant = {
  sdk: AlipaySdk;
  appId: string;
  sellerId: string;
  origin: string;
  binding: string;
  publicCheckout: boolean;
};
let cached: { key: string; merchant: Merchant } | undefined;

export function alipayMerchant(): Merchant | null {
  const env = process.env;
  const mode = env.ALIPAY_MODE?.trim() || "off";
  if (mode === "off") return null;
  const appId = env.ALIPAY_APP_ID?.trim() ?? "";
  const sellerId = env.ALIPAY_SELLER_ID?.trim() ?? "";
  const privatePath = env.ALIPAY_PRIVATE_KEY_PATH?.trim();
  const publicPath = env.ALIPAY_PUBLIC_KEY_PATH?.trim();
  const appCertPath = env.ALIPAY_APP_CERT_PATH?.trim();
  const alipayPublicCertPath = env.ALIPAY_PUBLIC_CERT_PATH?.trim();
  const alipayRootCertPath = env.ALIPAY_ROOT_CERT_PATH?.trim();
  const audience = env.ALIPAY_AUDIENCE?.trim() || "admin";
  const origin = env.BETA_PUBLIC_ORIGIN?.trim() ?? "";
  const key = JSON.stringify([mode, appId, sellerId, privatePath, publicPath, appCertPath,
    alipayPublicCertPath, alipayRootCertPath, audience, origin, env.NODE_ENV, env.APP_DEPLOYMENT_ENV]);
  if (cached?.key === key) return cached.merchant;
  try {
    if (!["sandbox", "live"].includes(mode) || !["admin", "all"].includes(audience)
      || (mode === "sandbox" && (env.NODE_ENV === "production" || env.APP_DEPLOYMENT_ENV === "production" || audience === "all"))
      || !/^\d{16}$/.test(appId) || !/^2088\d{12}$/.test(sellerId) || !privatePath
      || new URL(origin).origin !== origin || !origin.startsWith("https://")) throw new Error();
    const privateKey = createPrivateKey(readFileSync(privatePath));
    if (privateKey.asymmetricKeyType !== "rsa" || (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error();
    const certs = Boolean(appCertPath || alipayPublicCertPath || alipayRootCertPath);
    if (certs && (!appCertPath || !alipayPublicCertPath || !alipayRootCertPath || publicPath)) throw new Error();
    if (appCertPath && !new X509Certificate(readFileSync(appCertPath)).checkPrivateKey(privateKey)) throw new Error();
    const alipayKey = alipayPublicCertPath ? new X509Certificate(readFileSync(alipayPublicCertPath)).publicKey
      : createPublicKey(readFileSync(publicPath!));
    if (alipayKey.asymmetricKeyType !== "rsa" || (alipayKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
      || alipayKey.equals(createPublicKey(privateKey))) throw new Error();
    const sdk = new AlipaySdk({
      appId, privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      keyType: "PKCS8", signType: "RSA2", timeout: 5000, camelcase: false,
      gateway: mode === "live" ? "https://openapi.alipay.com/gateway.do" : "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
      ...(certs ? { appCertPath, alipayPublicCertPath, alipayRootCertPath }
        : { alipayPublicKey: alipayKey.export({ type: "spki", format: "pem" }).toString() }),
    });
    // The SDK otherwise skips response checks when the parsed platform key is absent.
    if (!sdk.config.alipayPublicKey) throw new Error();
    const merchant = { sdk, sellerId, appId, origin, binding: `${mode}:${appId}:${sellerId}`, publicCheckout: audience === "all" };
    cached = { key, merchant };
    return merchant;
  } catch {
    // Avoid sending SDK diagnostics, paths, key material or signed URLs to logs or clients.
    throw new BillingError("checkout_unavailable", "支付宝商户配置不可用，请检查支付渠道设置。");
  }
}

function beijing(date: Date) {
  return new Date(+date + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
}

export type Checkout = {
  id: string;
  customOrderId: string;
  amountFen: number;
  subject: string;
  expiresAt: Date;
  mobile: boolean;
};

export function alipayCheckout(merchant: Merchant, input: Checkout) {
  const returnUrl = merchant.origin + "/billing?returned=alipay&order=" + encodeURIComponent(input.id);
  return merchant.sdk.pageExecute(input.mobile ? "alipay.trade.wap.pay" : "alipay.trade.page.pay", "GET", {
    notifyUrl: merchant.origin + "/api/billing/webhooks/alipay", returnUrl,
    timestamp: beijing(new Date()),
    bizContent: {
      outTradeNo: input.customOrderId, totalAmount: (input.amountFen / 100).toFixed(2),
      subject: input.subject, timeExpire: beijing(input.expiresAt),
      productCode: input.mobile ? "QUICK_WAP_WAY" : "FAST_INSTANT_TRADE_PAY",
      ...(input.mobile ? { quitUrl: returnUrl } : {}),
    },
  });
}

function alipayFacts(merchant: Merchant, data: Record<string, unknown>): VerifiedPayment | null {
  if (typeof data.trade_no !== "string" || !/^\d{1,64}$/.test(data.trade_no)
    || typeof data.out_trade_no !== "string" || !/^riic-[0-9a-f]{24}$/.test(data.out_trade_no)
    || typeof data.trade_status !== "string") return null;
  return {
    provider: "alipay", trade: data.trade_no, customOrderId: data.out_trade_no,
    amountFen: exactFen(data.total_amount), state: data.trade_status, providerStatus: null,
    success: ["TRADE_SUCCESS", "TRADE_FINISHED"].includes(data.trade_status),
    planId: merchant.binding, quantity: null, providerBuyerId: null,
  };
}

export function verifyAlipayNotification(form: URLSearchParams) {
  const merchant = alipayMerchant();
  if (!merchant) return null;
  const fields: Record<string, string> = Object.create(null);
  for (const [key, value] of form) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) || key in fields) return null;
    fields[key] = value;
  }
  if (fields.sign_type !== "RSA2" || !fields.sign || fields.app_id !== merchant.appId
    || fields.seller_id !== merchant.sellerId) return null;
  try {
    if (!merchant.sdk.checkNotifySignV2(fields)) return null;
  } catch { return null; }
  return alipayFacts(merchant, fields);
}

/** Query and close use the SDK's signed response validation. Never grant from a browser return. */
export async function queryAlipayTrade(merchant: Merchant, reference: string, expired: boolean) {
  const call = (method: string) => merchant.sdk.exec(method, {
    timestamp: beijing(new Date()), bizContent: { outTradeNo: reference },
  }, { validateSign: true }).catch(() => {
    throw new BillingError("checkout_unavailable", "支付宝查单暂不可用，请稍后重试。");
  });
  const result = await call("alipay.trade.query");
  if (result.code === "40004" && result.sub_code === "ACQ.TRADE_NOT_EXIST") return { closed: expired };
  if (result.code !== "10000" || result.out_trade_no !== reference
    || (result.seller_id && result.seller_id !== merchant.sellerId)) throw new Error("Alipay query rejected");
  if (result.trade_status === "TRADE_CLOSED") return { closed: true };
  if (result.trade_status === "WAIT_BUYER_PAY") {
    if (!expired) return { closed: false };
    const close = await call("alipay.trade.close");
    if (close.code !== "10000" || close.out_trade_no !== reference) throw new Error("Alipay close unconfirmed");
    return { closed: true };
  }
  const payment = alipayFacts(merchant, result);
  if (!payment?.success) throw new Error("Unrecognized Alipay payment");
  return { closed: false, payment };
}
