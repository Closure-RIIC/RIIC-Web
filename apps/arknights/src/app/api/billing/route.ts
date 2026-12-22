import { assertSameOrigin, enforceRateLimit, createRequestId, failureResponse, readJsonBody, successResponse, PublicApiError } from "@riic/platform-server/api-contract";
import { billingTestProductEnabled } from "@/server/billing/config";
import { pendingPasses } from "@/server/billing/monthly";
import { requireFeatureActor, requireFeatureSession } from "@/server/auth/feature-access";
import { BillingError, createBillingOrder, getWallet, listBillingProducts, listLedger, listOrders, listUsage, hideAllPendingOrders } from "@/server/billing/service";

export async function DELETE(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    const session = await requireFeatureSession(request, "billing");
    enforceRateLimit("billing-hide-all-orders", session.user.id, 10, 60_000);
    return successResponse({ deleted: await hideAllPendingOrders(session.user.id) }, requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/billing", startedAt, "AIC-SYS-5000", request);
  }
}


function normalizeBillingError(error: unknown): unknown {
  if (!(error instanceof BillingError)) return error;
  if (error.code === "insufficient_points") return new PublicApiError("AIC-BILLING-4101", { message: error.message });
  if (error.code === "invalid_product") return new PublicApiError("AIC-BILLING-4102", { message: error.message });
  if (error.code === "checkout_unavailable") return new PublicApiError("AIC-BILLING-4106", { message: error.message });
  return new PublicApiError("AIC-BILLING-4103", { message: error.message });
}

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const { session, isAdmin } = await requireFeatureActor(request, "billing");
    const url = new URL(request.url);
    const wallet = await getWallet(session.user.id);
    const [passes, ledger, orders, usage] = await Promise.all([
      pendingPasses(session.user.id),
      listLedger(session.user.id, Number(url.searchParams.get("ledgerLimit") ?? 40)),
      listOrders(session.user.id, 20, isAdmin),
      listUsage(session.user.id),
    ]);
    const canSimulatePayment = isAdmin && billingTestProductEnabled();
    return successResponse({ products: listBillingProducts(isAdmin), wallet, passes, ledger, orders, usage, canSimulatePayment, canManageCodes: isAdmin }, requestId);
  } catch (error) {
    return failureResponse(normalizeBillingError(error), requestId, "/api/billing", startedAt, "AIC-SYS-5000", request);
  }
}

export async function POST(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    const { session, isAdmin } = await requireFeatureActor(request, "billing");
    enforceRateLimit("billing-create", session.user.id, 12, 60_000);
    const body = await readJsonBody(request, 32 * 1024) as Record<string, unknown>;
    if (typeof body?.productId !== "string" || body.productId.length > 80
      || (body.provider !== undefined && typeof body.provider !== "string")
      || (body.quantity !== undefined && typeof body.quantity !== "number")
      || (body.mobile !== undefined && typeof body.mobile !== "boolean")) throw new PublicApiError("AIC-BILLING-4102");
    const key = request.headers.get("idempotency-key")?.trim();
    if (key !== undefined && (!key || key.length > 120)) throw new PublicApiError("AIC-REQ-1001");
    const result = await createBillingOrder(session.user.id, body.productId, body.provider, key,
      { isAdmin, quantity: body.quantity, mobile: body.mobile });
    return successResponse(result, requestId, 201);
  } catch (error) {
    return failureResponse(normalizeBillingError(error), requestId, "/api/billing", startedAt, "AIC-SYS-5000", request);
  }
}
