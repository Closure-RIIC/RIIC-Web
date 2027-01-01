import {
  assertSameOrigin,
  createRequestId,
  enforceRateLimit,
  failureResponse,
  readJsonBody,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteSession } from "@riic/platform-server/auth/authorization";
import {
  assertWebsiteUserCanManageMcpKeys,
  createUserMcpApiKey,
  listUserMcpApiKeys,
} from "@/server/mcp/api-keys";

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const session = await requireWebsiteSession(request);
    await assertWebsiteUserCanManageMcpKeys(session.user.id);
    enforceRateLimit("account-api-keys-read", session.user.id, 60, 60_000);
    return successResponse(await listUserMcpApiKeys(session.user.id), requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/account/api-keys", startedAt, "AIC-SYS-5000", request);
  }
}

export async function POST(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    const session = await requireWebsiteSession(request);
    await assertWebsiteUserCanManageMcpKeys(session.user.id);
    enforceRateLimit("account-api-keys-write", session.user.id, 10, 60_000);
    const body = await readJsonBody(request, 16 * 1024) as { name?: unknown; expiresInDays?: unknown };
    const created = await createUserMcpApiKey({
      userId: session.user.id,
      name: body.name,
      expiresInDays: body.expiresInDays,
    });
    return successResponse(created, requestId, 201);
  } catch (error) {
    return failureResponse(error, requestId, "/api/account/api-keys", startedAt, "AIC-SYS-5000", request);
  }
}
