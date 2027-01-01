import {
  createRequestId,
  successResponse,
} from "@riic/platform-server/api-contract";
import { getMaaOperboxSnapshot } from "@riic/platform-server/workspace";
import { authenticateMcpApiKey } from "@/server/mcp/api-keys";
import { withMcpDbBudget } from "@/server/mcp/db-gate";
import { mcpFailureResponse } from "@/server/mcp/http-response";
import { buildMcpAccountLimitsView, withMcpEndpointGuard } from "@/server/mcp/invoke";
import { getMcpWalletReadOnly } from "@/server/mcp/wallet-read";

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    const caller = await authenticateMcpApiKey(request);
    const data = await withMcpEndpointGuard("account", request, caller, async () => {
      const { wallet, maa } = await withMcpDbBudget(async () => {
        const nextWallet = await getMcpWalletReadOnly(caller.userId);
        const nextMaa = await getMaaOperboxSnapshot(caller.userId).catch(() => null);
        return { wallet: nextWallet, maa: nextMaa };
      });
      const limitsView = buildMcpAccountLimitsView(caller.policy, wallet.totalPoints > 0);
      return {
        key: caller.apiKey,
        wallet,
        ...limitsView,
        capabilities: {
          sklandLiveSync: false,
          cloudMaaBox: Boolean(maa && maa.length > 0),
        },
      };
    });
    return successResponse(data, requestId);
  } catch (error) {
    return mcpFailureResponse(error, requestId, "/api/v1/account", startedAt, "AIC-SYS-5000", request);
  }
}
