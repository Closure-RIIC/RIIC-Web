import {
  createRequestId,
  successResponse,
} from "@riic/platform-server/api-contract";
import { authenticateMcpApiKey } from "@/server/mcp/api-keys";
import { mcpFailureResponse } from "@/server/mcp/http-response";
import { withMcpEndpointGuard } from "@/server/mcp/invoke";
import { listPublicMcpToolDescriptors } from "@/server/mcp/tools";

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const caller = await authenticateMcpApiKey(request);
    const data = await withMcpEndpointGuard("tools", request, caller, async () =>
      listPublicMcpToolDescriptors(caller.policy),
    );
    return successResponse(data, requestId);
  } catch (error) {
    return mcpFailureResponse(error, requestId, "/api/v1/tools", startedAt, "AIC-SYS-5000", request);
  }
}
