import { enforceRateLimit, requestClientIp, createRequestId, failureResponse, readJsonBody, PublicApiError } from "@riic/platform-server/api-contract";
import { AfdianApiError, findAfdianOrderByOutTradeNo } from "@/server/billing/afdian";
import { processAfdianPayment } from "@/server/billing/payments";


type AfdianPrototypePayload = {
  custom_order_id?: unknown;
  out_trade_no?: unknown;
  status?: unknown;
  ec?: unknown;
  data?: {
    type?: unknown;
    order?: {
      out_trade_no?: unknown;
      user_id?: unknown;
      plan_id?: unknown;
      status?: unknown;
      total_amount?: unknown;
      remark?: unknown;
      custom_order_id?: unknown;
    };
  };
};

function afdianAck(requestId: string, data: Record<string, unknown> = {}) {
  return Response.json({ ec: 200, em: "", data: { ...data, request_id: requestId } }, { status: 200, headers: { "X-Request-Id": requestId } });
}

// Afdian's dashboard tester may probe the configured address with GET before
// sending the real JSON POST webhook. Keep this probe fast and return the same
// success envelope used by the provider callback.
export async function GET() {
  return afdianAck(createRequestId(), { accepted: true, method: "health_check" });
}

// Bound both duplicate probes and upstream work. Never cache a successful payment:
// a new callback must see the creator API's current status.
const misses = new Map<string, number>();
const lookups = new Map<string, ReturnType<typeof findAfdianOrderByOutTradeNo>>();

async function lookupTrade(trade: string) {
  if ((misses.get(trade) ?? 0) > Date.now()) return null;
  const existing = lookups.get(trade);
  if (existing) return existing;
  enforceRateLimit("afdian-query", "all", 240, 60_000);
  const lookup = findAfdianOrderByOutTradeNo(trade);
  lookups.set(trade, lookup);
  try {
    const result = await lookup;
    if (!result) {
      if (misses.size >= 512) misses.delete(misses.keys().next().value!);
      misses.set(trade, Date.now() + 10_000);
    } else misses.delete(trade);
    return result;
  } finally { lookups.delete(trade); }
}

export async function POST(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const expected = process.env.AFDIAN_WEBHOOK_SECRET?.trim();
    if (expected && request.headers.get("x-afdian-prototype-secret") !== expected) {
      throw new PublicApiError("AIC-BILLING-4104");
    }
    if (request.body === null || request.headers.get("content-length") === "0") {
      return afdianAck(requestId, { accepted: false, method: "health_check" });
    }
    const body = await readJsonBody(request, 64 * 1024) as AfdianPrototypePayload;
    if (body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 0) {
      return afdianAck(requestId, { accepted: false, method: "health_check" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new PublicApiError("AIC-BILLING-4104");
    const order = body.data?.order;
    // The creator dashboard sends the public example order to validate the URL.
    // Acknowledge this exact fixture as a probe, never as a payment. All real
    // notifications still go through the authenticated query-order API below.
    // Source: https://guide.afdian.com/creator/developer
    if (body.ec === 200 && body.data?.type === "order"
      && order?.out_trade_no === "202106232138371083454010626"
      && order.user_id === "adf397fe8374811eaacee52540025c377"
      && order.plan_id === "a45353328af911eb973052540025c377"
      && !order.custom_order_id && !order.remark && !body.custom_order_id) {
      return afdianAck(requestId, { accepted: false, method: "dashboard_test" });
    }
    const outTradeNo = typeof order?.out_trade_no === "string" ? order.out_trade_no : typeof body.out_trade_no === "string" ? body.out_trade_no : undefined;
    if (!outTradeNo || !/^\d{1,64}$/.test(outTradeNo)) throw new PublicApiError("AIC-BILLING-4104");
    // A callback is an untrusted notification, not proof of payment. Always
    // authenticate the transaction through the provider, even with a local ID.
    enforceRateLimit("afdian-webhook", requestClientIp(request), 120, 60_000);
    const queriedOrder = await lookupTrade(outTradeNo);
    if (!queriedOrder) throw new PublicApiError("AIC-BILLING-4106", { message: "尚未查到付款，请稍后重试。" });
    await processAfdianPayment(queriedOrder);
    return afdianAck(requestId);
  } catch (error) {
    const normalized = error instanceof PublicApiError ? error
      : error instanceof AfdianApiError ? new PublicApiError("AIC-BILLING-4106", { message: "爱发电查单暂不可用。" })
      : new PublicApiError("AIC-SYS-5000");
    return failureResponse(normalized, requestId, "/api/billing/webhooks/afdian", startedAt, "AIC-SYS-5000", request);
  }
}
