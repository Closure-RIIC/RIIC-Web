import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, readJsonBody, successResponse } from "@riic/platform-server/api-contract";
import { requireFeatureSession } from "@/server/auth/feature-access";
import { changeCloud, readCloud } from "@/server/agent/cloud";

export async function agentCloudRequest<T>(request: Request, route: string, operation: (userId: string) => Promise<T>,
  status: (data: T) => number = () => 200) {
  const id = createRequestId();
  const start = performance.now();
  try {
    if (request.method !== "GET" && request.method !== "HEAD") assertSameOrigin(request);
    const { user } = await requireFeatureSession(request,"agent");
    enforceRateLimit("agent-cloud",user.id,60,60000);
    const result = await operation(user.id);
    return successResponse(result, id, status(result));
  } catch (error) {
    return failureResponse(error,id,route,start,"AIC-SYS-5000",request);
  }
}

export function handleCloud(request: Request) {
  return agentCloudRequest(request, "/api/agent/cloud", async userId => request.method === "GET" ? readCloud(userId)
    : changeCloud(userId, await readJsonBody(request, 1024 * 1024)), result => "saved" in result && !result.saved ? 409 : 200);
}
