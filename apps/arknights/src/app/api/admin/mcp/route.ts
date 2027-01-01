import {
  createRequestId,
  failureResponse,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteAdmin } from "@riic/platform-server/auth/authorization";
import { getAdminMcpOverview } from "@/server/mcp/admin";

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    await requireWebsiteAdmin(request);
    const params = new URL(request.url).searchParams;
    return successResponse(await getAdminMcpOverview(params), requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/admin/mcp", startedAt, "AIC-SYS-5000", request);
  }
}
