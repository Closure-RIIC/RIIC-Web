import "@tanstack/react-start/server-only";

import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { BillingError } from "./billing-error.ts";

export type AfdianOrder = {
  out_trade_no?: string;
  custom_order_id?: string;
  user_id?: string;
  plan_id?: string;
  total_amount?: string | number;
  status?: number;
  remark?: string;
  product_type?: number;
  sku_detail?: unknown[];
  month?: number;
  show_amount?: string | number;
  discount?: string | number;
  redeem_id?: string;
  create_time?: string | number;
};

type AfdianApiResponse = {
  ec?: number;
  em?: string;
  data?: { list?: AfdianOrder[]; total_page?: number; total_count?: number };
};

export class AfdianApiError extends Error {
  readonly transient: boolean;
  constructor(message: string, options?: { cause?: unknown; transient?: boolean }) {
    super(message, options);
    this.name = "AfdianApiError";
    this.transient = options?.transient === true;
  }
}

function apiConfig() {
  const token = process.env.AFDIAN_API_TOKEN?.trim() ?? "";
  const userId = process.env.AFDIAN_USER_ID?.trim() ?? "";
  if (!token || !userId) return null;
  return {
    token,
    userId,
    endpoint: process.env.AFDIAN_API_BASE_URL?.trim() || "https://afdian.com/api/open/query-order",
  };
}

function signRequest(token: string, userId: string, params: string, ts: number): string {
  return createHash("md5").update(`${token}params${params}ts${ts}user_id${userId}`).digest("hex");
}

/** Share the same boundary across checkout, webhook and worker. JS dates alone
 * can silently turn a non-existent February date into a valid day in March. */
export function afdianFulfillmentCutoff(env: NodeJS.ProcessEnv = process.env) {
  const value = env.AFDIAN_RECONCILE_FULFILL_AFTER?.trim();
  if (!value) return undefined;
  const date = new Date(value);
  const day = new Date(value.slice(0, 10) + "T00:00:00Z");
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    || !Number.isFinite(+date) || !Number.isFinite(+day) || !day.toISOString().startsWith(value.slice(0, 10))) {
    throw new BillingError("checkout_unavailable", "爱发电入账时间配置无效。");
  }
  return date;
}

export function afdianApiConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.AFDIAN_API_TOKEN?.trim() && env.AFDIAN_USER_ID?.trim());
}

export function afdianRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.AFDIAN_API_TOKEN?.trim() || env.AFDIAN_USER_ID?.trim() || env.AFDIAN_TEST_PAYMENT_URL?.trim()
    || Object.keys(env).some(key => key.startsWith("AFDIAN_PAYMENT_URL_") && env[key]?.trim()));
}

export async function queryAfdianOrders(input: { page?: number; outTradeNo?: string } = {}): Promise<AfdianApiResponse["data"]> {
  const config = apiConfig();
  if (!config) throw new AfdianApiError("爱发电主动查询尚未配置创作者 user_id。");
  const paramsObject = input.outTradeNo
    ? { out_trade_no: input.outTradeNo }
    : { page: Math.max(1, Math.floor(input.page ?? 1)) };
  const params = JSON.stringify(paramsObject);
  const ts = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(config.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: config.userId, params, ts, sign: signRequest(config.token, config.userId, params, ts) }),
      signal: controller.signal,
      cache: "no-store", redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AfdianApiError(`爱发电主动查询返回 HTTP ${response.status}。`, { transient: response.status >= 500 });
    }
    const payload = await response.json() as AfdianApiResponse;
    if (payload.ec !== 200) throw new AfdianApiError(`爱发电主动查询失败（${payload.ec ?? "unknown"}）。`);
    if (!Array.isArray(payload.data?.list)) throw new AfdianApiError("爱发电查询结果格式错误。");
    return payload.data;
  } catch (error) {
    if (error instanceof AfdianApiError) throw error;
    throw new AfdianApiError("爱发电主动查询暂时失败。", { cause: error, transient: true });
  } finally {
    clearTimeout(timeout);
  }
}

export async function findAfdianOrderByOutTradeNo(outTradeNo: string): Promise<AfdianOrder | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const data = await queryAfdianOrders({ outTradeNo });
      const match = data?.list?.find(item => item.out_trade_no === outTradeNo);
      if (match) return match;
    } catch (error) {
      if (attempt || !(error instanceof AfdianApiError) || !error.transient) throw error;
    }
    if (!attempt) await delay(250);
  }
  return null;
}
