import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, PublicApiError, readJsonBody } from "@riic/platform-server/api-contract";
import { parseAgentResumeRequest } from "@riic/contracts/agent";
import { AgentFilterError } from "@riic/agent-core/safety";

import { requireFeatureSession } from "@/server/auth/feature-access";
import { AgentAccountingError } from "@/server/billing/agent-accounting";
import { agentGatewayEnabled } from "@/server/agent/gateway-config";
import { resumeHostAgentRun } from "@/server/agent/host-runtime";

export async function POST(request: Request, context: { params: Promise<{ runId: string }> }) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    const session = await requireFeatureSession(request, "agent");
    if (agentGatewayEnabled()) enforceRateLimit("agent-resume", session.user.id, 20, 60_000);
    const { runId } = await context.params;
    const rawBody = await readJsonBody(request, 64 * 1024);
    let resume;
    try {
      resume = parseAgentResumeRequest(rawBody);
    } catch (error) {
      throw new PublicApiError("AIC-REQ-1001", { message: error instanceof Error ? error.message : "确认请求格式无效。" });
    }
    return await resumeHostAgentRun({
      request,
      userId: session.user.id,
      requestId,
      runId,
      resume,
    });
  } catch (error) {
    return failureResponse(
      error instanceof AgentFilterError || error instanceof AgentAccountingError
        ? new PublicApiError("AIC-REQ-1001", { message: error.message })
        : error,
      requestId,
      "/api/agent/runs/:runId/resume",
      startedAt,
      "AIC-SYS-5000",
      request,
    );
  }
}
