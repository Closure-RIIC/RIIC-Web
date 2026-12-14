import "@tanstack/react-start/server-only";

import { createHash, randomUUID } from "node:crypto";
import { convertToModelMessages, createUIMessageStreamResponse, type ToolSet, type UIMessage } from "ai";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { getDatabasePool } from "@riic/platform-server/db";
import {
  createGuardedAgentModel,
  withAgentAnswerBoundary,
  type AgentBillingHooks,
} from "@riic/agent-core/billing-guard";
import {
  createGatewayLanguageModel,
  BUILTIN_AGENT_MODELS,
  ModelRegistry,
  type AgentModelDefinition as CoreModelDefinition,
  type ResolvedAgentModel,
} from "@riic/agent-core/gateway";
import {
  AgentRunStateError,
  resumeAgentRun,
  streamAgentRun,
  type AgentGraphDeps,
  type AgentRunOutcome,
} from "@riic/agent-core/runtime";
import { AgentFilterError, compileFilterPolicy, createFilterPipeline } from "@riic/agent-core/safety";
import { ToolsetRegistry, type AgentToolContext } from "@riic/agent-core/toolsets";
import {
  createArknightsToolsets,
  scheduleContextPrompt,
  type ArknightsToolContext,
  type ArknightsToolsetDefinition,
} from "@riic/agent-tools-arknights";
import type { AgentChatMode, AgentPageContext as CorePageContext, AgentResumeRequest, ToolsetId } from "@riic/contracts/agent";

import { AGENT_MODELS, isAgentModelId, type AgentModelId } from "../../agent-models.ts";
import { DEFAULT_AGENT_IMAGE_LIMITS } from "../../agent-image-limits.ts";
import type { AgentModelPolicy, AgentModelSelection } from "../../agent-model-settings.ts";
import { agentPageContextPrompt, type AgentPageContext } from "../../agent-page-context.ts";
import {
  activeAgentPolicies,
  agentSessionId,
  beginAgentRun,
  billingTransaction,
  beginModelCall,
  beginToolCharge,
  finishModelCall,
  finishToolCharge,
  markRunDelivered,
  recordFilterEvent,
  settleAgentRun,
  type ActiveAgentPolicies,
} from "../billing/agent-accounting.ts";
import { canAcceptImages, configuredAgentRoutes, configuredModelName, reservedInputTokens, selectAgentModel } from "../billing/model-policy.ts";
import { findModelRate, MAX_AGENT_MODEL_STEPS, MAX_MODEL_CALL_OUTPUT_TOKENS, type RatePolicy } from "../billing/rate-policy.ts";
import { createArknightsDependencies } from "./arknights-dependencies.ts";
import { claimTask, finishDirectTask, readPendingTask, recordTaskOutput, suspendTask, type TaskOwner } from "./task-run.ts";
import { getAgentCheckpointer } from "./checkpointer.ts";
import { agentLlmSettings } from "./config.ts";
import { agentGatewayEnabled, gatewaySettings } from "./gateway-config.ts";
import { recordGatewayRoute } from "./gateway-route.ts";
import { knowledgeRulePrompt } from "./knowledge-source.ts";
import { getAgentModel } from "./llm.ts";
import { prepareAgentHistory } from "./message-history.ts";
import { loadPersonaBody } from "./persona.ts";
import type { AgentResourcePolicy } from "./resource-policy.ts";
import { activeAgentResources } from "./resources.ts";
import { restoreAgentScheduleContext } from "./schedule-context-service.ts";

export interface HostToolContext extends AgentToolContext, ArknightsToolContext {
  userId: string;
  threadId: string;
}

export interface StartHostChatInput {
  request: Request;
  userId: string;
  requestId: string;
  conversationId: unknown;
  attemptId?: unknown;
  model?: unknown;
  mode?: unknown;
  images?: unknown;
  planArtifactIds?: unknown;
  messages: UIMessage[];
  pageContext: AgentPageContext | null;
  personaContent?: string | null;
  resources?: { id: string; policy: AgentResourcePolicy };
  policies?: ActiveAgentPolicies;
}

