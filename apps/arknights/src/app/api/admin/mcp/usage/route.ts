import {
  createRequestId,
  failureResponse,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteAdmin } from "@riic/platform-server/auth/authorization";
import { getAdminApiUsage } from "@/server/mcp/usage";

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    await requireWebsiteAdmin(request);
    const data = await getAdminApiUsage(new URL(request.url).searchParams);
    const response = successResponse(data, requestId);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    return failureResponse(error, requestId, "/api/admin/mcp/usage", startedAt, "AIC-SYS-5000", request);
  }
}
