import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, readJsonBody, successResponse } from "@riic/platform-server/api-contract";
import { requireFeatureSession } from "@/server/auth/feature-access";
import { confirmSchedule } from "@/server/agent/confirm-schedule";

export async function POST(request: Request) {
  const id = createRequestId();
  const start = performance.now();
  try {
    assertSameOrigin(request);
    const { user } = await requireFeatureSession(request,"agent");
    const body = await readJsonBody(request, 4096);
    if (body && typeof body === "object" && "patch" in body) enforceRateLimit("agent-confirm", user.id, 12, 60000);
    else enforceRateLimit("agent-confirm-status", user.id, 120, 60000);
    return successResponse(await confirmSchedule(request, user.id, body), id);
  } catch (error) {
    return failureResponse(error,id,"/api/agent/confirm",start,"AIC-SYS-5000",request);
  }
}
