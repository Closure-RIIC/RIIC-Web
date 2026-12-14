import { assemblePrompt } from "@riic/agent-core/runtime/prompt";
import { adaptiveSteps, waitingForApproval } from "@riic/agent-core/runtime/steps";
import { scopeTools, requestedGroups } from "@riic/agent-tools-arknights";
import { restoreAgentScheduleContext } from "@/server/agent/schedule-context-service";
import { scheduleContextPrompt } from "@/server/agent/schedule-context";
import { convertToModelMessages, createUIMessageStreamResponse, stepCountIs, streamText, type ToolSet, type UIMessage } from "ai";

import { assertSameOrigin, createRequestId, enforceRateLimit, failureResponse, PublicApiError, readJsonBody, successResponse } from "@riic/platform-server/api-contract";
import { requireFeatureSession } from "@/server/auth/feature-access";
import { createAgentUsage, finalizeAgentUsage, getWallet } from "@/server/billing/service";
import { agentLlmSettings, agentModelChoices } from "@/server/agent/config";
import { getAgentModel } from "@/server/agent/llm";
import { createAgentStreamPolicy } from "@/server/agent/stream-policy";
import { buildAgentSystemPrompt } from "@/server/agent/persona";
import { listBuiltinAgentPersonas, resolveAgentPersonaContent } from "@/server/agent/persona-catalog";
import { buildAgentTools } from "@/server/agent/tools";
import { calculateAgentTokenCost, sumAgentCacheWriteTokens } from "@/server/billing/pricing";
import { findModelRate } from "@/server/billing/rate-policy";
import { splitPoints } from "@/server/billing/points";
import { agentGatewayEnabled, gatewaySettings } from "@/server/agent/gateway-runtime";
import { gatewayChat } from "@/server/agent/gateway-chat";
import { AgentAccountingError, activeAgentPolicies } from "@/server/billing/agent-accounting";
import { configuredAgentChoices } from "@/server/agent/model-catalog";
import { isAgentModelId } from "@/agent-models";
import { agentRequestBodyLimit } from "@/agent-image-limits";
import { AgentFilterError } from "@/server/agent/filter-policy";
import { AgentHistoryError, prepareAgentHistory } from "@/server/agent/message-history";
import { withAgentAnswerBoundary } from "@/server/agent/answer-boundary";
import { activeAgentResources } from "@/server/agent/resources";
import { agentPageContextPrompt, normalizeAgentPageContext } from "@/agent-page-context";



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
    const body = (await readJsonBody(request, bodyLimit)) as { cloudVersion?: unknown; trigger?: unknown; cloudScope?: unknown; planChoice?: unknown; deepPlan?: unknown; model?: unknown; images?: unknown; planArtifactIds?: unknown; id?: unknown; conversationId?: unknown; attemptId?: unknown; messages?: UIMessage[]; pageContext?: unknown; persona?: { id?: unknown; kind?: unknown; name?: unknown; content?: unknown } };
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
    const preferences = body.cloudScope === undefined ? "" :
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
    const pricedAt = new Date();
    // Validate the configured model before any provider request or tool execution.
    try {
      findModelRate(rates.policy, rateProvider, settings.model);
    } catch {
      throw new AgentAccountingError("policy_unavailable", "当前模型的计费配置不可用，请联系管理员。");
    }
    const messages = await prepareAgentHistory(body.messages, async () => {}, { images: body.images });
    if (body.cloudVersion !== undefined || body.deepPlan === true || body.planChoice !== undefined || requestedGroups(messages).planning) {
      const entry = directPolicies.models.policy.models.find(model => model.id === settings.provider);
      if (!entry) throw new PublicApiError("AIC-REQ-1001");
      return gatewayChat(request, session.user.id, requestId, {
        ...body, messages: body.messages, pageContext, preferences,
        conversationId: body.conversationId ?? body.id ?? requestId, attemptId: body.attemptId ?? requestId,
      }, personaContent, resources ?? undefined, directPolicies, {
        model: getAgentModel(settings), selection: { ...entry, model: settings.model, provider: rateProvider,
          policyVersion: directPolicies.models.id, vision: false, protocol: "chat", maxImages: 0 },
      });
    }
    const conversationId = body.conversationId ?? body.id;
    // Old direct clients omitted the conversation ID and cannot use a saved schedule.
    const noPlanReferences = body.planArtifactIds === undefined || (Array.isArray(body.planArtifactIds) && body.planArtifactIds.length === 0);
    const scheduleContext = conversationId == null && noPlanReferences ? undefined
      : restoreAgentScheduleContext(session.user.id, conversationId, body.planArtifactIds);
    const tools: ToolSet = buildAgentTools({ request, scheduleContext, solvePoints: rates.policy.toolPoints, userId: session.user.id, resourceId: resources?.id, resources: resources?.policy });
    const sessionTools = scopeTools(tools, messages, undefined, async () => (await import("./persona.ts")).toolGuidance(resources?.policy));
    const streamPolicy = createAgentStreamPolicy(request.signal);
    const result = streamText({
      ...streamPolicy.options,
      model: withAgentAnswerBoundary(getAgentModel(settings)),
      system: assemblePrompt({
        core: await buildAgentSystemPrompt(personaContent, resources?.policy),
        context: [preferences, agentPageContextPrompt(pageContext), scheduleContext && await scheduleContextPrompt(scheduleContext)],
        tools: [sessionTools.rules, await sessionTools.guidance()],
      }),
      messages: await convertToModelMessages(messages, { tools }),
      tools, prepareStep: adaptiveSteps(sessionTools.prepareStep),
      stopWhen: [stepCountIs(12), ({ steps }) => waitingForApproval(steps.at(-1))],
      onFinish: async (event) => {
        const usageIds = new Set<string>();
        for (const candidate of event.toolResults ?? []) {
          const output = (candidate as { output?: unknown }).output;
          if (!output || typeof output !== "object") continue;
          const billing = (output as { billing?: unknown }).billing;
          if (!billing || typeof billing !== "object") continue;
          const usageId = (billing as { usageId?: unknown }).usageId;
          if (typeof usageId === "string") usageIds.add(usageId);
        }
        // A pure conversation has no tool fee, but its measured token usage is
        // still billed as its own usage record.
        if (usageIds.size === 0) {
          usageIds.add(await createAgentUsage({
            userId: session.user.id,
            toolName: "agent_chat",
            runId: requestId,
            idempotencyKey: `agent_chat:${requestId}`,
          }));
        }
        const usage = event.totalUsage;
        const model = String(event.response.modelId ?? "unknown");
        const usageIdList = [...usageIds];
        let turnPricing: ReturnType<typeof calculateAgentTokenCost> | undefined;
        let cacheWriteTokens: number | undefined;
        try {
          if (model !== settings.model || event.steps.length === 0 || event.steps.some(step => step.response.modelId !== settings.model)) {
            throw new Error("Unexpected response model");
          }
          cacheWriteTokens = sumAgentCacheWriteTokens(event.steps.map(step => step.usage));
          turnPricing = calculateAgentTokenCost(rates.policy, rateProvider, model, {
            inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.inputTokenDetails?.cacheReadTokens,
            cacheWriteTokens,
          }, pricedAt);
        } catch {
          // Preserve an unconfirmed usage record instead of inventing a zero charge.
        }
        const splitTokens = (total: number | undefined, index: number) => {
          const normalized = Math.max(0, Math.floor(total ?? 0));
          const count = Math.max(1, usageIdList.length);
          return Math.floor(normalized / count) + (index < normalized % count ? 1 : 0);
        };
        for (const [index, usageId] of usageIdList.entries()) {
          // Provider usage is reported at the model-step level. When one turn
          // invokes multiple billable tools, split the step totals once so the
          // same token usage is not charged repeatedly to every tool record.
          const measuredWriteTokens = cacheWriteTokens === undefined ? undefined : splitTokens(cacheWriteTokens, index);
          const outputTokens = splitTokens(usage.outputTokens, index);
          const cachedInputTokens = splitTokens(usage.inputTokenDetails?.cacheReadTokens, index);
          // Partition exclusive input buckets before splitting so every record
          // preserves input >= cache read + cache write, including one-token shares.
          const inputTokens = turnPricing
            ? splitTokens(usage.inputTokens! - (usage.inputTokenDetails?.cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0), index) + cachedInputTokens + (measuredWriteTokens ?? 0)
            : splitTokens(usage.inputTokens, index);
          const pricing = turnPricing ? calculateAgentTokenCost(rates.policy, rateProvider, model, {
            inputTokens: usage.inputTokens === undefined ? undefined : inputTokens,
            outputTokens: usage.outputTokens === undefined ? undefined : outputTokens,
            cachedInputTokens: usage.inputTokenDetails?.cacheReadTokens === undefined ? undefined : cachedInputTokens,
            cacheWriteTokens: measuredWriteTokens,
          }, pricedAt) : undefined;
          await finalizeAgentUsage({
            usageId,
            inputTokens: usage.inputTokens === undefined ? undefined : inputTokens,
            outputTokens: usage.outputTokens === undefined ? undefined : outputTokens,
            cachedInputTokens: usage.inputTokenDetails?.cacheReadTokens === undefined ? undefined : cachedInputTokens,
            cacheWriteTokens: measuredWriteTokens,
            upstreamCostRmbFen: pricing?.providerCostRmbFen,
            chargedCostRmbFen: pricing?.chargedCostRmbFen,
            chargedPoints: turnPricing ? splitPoints(turnPricing.chargedPoints, usageIdList.length, index) : undefined,
            metadata: {
              model,
              finishReason: event.finishReason,
              pricing,
              rateVersion: rates.id,
              ratePolicy: rates.policy,
              pricedAt: pricedAt.toISOString(),
              usageConfirmed: turnPricing !== undefined,
            },
          });
        }
      },
    });
    const stream = result.toUIMessageStream({
      sendReasoning: false,
      onError: (error) => {
        const message = streamPolicy.errorText(error);
        console.error(JSON.stringify({
          level: "error",
          event: "agent_stream_error",
          requestId,
          message,
        }));
        return message;
      },
    });
    return createUIMessageStreamResponse({
      headers: { "X-Request-Id": requestId, "X-Agent-Resource-Version": resources?.id ?? "configured" },
      stream: stream.pipeThrough(streamPolicy.transform),
    });
  } catch (error) {
    return failureResponse(error instanceof AgentFilterError || error instanceof AgentAccountingError || error instanceof AgentHistoryError
      ? new PublicApiError("AIC-REQ-1001", { message: error.message }) : error, requestId, "/api/agent/chat", startedAt);
  }
}
