import { createRequestId, enforceRateLimit, failureResponse, PublicApiError } from "@riic/platform-server/api-contract";
import { requireFeatureSession } from "@/server/auth/feature-access";
import { readTaskStatus } from "@/server/agent/task-run";

export async function GET(request: Request, context: { params: Promise<{ runId: string }> }) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const session = await requireFeatureSession(request, "agent");
    enforceRateLimit("agent-task-status", session.user.id, 120, 60_000);
    const { runId } = await context.params;
    if (!/^[\w:-]{8,128}$/.test(runId)) throw new PublicApiError("AIC-REQ-1001", { message: "任务编号无效。" });
    return Response.json(await readTaskStatus(runId, session.user.id), {
      headers: { "Cache-Control": "private, no-store", "X-Request-Id": requestId },
    });
  } catch (error) {
    return failureResponse(error, requestId, "/api/agent/runs/:runId", startedAt, "AIC-SYS-5000", request);
  }
}
