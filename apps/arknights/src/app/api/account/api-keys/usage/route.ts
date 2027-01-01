import {
  createRequestId,
  enforceRateLimit,
  failureResponse,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteSession } from "@riic/platform-server/auth/authorization";
import { assertWebsiteUserCanManageMcpKeys } from "@/server/mcp/api-keys";
import { getUserApiUsage } from "@/server/mcp/usage";

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const session = await requireWebsiteSession(request);
    await assertWebsiteUserCanManageMcpKeys(session.user.id, { allowUnverified: true });
    enforceRateLimit("account-api-keys-read", session.user.id, 60, 60_000);
    const data = await getUserApiUsage(session.user.id, new URL(request.url).searchParams);
    const response = successResponse(data, requestId);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (error) {
    return failureResponse(error, requestId, "/api/account/api-keys/usage", startedAt, "AIC-SYS-5000", request);
  }
}
