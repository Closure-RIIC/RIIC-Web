import type { UIMessage } from "ai";
import { getWallet } from "@/server/billing/service";

import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, PublicApiError, readJsonBody, successResponse } from "@riic/platform-server/api-contract";
import { requireFeatureSession } from "@/server/auth/feature-access";
import { agentLlmSettings, agentModelChoices } from "@/server/agent/config";
import { getAgentModel } from "@/server/agent/llm";
import { listBuiltinAgentPersonas, resolveAgentPersonaContent } from "@/server/agent/persona-catalog";
import { findModelRate } from "@/server/billing/rate-policy";
import { agentGatewayEnabled, gatewaySettings } from "@/server/agent/gateway-runtime";
import { gatewayChat } from "@/server/agent/gateway-chat";
import { AgentAccountingError, activeAgentPolicies } from "@/server/billing/agent-accounting";
import { configuredAgentChoices } from "@/server/agent/model-catalog";
import { isAgentModelId } from "@/agent-models";
import { agentRequestBodyLimit } from "@/agent-image-limits";
import { AgentFilterError } from "@/server/agent/filter-policy";
import { AgentHistoryError } from "@/server/agent/message-history";
import { activeAgentResources } from "@/server/agent/resources";
import { normalizeAgentPageContext } from "@/agent-page-context";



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
    const catalog = policies?.models;
    const choices = policies ? configuredAgentChoices(policies.models.policy, policies.rates.policy)
      : agentModelChoices().map(choice => ({ ...choice, vision: false, available: true }));
    return successResponse(
      {
        enabled: automatic || settings.configured,
        automatic: false,
        gateway: automatic,
        defaultModel: catalog?.policy.defaultModel ?? settings.provider,
        provider: settings.configured ? settings.provider : null,
        model: settings.configured ? settings.model : null,
        personas: await listBuiltinAgentPersonas((await activeAgentResources())?.policy),
        models: choices,
      },
      requestId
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
    enforceRateLimit("agent-chat", session.user.id, 20, 60_000);
    // Bound transport before parsing with the same policy snapshot used for this run.
    // Selection-specific counts and decoded sizes are checked by prepareAgentHistory.
    const policies = automatic ? await activeAgentPolicies() : undefined;
    const bodyLimit = Math.max(agentRequestBodyLimit(), ...(policies?.models.policy.models.filter(model => model.enabled).map(agentRequestBodyLimit) ?? []));
    type PersonaInput = { id?: unknown; kind?: unknown; name?: unknown; content?: unknown };
    const body = (await readJsonBody(request, bodyLimit)) as {
      expectedScope?: unknown; cloudVersion?: unknown; trigger?: unknown; continueAnswer?: unknown; cloudScope?: unknown; planChoice?: unknown;
      deepPlan?: unknown; model?: unknown; images?: unknown; planArtifactIds?: unknown; previousScheduleId?: unknown; previousSchedulePreview?: unknown; previewRef?: unknown; id?: unknown; conversationId?: unknown;
      attemptId?: unknown; messages?: UIMessage[]; pageContext?: unknown;
      persona?: PersonaInput; threadId?: unknown; idempotencyKey?: unknown; mode?: unknown;
      modelId?: unknown; personaSelection?: PersonaInput;
      scope?: { gameId?: unknown; serverId?: unknown; roleId?: unknown };
    };
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        (body.mode !== undefined && body.mode !== "auto" && body.mode !== "deep")) throw new PublicApiError("AIC-REQ-1001");
    body.conversationId ??= body.threadId;
    body.attemptId ??= body.idempotencyKey;
    if (body.model === undefined) body.model = body.modelId;
    body.persona ??= body.personaSelection;
    body.deepPlan ??= body.mode === "deep";
    if (body.expectedScope !== undefined || body.scope !== undefined) {
      const { agentScope } = await import("./cloud.ts");
      const { scopeId } = await import("./cloud-store.ts");
      const scope = await agentScope(session.user.id);
      if ((body.expectedScope !== undefined && body.expectedScope !== scopeId(scope)) ||
          (body.scope !== undefined && (body.scope?.gameId !== scope[1] || body.scope.serverId !== scope[2] || body.scope.roleId !== scope[3]))) {
        throw new PublicApiError("AIC-DATA-8004");
      }
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      const response = failureResponse(new Error("缺少对话消息。"), requestId, "/api/agent/chat", startedAt);
      return new Response(response.body, { status: 400, headers: response.headers });
    }
    const pageContext = body.pageContext == null ? null : normalizeAgentPageContext(body.pageContext);
    if (body.pageContext != null && !pageContext) throw new PublicApiError("AIC-REQ-1001", { message: "当前页面摘要无效，请刷新页面后重试。" });
    let personaContent: string | null | undefined;
    const resources = await activeAgentResources();
    try { personaContent = await resolveAgentPersonaContent(body.persona, resources?.policy); }
    catch (error) {
      return failureResponse(new PublicApiError("AIC-REQ-1001", { message: "所选人格卡暂不可用，请重新选择。", cause: error }), requestId, "/api/agent/chat", startedAt);
    }
    if (body.model !== undefined && !(automatic && body.model === null) && !isAgentModelId(body.model)) throw new PublicApiError("AIC-REQ-1001", { message: "请选择可用的模型。" });
    if (body.images !== undefined && body.images !== "include" && body.images !== "exclude") throw new PublicApiError("AIC-REQ-1001", { message: "图片上下文选项无效。" });
    const preferences = body.cloudScope === undefined || body.cloudVersion !== undefined ? "" :
      await (await import("./cloud.ts")).preferenceContext(session.user.id,body.cloudScope);
    // The gateway owns credentials; the selected catalog entry owns routing for the whole run.
    if (automatic) return await gatewayChat(request, session.user.id, requestId, { ...body, messages: body.messages, pageContext, preferences }, personaContent, resources ?? undefined, policies);
    if (body.model !== undefined && body.model !== "deepseek" && body.model !== "glm") {
      throw new PublicApiError("AIC-REQ-1001", { message: "请选择可用的模型。" });
    }
    const settings = agentLlmSettings(body.model);
    if (!settings.configured) {
      const response = failureResponse(
        new Error(`AGENT_LLM_API_KEY 未配置（provider=${settings.provider}），请在本机 .env.local 填入后重启开发服务。`),
        requestId,
        "/api/agent/chat",
        startedAt
      );
      return new Response(response.body, { status: 503, headers: response.headers });
    }
    const directPolicies = await activeAgentPolicies();
    const rates = directPolicies.rates;
    const rateProvider = `riic-${settings.provider}`;
    // Validate the configured model before any provider request or tool execution.
    try {
      findModelRate(rates.policy, rateProvider, settings.model);
    } catch {
      throw new AgentAccountingError("policy_unavailable", "当前模型的计费配置不可用，请联系管理员。");
    }
    const entry = directPolicies.models.policy.models.find(model => model.id === settings.provider);
    if (!entry) throw new PublicApiError("AIC-REQ-1001");
    const conversationId = body.conversationId ?? body.id;
    // Legacy clients may omit a conversation, but cannot attach a saved plan without one.
    const noPlanReferences = body.planArtifactIds === undefined || (Array.isArray(body.planArtifactIds) && body.planArtifactIds.length === 0);
    if (conversationId == null && !noPlanReferences) throw new PublicApiError("AIC-REQ-1001");
    return await gatewayChat(request, session.user.id, requestId, {
      ...body, messages: body.messages, pageContext, preferences,
      conversationId: conversationId ?? requestId, attemptId: body.attemptId ?? requestId,
    }, personaContent, resources ?? undefined, directPolicies, {
      model: getAgentModel(settings), selection: { ...entry, model: settings.model, provider: rateProvider,
        policyVersion: directPolicies.models.id, vision: false, protocol: "chat", maxImages: 0 },
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AgentAccountingError" && "code" in error && error.code === "budget_limit") {
      return failureResponse(new PublicApiError("AIC-REQ-1002"), requestId, "/api/agent/chat", startedAt);
    }
    if (error instanceof AgentAccountingError && error.code === "insufficient_points") {
      return failureResponse(new PublicApiError("AIC-BILLING-4101", { message: error.message }), requestId, "/api/agent/chat", startedAt);
    }
    return failureResponse(error instanceof AgentFilterError || error instanceof AgentAccountingError || error instanceof AgentHistoryError
      ? new PublicApiError("AIC-REQ-1001", { message: error.message }) : error, requestId, "/api/agent/chat", startedAt);
  }
}
