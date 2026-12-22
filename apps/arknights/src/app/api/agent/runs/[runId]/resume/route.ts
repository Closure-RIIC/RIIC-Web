import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, readJsonBody } from "@riic/platform-server/api-contract";
import { requireFeatureSession } from "@/server/auth/feature-access";
import { resumeTask } from "@/server/agent/resume-task";

export async function POST(request: Request, runId: string) {
  const id = createRequestId();
  const start = performance.now();
  try {
    assertSameOrigin(request);
    const { user } = await requireFeatureSession(request, "agent");
    enforceRateLimit("agent-confirm", user.id, 12, 60000);
    return await resumeTask(request, user.id, runId, await readJsonBody(request, 4096), id);
  } catch (error) {
    return failureResponse(error, id, "/api/agent/runs/:runId/resume", start, "AIC-SYS-5000", request);
  }
}
