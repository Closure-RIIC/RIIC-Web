import type { UIMessage } from "ai";
import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, PublicApiError, readJsonBody, successResponse } from "@riic/platform-server/api-contract";
import { AgentFilterError } from "@riic/agent-core/safety";

import { agentRequestBodyLimit } from "@/agent-image-limits";
import { normalizeAgentPageContext } from "@/agent-page-context";
import { requireFeatureSession } from "@/server/auth/feature-access";
import { activeAgentPolicies, AgentAccountingError } from "@/server/billing/agent-accounting";
import { configuredAgentChoices } from "@/server/billing/model-policy";
import { getWallet } from "@/server/billing/service";
import { agentLlmSettings, agentModelChoices } from "@/server/agent/config";
import { agentGatewayEnabled, gatewaySettings } from "@/server/agent/gateway-config";
import { startHostAgentChat } from "@/server/agent/host-runtime";
import { AgentHistoryError } from "@/server/agent/message-history";
import { listBuiltinAgentPersonas, resolveAgentPersonaContent } from "@/server/agent/persona-catalog";
import { activeAgentResources } from "@/server/agent/resources";

async function requireAgentAccess(request: Request) {
  const session = await requireFeatureSession(request, "agent");
  const wallet = await getWallet(session.user.id);
  if (wallet.totalPoints <= 0) {
    throw new PublicApiError("AIC-BILLING-4101", { message: "可用积分不足，请先充值。对话按实际 Token 用量计费，成功求解另扣 1 积分。" });
  }
  return { session, wallet };
}

export async function GET(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    await requireAgentAccess(request);
    const settings = agentLlmSettings();
    const automatic = agentGatewayEnabled();
    if (automatic) gatewaySettings();
    const policies = automatic ? await activeAgentPolicies() : null;
    const choices = policies
      ? configuredAgentChoices(policies.models.policy, policies.rates.policy)
      : agentModelChoices();
    return successResponse(
      {
        enabled: automatic || settings.configured,
        automatic: false,
        gateway: automatic,
        defaultModel: policies?.models.policy.defaultModel ?? settings.provider,
        provider: settings.configured ? settings.provider : null,
        model: settings.configured ? settings.model : null,
        personas: await listBuiltinAgentPersonas((await activeAgentResources())?.policy),
        models: choices,
      },
      requestId,
    );
  } catch (error) {
    return failureResponse(error, requestId, "/api/agent/chat", startedAt, "AIC-SYS-5000", request);
  }
}

export async function POST(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    const { session } = await requireAgentAccess(request);
    const automatic = agentGatewayEnabled();
    if (automatic) enforceRateLimit("agent-chat", session.user.id, 20, 60_000);
    // Bound transport before parsing with the same policy snapshot used for this run.
    // Selection-specific counts and decoded sizes are checked by prepareAgentHistory.
    const policies = automatic ? await activeAgentPolicies() : undefined;
    const bodyLimit = Math.max(
      agentRequestBodyLimit(),
      ...(policies?.models.policy.models.filter(model => model.enabled).map(agentRequestBodyLimit) ?? []),
    );
    const body = (await readJsonBody(request, bodyLimit)) as {
      model?: unknown;
      mode?: unknown;
      images?: unknown;
      planArtifactIds?: unknown;
      id?: unknown;
      conversationId?: unknown;
      attemptId?: unknown;
      messages?: UIMessage[];
      pageContext?: unknown;
      persona?: { id?: unknown; kind?: unknown; name?: unknown; content?: unknown };
    };
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      throw new PublicApiError("AIC-REQ-1001", { message: "缺少对话消息。" });
    }
    const pageContext = body.pageContext == null ? null : normalizeAgentPageContext(body.pageContext);
    if (body.pageContext != null && !pageContext) {
      throw new PublicApiError("AIC-REQ-1001", { message: "当前页面摘要无效，请刷新页面后重试。" });
    }
    const resources = await activeAgentResources();
    let personaContent: string | null | undefined;
    try {
      personaContent = await resolveAgentPersonaContent(body.persona, resources?.policy);
    } catch (error) {
      throw new PublicApiError("AIC-REQ-1001", { message: "所选人格卡暂不可用，请重新选择。", cause: error });
    }
    return await startHostAgentChat({
      request,
      userId: session.user.id,
      requestId,
      conversationId: body.conversationId ?? body.id,
      attemptId: body.attemptId,
      model: body.model,
      mode: body.mode,
      images: body.images,
      planArtifactIds: body.planArtifactIds,
      messages: body.messages,
      pageContext,
      personaContent,
      resources: resources ?? undefined,
      policies,
    });
  } catch (error) {
    return failureResponse(
      error instanceof AgentFilterError || error instanceof AgentAccountingError || error instanceof AgentHistoryError
        ? new PublicApiError("AIC-REQ-1001", { message: error.message })
        : error,
      requestId,
      "/api/agent/chat",
      startedAt,
      "AIC-SYS-5000",
      request,
    );
  }
}
