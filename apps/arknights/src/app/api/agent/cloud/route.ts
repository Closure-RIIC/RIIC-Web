import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, readJsonBody, successResponse } from "@riic/platform-server/api-contract";
import { requireFeatureSession } from "@/server/auth/feature-access";
import { changeCloud, readCloud } from "@/server/agent/cloud";

export async function handleCloud(request: Request) {
  const id = createRequestId();
  const start = performance.now();
  try {
    if (request.method === "POST") assertSameOrigin(request);
    const { user } = await requireFeatureSession(request,"agent");
    enforceRateLimit("agent-cloud",user.id,60,60000);
    const result = request.method === "GET" ? await readCloud(user.id)
      : await changeCloud(user.id,await readJsonBody(request,1024*1024));
    const response = successResponse(result,id);
    response.headers.set("Cache-Control","private, no-store");
    return response;
  } catch (error) {
    return failureResponse(error,id,"/api/agent/cloud",start,"AIC-SYS-5000",request);
  }
}