export interface ResumeHostRunInput {
  request: Request;
  userId: string;
  requestId: string;
  runId: string;
  resume: AgentResumeRequest;
}

function taskOwner(input: StartHostChatInput, conversationId: string, modelId: AgentModelId, gateway: boolean): TaskOwner {
  return {
    userId: input.userId, conversationId, modelId, gateway,
    planArtifactIds: Array.isArray(input.planArtifactIds) ? input.planArtifactIds.filter((id): id is string => typeof id === "string") : [],
  };
}

function toCorePageContext(pageContext: AgentPageContext | null): CorePageContext | null {
  if (!pageContext) return null;
  return { page: pageContext.page, snapshot: pageContext as unknown as Record<string, unknown> };
}

function normalizeChatMode(value: unknown): AgentChatMode {
  return value === "deep" ? "deep" : "auto";
}

function toCoreModelDefinition(policy: AgentModelPolicy, id: AgentModelId): CoreModelDefinition {
  const entry = policy.models.find(item => item.id === id);
  const base = AGENT_MODELS[id];
  const builtin = BUILTIN_AGENT_MODELS.find(model => model.id === id)!;
  const vision = entry ? canAcceptImages(entry) : base.vision;
  const primaryModel = configuredModelName(id);
  const routes = configuredAgentRoutes(id);
  const fallbacks = routes.filter(route => !(route.provider === base.provider && route.model === primaryModel));
  return {
    id,
    label: entry?.label ?? base.label,
    provider: base.provider,
    model: primaryModel,
    protocol: base.protocol,
    capabilities: { ...builtin.capabilities, vision },
    contextWindow: builtin.contextWindow,
    reasoningEffort: builtin.reasoningEffort,
    maxOutputTokens: Math.min(entry?.maxOutputTokens ?? base.defaultMaxOutputTokens, MAX_MODEL_CALL_OUTPUT_TOKENS),
    ...(vision ? { maxImages: entry?.maxImages ?? DEFAULT_AGENT_IMAGE_LIMITS.maxImages } : {}),
    ...(fallbacks.length ? { fallbacks } : {}),
    gatewayModel: id === "deepseek" ? "group/riic-agent" : `${base.provider}/${primaryModel}`,
  };
}

export function createHostModelRegistry(policy: AgentModelPolicy): ModelRegistry {
  const defs = (["deepseek", "glm", "gpt"] as const).map(id => toCoreModelDefinition(policy, id));
  return new ModelRegistry(defs);
}

function resolveSelectionFromRegistry(registry: ModelRegistry, selection: AgentModelSelection): ResolvedAgentModel {
  const routes = selection.routes?.length ? selection.routes : [{ provider: selection.provider, model: selection.model }];
  return registry.resolve(selection.id, {
    defaultId: selection.id,
    routes: () => routes,
  });
}

async function buildArknightsRegistry(resources?: AgentResourcePolicy): Promise<ToolsetRegistry<HostToolContext>> {
  const deps = createArknightsDependencies({ resources });
  const baseToolsets = createArknightsToolsets(deps);
  const extraKnowledgeRules = await knowledgeRulePrompt(resources);
  const toolsets = baseToolsets.map((def: ArknightsToolsetDefinition) => (
    def.id === "knowledge-rag" && extraKnowledgeRules.trim()
      ? { ...def, rulePrompt: `${def.rulePrompt}\n\n${extraKnowledgeRules}` }
      : def
  ));
  return new ToolsetRegistry<HostToolContext>(toolsets);
}

async function resolvePersonaText(personaContent: string | null | undefined, resources?: AgentResourcePolicy): Promise<string | null> {
  if (personaContent === null) return null;
  if (typeof personaContent === "string" && personaContent.trim()) return personaContent.trim();
  return resources?.defaultPersona?.trim() || await loadPersonaBody();
}

