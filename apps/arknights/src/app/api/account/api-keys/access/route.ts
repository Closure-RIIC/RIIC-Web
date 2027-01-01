import {
  createRequestId,
  failureResponse,
  successResponse,
} from "@riic/platform-server/api-contract";
import { websiteSession } from "@riic/platform-server/auth";
import { getWebsiteMcpApiKeysAccess } from "@/server/mcp/api-keys";

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const session = await websiteSession(request);
    const data = await getWebsiteMcpApiKeysAccess(session?.user.id ?? null);
    const response = successResponse(data, requestId);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    return failureResponse(error, requestId, "/api/account/api-keys/access", startedAt, "AIC-SYS-5000", request);
  }
}
