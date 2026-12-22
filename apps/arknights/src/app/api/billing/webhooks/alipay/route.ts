import { enforceRateLimit, PublicApiError, readRequestBody, requestClientIp } from "@riic/platform-server/api-contract";
import { verifyAlipayNotification } from "@/server/billing/alipay";
import { processAlipayPayment } from "@/server/billing/payments";

function reply(status: number) {
  return new Response(status === 200 ? "success" : "fail", {
    status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function POST(request: Request) {
  try {
    enforceRateLimit("alipay-webhook", requestClientIp(request), 180, 60_000);
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") return reply(415);
    const bytes = await readRequestBody(request, 64 * 1024);
    const payment = verifyAlipayNotification(new URLSearchParams(new TextDecoder().decode(bytes)));
    if (!payment) return reply(401);
    if (!payment.success) return reply(["TRADE_CLOSED", "WAIT_BUYER_PAY"].includes(payment.state) ? 200 : 400);
    const result = await processAlipayPayment(payment, "webhook");
    return reply(result.accepted ? 200 : 409);
  } catch (error) {
    if (error instanceof PublicApiError) return reply(error.status);
    console.error(JSON.stringify({ event: "alipay_callback_failed" }));
    return reply(500);
  }
}
