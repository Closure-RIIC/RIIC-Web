import {
  createRequestId,
  successResponse,
} from "@riic/platform-server/api-contract";
import { authenticateMcpApiKey } from "@/server/mcp/api-keys";
import { mcpFailureResponse } from "@/server/mcp/http-response";
import { invokeMcpTool } from "@/server/mcp/invoke";

export async function POST(request: Request, context: { params: Promise<{ name: string }> }) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const caller = await authenticateMcpApiKey(request);
    const { name } = await context.params;
    const output = await invokeMcpTool({
      request,
      caller,
      toolName: name,
      requestId,
    });
    return successResponse(output, requestId);
  } catch (error) {
    return mcpFailureResponse(error, requestId, "/api/v1/tools/[name]/invoke", startedAt, "AIC-SYS-5000", request);
  }
}