function wrapScheduleDelivery(runId: string, gateway = true): (tools: ToolSet) => ToolSet {
  return (tools: ToolSet) => {
    const solve = tools.solve_schedule;
    if (!solve?.execute) return tools;
    const execute = solve.execute;
    return {
      ...tools,
      solve_schedule: {
        ...solve,
        execute: async (input, options) => {
          const chargeId = gateway ? await beginToolCharge(runId, options.toolCallId, "solve_schedule") : null;
          try {
            const output = await execute(input, options);
            const success = Boolean(output && typeof output === "object" && "solved" in output && output.solved === true);
            const persist = (client: import("pg").PoolClient) => recordTaskOutput(client, runId, options.toolCallId, output);
            if (chargeId) await finishToolCharge(chargeId, success, persist);
            else if (success) await billingTransaction(persist);
            return output;
          } catch (error) {
            if (chargeId) await finishToolCharge(chargeId, false);
            throw error;
          }
        },
      },
    };
  };
}

function createGatewayBillingHooks(input: {
  runId: string;
  selection: AgentModelSelection;
  sessionId: string;
  ratePolicy: RatePolicy;
  stepOffset?: number;
}): AgentBillingHooks {
  const stepOffset = input.stepOffset ?? 0;
  let activePolicy = input.ratePolicy;
  return {
    async beginCall({ step, model, estimate, continuation }) {
      const inputTokens = reservedInputTokens(input.selection, estimate.promptBytes, estimate.imageCount);
      const maxOutputTokens = Math.min(estimate.maxOutputTokens, MAX_MODEL_CALL_OUTPUT_TOKENS);
      const reservation = await beginModelCall(input.runId, stepOffset + step, {
        provider: model.provider,
        model: model.model,
        routes: model.routes,
        inputTokens,
        maxOutputTokens,
      }, { continuation });
      activePolicy = reservation.policy;
      return { callId: reservation.id, maxOutputTokens: reservation.outputTokenOverride ?? maxOutputTokens };
    },
    acceptRoute(route) {
      findModelRate(activePolicy, route.provider, route.model);
    },
    async finishCall(settlement) {
      await finishModelCall({
        id: settlement.callId,
        provider: settlement.route?.provider,
        model: settlement.route?.model,
        gatewayRequestId: settlement.gatewayRequestId,
        usage: settlement.usage,
        error: settlement.error,
      });
      await recordGatewayRoute({
        callId: settlement.callId,
        runId: input.runId,
        sessionId: input.sessionId,
        startedAt: settlement.startedAt,
        model: settlement.route ? `${settlement.route.provider}/${settlement.route.model}` : undefined,
      });
    },
  };
}

function settlementState(status: AgentRunOutcome["status"]): "completed" | "failed" | "cancelled" {
  if (status === "completed" || status === "incomplete") return "completed";
  if (status === "cancelled") return "cancelled";
  return "failed";
}

function createGatewayRuntimeBundle(input: {
  runId: string;
  userId: string;
  requestId: string;
  conversationId: string;
  selection: AgentModelSelection;
  policies: ActiveAgentPolicies;
  stepOffset?: number;
}) {
  const registry = createHostModelRegistry(input.policies.models.policy);
  const resolvedModel = resolveSelectionFromRegistry(registry, input.selection);
  const sessionId = agentSessionId(input.userId, input.conversationId);
  const gw = gatewaySettings(resolvedModel);
  const compiledFilter = compileFilterPolicy(input.policies.filter.policy);
  const recordFilter = ({ stage, ruleIds }: { stage: string; ruleIds: string[] }) =>
    recordFilterEvent({ requestId: input.requestId, userId: input.userId, version: input.policies.filter.id, stage, ruleIds });
  const filterPipeline = createFilterPipeline({ filter: compiledFilter, record: recordFilter });
  let delivered = false;
  const guarded = createGuardedAgentModel({
    model: createGatewayLanguageModel(resolvedModel, { baseURL: gw.baseURL, apiKey: gw.apiKey, sessionId }),
    selection: resolvedModel,
    maxSteps: MAX_AGENT_MODEL_STEPS - (input.stepOffset ?? 0),
    registry,
    billing: createGatewayBillingHooks({
      runId: input.runId,
      selection: input.selection,
      sessionId,
      ratePolicy: input.policies.rates.policy,
      stepOffset: input.stepOffset,
    }),
    filter: { filter: compiledFilter, record: recordFilter },
    onDelivered: async () => {
      if (delivered) return;
      delivered = true;
      await markRunDelivered(input.runId);
    },
  });
  return { resolvedModel, filterPipeline, guarded };
}

