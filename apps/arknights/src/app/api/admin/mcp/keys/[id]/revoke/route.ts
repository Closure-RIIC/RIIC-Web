import {
  assertSameOrigin,
  createRequestId,
  enforceRateLimit,
  failureResponse,
  readJsonBody,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteAdmin } from "@riic/platform-server/auth/authorization";
import { revokeAdminMcpApiKey } from "@/server/mcp/admin";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const { session } = await requireWebsiteAdmin(request);
    assertSameOrigin(request);
    enforceRateLimit("admin-mcp-key-revoke", session.user.id, 30, 60_000);
    const body = await readJsonBody(request, 16 * 1024);
    const { id } = await context.params;
    return successResponse(await revokeAdminMcpApiKey(session.user.id, id, body), requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/admin/mcp/keys/[id]/revoke", startedAt, "AIC-SYS-5000", request);
  }
}
