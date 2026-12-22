import { assertSameOrigin, enforceRateLimit, createRequestId, failureResponse, successResponse, PublicApiError } from "@riic/platform-server/api-contract";
import { requireFeatureActor, requireFeatureSession } from "@/server/auth/feature-access";
import { BillingError } from "@/server/billing/billing-error";
import { refreshAlipayOrder } from "@/server/billing/reconciliation";
import { resumeCheckout } from "@/server/billing/orders";
import { getOrder, getWallet, hidePendingOrder } from "@/server/billing/service";

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    const session = await requireFeatureSession(request, "billing");
    enforceRateLimit("billing-hide-order", session.user.id, 30, 60_000);
    const { id } = await context.params;
    if (!id || id.length > 120) throw new PublicApiError("AIC-DATA-8004");
    if (!await hidePendingOrder(session.user.id, id)) throw new PublicApiError("AIC-BILLING-4103", { message: "订单不存在或已付款，请刷新后重试。" });
    return successResponse({ deleted: true }, requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/billing/orders/[id]", startedAt, "AIC-SYS-5000", request);
  }
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const { session, isAdmin } = await requireFeatureActor(request, "billing");
    const { id } = await context.params;
    const params = new URL(request.url).searchParams;
    if (params.get("checkout") === "1") {
      enforceRateLimit("billing-resume", session.user.id, 20, 60_000);
      const location = await resumeCheckout(session.user.id, id, isAdmin);
      if (!location) throw new PublicApiError("AIC-BILLING-4103");
      return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    }
    if (params.get("refresh") === "1") {
      enforceRateLimit("billing-refresh", session.user.id, 15, 60_000);
      await refreshAlipayOrder(session.user.id, id);
    }
    const order = await getOrder(session.user.id, id, isAdmin);
    if (!order) throw new PublicApiError("AIC-DATA-8004");
    return successResponse({ order, wallet: await getWallet(session.user.id) }, requestId);
  } catch (error) {
    const normalized = error instanceof BillingError && error.code === "checkout_unavailable"
      ? new PublicApiError("AIC-BILLING-4106", { message: error.message }) : error;
    return failureResponse(normalized, requestId, "/api/billing/orders/[id]", startedAt, "AIC-SYS-5000", request);
  }
}