function createStreamResponse(input: {
  stream: ReturnType<typeof streamAgentRun>;
  requestId: string;
  runId: string;
  resourceVersion?: string;
}) {
  // Drain the SSE stream even if the browser disconnects so LangGraph & billing settle cleanly.
  return createUIMessageStreamResponse({
    headers: {
      "X-Request-Id": input.requestId,
      "X-Agent-Run-Id": input.runId,
      "X-Agent-Resource-Version": input.resourceVersion ?? "configured",
    },
    stream: input.stream,
    consumeSseStream: ({ stream }) => stream.pipeTo(new WritableStream()).catch(error => {
      console.error("Agent stream consumption failed", { runId: input.runId, error });
    }),
  });
}

/**
 * Start a chat turn (`POST /api/agent/chat`) backed by `@riic/agent-core`'s LangGraph + AI SDK 7 runtime.
 * Supports both production gateway billing mode and local direct-LLM development mode.
 */
export async function startHostAgentChat(input: StartHostChatInput): Promise<Response> {
  const automatic = agentGatewayEnabled();
  const mode = normalizeChatMode(input.mode);
  const persona = await resolvePersonaText(input.personaContent, input.resources?.policy);

  if (automatic) {
    gatewaySettings();
    const conversationId = input.conversationId;
    const attemptId = input.attemptId;
    if (typeof conversationId !== "string" || !/^[\w:-]{1,128}$/.test(conversationId)
      || typeof attemptId !== "string" || !/^[\w-]{16,128}$/.test(attemptId)) {
      throw new PublicApiError("AIC-REQ-1001", { message: "请刷新页面后重新发送。" });
    }
    const policies = input.policies ?? await activeAgentPolicies();
    let selection: AgentModelSelection;
    try { selection = selectAgentModel(input.model, policies.models, policies.rates.policy); }
    catch (error) { throw new PublicApiError("AIC-REQ-1001", { message: error instanceof Error ? error.message : "请选择可用的模型。" }); }

    const compiledFilter = compileFilterPolicy(policies.filter.policy);
    const filterPipeline = createFilterPipeline({
      filter: compiledFilter,
      record: ({ stage, ruleIds }) => recordFilterEvent({
        requestId: input.requestId, userId: input.userId, version: policies.filter.id, stage, ruleIds,
      }),
    });
    await filterPipeline.check(persona ?? "", "persona");
    const prepared = await prepareAgentHistory(input.messages, (text, stage) => filterPipeline.check(text, stage), {
      selection, images: input.images,
    });
    const scheduleContext = restoreAgentScheduleContext(input.userId, conversationId, input.planArtifactIds);
    const dynamicContext = [
      agentPageContextPrompt(input.pageContext),
      await scheduleContextPrompt(scheduleContext),
    ].map(section => section.trim()).filter(Boolean);

    const requestHash = createHash("sha256").update(JSON.stringify({
      messages: prepared, persona, dynamicContext, resources: input.resources?.id,
      planArtifactIds: input.planArtifactIds ?? [], model: selection.id, mode,
    })).digest("hex");

    const runId = await beginAgentRun({
      userId: input.userId,
      conversationId,
      idempotencyKey: attemptId,
      requestHash,
      rates: policies.rates,
      filterVersion: policies.filter.id,
      modelSelection: selection,
    });

    const bundle = createGatewayRuntimeBundle({
      runId, userId: input.userId, requestId: input.requestId, conversationId, selection, policies,
    });
    try {
      const [toolsetRegistry, checkpointer, modelMessages] = await Promise.all([
        buildArknightsRegistry(input.resources?.policy),
        getAgentCheckpointer(),
        convertToModelMessages(prepared),
      ]);
      const corePageContext = toCorePageContext(input.pageContext);
      const toolContext: HostToolContext = {
        userId: input.userId,
        threadId: runId,
        scheduleContext,
        gatewayBilling: true,
        pageContext: corePageContext,
        signal: input.request.signal,
      };
      const deps: AgentGraphDeps<HostToolContext> = {
        registry: toolsetRegistry,
        toolContext,
        model: bundle.guarded.model,
        maxOutputTokens: bundle.resolvedModel.maxOutputTokens,
        maxSteps: MAX_AGENT_MODEL_STEPS,
        checkpointer,
        persona,
        dynamicContext,
        filter: bundle.filterPipeline,
        wrapTools: wrapScheduleDelivery(runId),
        signal: input.request.signal,
      };
      const stream = streamAgentRun(deps, {
        threadId: runId,
        messages: modelMessages,
        mode,
        pageContext: corePageContext,
      }, {
        messageMetadata: () => ({ replyModel: bundle.guarded.replyModel() }),
        onFinish: async outcome => {
          await bundle.guarded.close();
          if (outcome.suspended) {
            try { await suspendTask({ ...taskOwner(input, conversationId, selection.id, true), planArtifactIds: scheduleContext.references() }, outcome.suspended); }
            catch (error) { await settleAgentRun(runId, "failed"); throw error; }
            return;
          }
          await settleAgentRun(runId, settlementState(outcome.status));
          await checkpointer.deleteThread(runId);
        },
      });
      return createStreamResponse({ stream, requestId: input.requestId, runId, resourceVersion: input.resources?.id });
    } catch (error) {
      await bundle.guarded.close().catch(() => {});
      await settleAgentRun(runId, error instanceof AgentFilterError ? "blocked" : "failed").catch(() => {});
      throw error;
    }
  }

  // Local direct-LLM development mode (AGENT_GATEWAY_ENABLED !== "1") — still runs the full LangGraph + toolsets runtime.
  if (input.model !== undefined && !isAgentModelId(input.model)) {
    throw new PublicApiError("AIC-REQ-1001", { message: "请选择可用的模型。" });
  }
  const settings = agentLlmSettings(input.model);
  if (!settings.configured) {
    throw new PublicApiError("AIC-PLAN-3001", {
      message: `AGENT_LLM_API_KEY 未配置（provider=${settings.provider}），请在本机 .env.local 填入后重启开发服务。`,
    });
  }
  const modelDef = AGENT_MODELS[settings.provider];
  const prepared = await prepareAgentHistory(input.messages, async () => {}, {
    selection: { vision: modelDef.vision, ...DEFAULT_AGENT_IMAGE_LIMITS },
    images: input.images,
  });
  const conversationId = typeof input.conversationId === "string" && input.conversationId.trim()
    ? input.conversationId : `direct:${randomUUID()}`;
  const noPlanRefs = input.planArtifactIds === undefined || (Array.isArray(input.planArtifactIds) && input.planArtifactIds.length === 0);
  const scheduleContext = typeof input.conversationId !== "string" && noPlanRefs
    ? undefined
    : restoreAgentScheduleContext(input.userId, conversationId, input.planArtifactIds);
  const dynamicContext = [
    agentPageContextPrompt(input.pageContext),
    scheduleContext ? await scheduleContextPrompt(scheduleContext) : "",
  ].map(section => section.trim()).filter(Boolean);

  const runId = randomUUID();

  const [toolsetRegistry, checkpointer, modelMessages] = await Promise.all([
    buildArknightsRegistry(input.resources?.policy),
    getAgentCheckpointer(),
    convertToModelMessages(prepared),
  ]);
  const corePageContext = toCorePageContext(input.pageContext);
  const toolContext: HostToolContext = {
    userId: input.userId,
    threadId: runId,
    scheduleContext,
    gatewayBilling: false,
    pageContext: corePageContext,
    signal: input.request.signal,
  };
  const replyModel = { id: settings.provider, label: modelDef.label || settings.model };
  const stream = streamAgentRun({
    registry: toolsetRegistry,
    toolContext,
    model: withAgentAnswerBoundary(getAgentModel(settings)),
    maxOutputTokens: modelDef.defaultMaxOutputTokens,
    maxSteps: MAX_AGENT_MODEL_STEPS,
    checkpointer,
    persona,
    dynamicContext,
    signal: input.request.signal,
  }, {
    threadId: runId,
    messages: modelMessages,
    mode,
    pageContext: corePageContext,
  }, {
    messageMetadata: () => ({ replyModel }),
    onFinish: async outcome => {
      if (outcome.suspended) await suspendTask({ ...taskOwner(input, conversationId, settings.provider, false), planArtifactIds: scheduleContext?.references() ?? [] }, outcome.suspended);
      else await checkpointer.deleteThread(runId);
    },
  });
  return createStreamResponse({ stream, requestId: input.requestId, runId, resourceVersion: input.resources?.id });
}

