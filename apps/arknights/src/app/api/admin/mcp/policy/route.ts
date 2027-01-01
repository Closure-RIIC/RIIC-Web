import {
  assertSameOrigin,
  createRequestId,
  enforceRateLimit,
  failureResponse,
  readJsonBody,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteAdmin } from "@riic/platform-server/auth/authorization";
import { updateAdminMcpPolicy } from "@/server/mcp/admin";

export async function PUT(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const { session } = await requireWebsiteAdmin(request);
    assertSameOrigin(request);
    enforceRateLimit("admin-mcp-policy-write", session.user.id, 30, 60_000);
    const body = await readJsonBody(request, 64 * 1024);
    return successResponse(await updateAdminMcpPolicy(session.user.id, body), requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/admin/mcp/policy", startedAt, "AIC-SYS-5000", request);
  }
}
