import {
  createRequestId,
  failureResponse,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteAdmin } from "@riic/platform-server/auth/authorization";
import { getLiveMcpConcurrencySnapshot } from "@/server/mcp/invoke";
import { getAdminMcpMetrics } from "@/server/mcp/metrics";

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    await requireWebsiteAdmin(request);
    const data = await getAdminMcpMetrics(
      new URL(request.url).searchParams,
      getLiveMcpConcurrencySnapshot(),
    );
    const response = successResponse(data, requestId);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    return failureResponse(error, requestId, "/api/admin/mcp/metrics", startedAt, "AIC-SYS-5000", request);
  }
}