function mapRunStateError(error: unknown): never {
  if (error instanceof AgentRunStateError) {
    if (error.code === "not_found") throw new PublicApiError("AIC-DATA-8004", { message: "未找到对应的待确认任务。" });
    if (error.code === "expired") throw new PublicApiError("AIC-PLAN-3005", { message: "该确认卡片已过期，请重新发起请求。" });
    if (error.code === "not_suspended") throw new PublicApiError("AIC-PLAN-3005", { message: "该任务当前不处于等待确认状态，无法重复提交。" });
    throw new PublicApiError("AIC-REQ-1001", { message: error.message || "提交的配置修改无效，请检查后重试。" });
  }
  throw error;
}

/**
 * Resume a suspended LangGraph task (`POST /api/agent/runs/:runId/resume`) via native `Command({ resume })`.
 * Enforces ownership, idempotencyKey deduplication, and single-flight concurrency per run.
 */
export async function resumeHostAgentRun(input: ResumeHostRunInput): Promise<Response> {
  const { runId, userId, requestId, resume, request } = input;
  if (!/^[\w:-]{8,128}$/.test(runId)) {
    throw new PublicApiError("AIC-REQ-1001", { message: "任务编号无效。" });
  }
  const automatic = agentGatewayEnabled();
  const task = await readPendingTask(runId, userId, automatic);
  const beforeResume = (pending: { payload: import("@riic/contracts/agent").AgentSuspendedPayload }) => claimTask(runId, task, resume, pending.payload);
  const resources = await activeAgentResources();
  const checkpointer = await getAgentCheckpointer();

  if (automatic) {
    const pool = getDatabasePool();
    const { rows: [row] } = await pool.query<{
      id: string;
      user_id: string | null;
      conversation_id: string;
      settlement: string;
      model_selection: AgentModelSelection | null;
    }>(
      "SELECT id, user_id, conversation_id, settlement, model_selection FROM app.agent_run WHERE id=$1",
      [runId],
    );
    if (!row || row.user_id !== userId) {
      throw new PublicApiError("AIC-DATA-8004", { message: "未找到对应的待确认任务。" });
    }
    if (row.settlement !== "reserved") {
      throw new PublicApiError("AIC-PLAN-3005", { message: "该任务已结束或已结算，无法继续确认。" });
    }
    const { rows: [stepRow] } = await pool.query<{ next_step: number }>(
      "SELECT coalesce(max(step) + 1, 0)::int AS next_step FROM app.agent_model_call WHERE run_id=$1",
      [runId],
    );
    const policies = await activeAgentPolicies();
    const selection = row.model_selection
      ? row.model_selection
      : selectAgentModel(undefined, policies.models, policies.rates.policy);
    const bundle = createGatewayRuntimeBundle({
      runId,
      userId,
      requestId,
      conversationId: row.conversation_id,
      selection,
      policies,
      stepOffset: Number(stepRow?.next_step ?? 0),
    });
    const scheduleContext = restoreAgentScheduleContext(userId, row.conversation_id, task.planArtifactIds);
    const toolsetRegistry = await buildArknightsRegistry(resources?.policy);
    const toolContext: HostToolContext = {
      userId,
      threadId: runId,
      scheduleContext,
      gatewayBilling: true,
      signal: request.signal,
    };
    const stream = await resumeAgentRun({
      registry: toolsetRegistry,
      toolContext,
      model: bundle.guarded.model,
      maxOutputTokens: bundle.resolvedModel.maxOutputTokens,
      maxSteps: MAX_AGENT_MODEL_STEPS,
      checkpointer,

      filter: bundle.filterPipeline,
      wrapTools: wrapScheduleDelivery(runId),
      signal: request.signal,
    }, { threadId: runId, resume }, {
      messageMetadata: () => ({ replyModel: bundle.guarded.replyModel() }),
      beforeResume,
      onFinish: async outcome => {
        await bundle.guarded.close();
        if (outcome.suspended) {
          try { await suspendTask({ ...task, planArtifactIds: scheduleContext.references() }, outcome.suspended); }
          catch (error) { await settleAgentRun(runId, "failed"); throw error; }
        } else {
          await settleAgentRun(runId, settlementState(outcome.status));
          await checkpointer.deleteThread(runId);
        }
      },
    }).catch(mapRunStateError);
    return createStreamResponse({ stream, requestId, runId, resourceVersion: resources?.id });
  }

  // Direct-LLM dev mode resume
  const settings = agentLlmSettings(task.modelId);
  if (!settings.configured) {
    throw new PublicApiError("AIC-PLAN-3001", { message: "当前开发模型未配置，无法恢复任务。" });
  }
  const modelDef = AGENT_MODELS[settings.provider];
  const scheduleContext = restoreAgentScheduleContext(userId, task.conversationId, task.planArtifactIds);
  const toolsetRegistry = await buildArknightsRegistry(resources?.policy);
  const toolContext: HostToolContext = {
    userId,
    threadId: runId,
    scheduleContext,
    gatewayBilling: false,
    signal: request.signal,
  };
  const replyModel = { id: settings.provider, label: modelDef.label || settings.model };
  const stream = await resumeAgentRun({
    registry: toolsetRegistry,
    toolContext,
    model: withAgentAnswerBoundary(getAgentModel(settings)),
    maxOutputTokens: modelDef.defaultMaxOutputTokens,
    maxSteps: MAX_AGENT_MODEL_STEPS,
    checkpointer,
    wrapTools: wrapScheduleDelivery(runId, false),
    signal: request.signal,
  }, { threadId: runId, resume }, {
    messageMetadata: () => ({ replyModel }),
    beforeResume,
    onFinish: async outcome => {
      if (outcome.suspended) await suspendTask({ ...task, planArtifactIds: scheduleContext.references() }, outcome.suspended);
      else {
        await finishDirectTask(runId, settlementState(outcome.status));
        await checkpointer.deleteThread(runId);
      }
    },
  }).catch(mapRunStateError);
  return createStreamResponse({ stream, requestId, runId, resourceVersion: resources?.id });
}

export type { ToolsetId };
