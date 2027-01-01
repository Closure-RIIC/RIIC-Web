import {
  assertSameOrigin,
  createRequestId,
  enforceRateLimit,
  failureResponse,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteSession } from "@riic/platform-server/auth/authorization";
import {
  assertWebsiteUserCanManageMcpKeys,
  revokeUserMcpApiKey,
} from "@/server/mcp/api-keys";

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    const session = await requireWebsiteSession(request);
    await assertWebsiteUserCanManageMcpKeys(session.user.id, { allowUnverified: true });
    enforceRateLimit("account-api-keys-write", session.user.id, 10, 60_000);
    const { id } = await context.params;
    return successResponse(await revokeUserMcpApiKey(session.user.id, id), requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/account/api-keys/[id]", startedAt, "AIC-SYS-5000", request);
  }
}
