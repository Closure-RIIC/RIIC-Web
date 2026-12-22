import { minimumReplyBudget } from "@riic/agent-core/gateway/admission-budget";
import { summaryPrefix } from "@riic/agent-core/memory/history";
import { assemblePrompt } from "@riic/agent-core/runtime/prompt";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { AgentModelSelection } from "./model-policy.ts";
import type { Planner } from "@riic/agent-core/runtime/planner";
import { adaptiveSteps } from "@riic/agent-core/runtime/steps";
import { AGENT_ANSWER_RULES, definitions, scheduleReply, scopeTools } from "@riic/agent-tools-arknights";
import "@tanstack/react-start/server-only";
import { createHash, randomUUID } from "node:crypto";
import { getDatabasePool } from "@riic/platform-server/db";
import { accountConsentGeneration } from "@riic/platform-server/data-consent";
import type { Scope } from "./cloud-store.ts";
import { convertToModelMessages, createUIMessageStreamResponse, type UIMessage } from "ai";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { activeAgentPolicies, agentSessionId, beginAgentRun, billingTransaction, reserveFirstReply, recordFilterEvent, settleAgentRun, type ActiveAgentPolicies } from "../billing/agent-accounting.ts";
import { AgentFilterError, compileFilterPolicy } from "./filter-policy.ts";
import { createGatewayRun } from "./gateway-runtime.ts";
import { gatewaySettings } from "./gateway-config.ts";
import { suspendedTask } from "./suspended-task.ts";
import { buildAgentSystemPrompt } from "./persona.ts";
import { continuationMessages, createGatewayAnswerStream } from "./gateway-answer-stream.ts";
import { buildAgentTools } from "./tools.ts";
import { prepareAgentHistory, resolveAnswerContinuation } from "./message-history.ts";
import type { AgentResourcePolicy } from "./resource-policy.ts";
import { agentPageContextPrompt, type AgentPageContext } from "../../agent-page-context.ts";
import { selectAgentModel } from "./model-catalog.ts";

import { AGENT_PLAN_ID } from "../../agent-plan-reference.ts";
import { restoreAgentScheduleContext } from "./schedule-context-service.ts";
import { scheduleContextPrompt } from "./schedule-context.ts";
import { openPreview, sealPreview } from "./schedule-preview.ts";

export async function gatewayChat(request: Request, userId: string, requestId: string, body: {
  messages: UIMessage[]; cloudVersion?: unknown; cloudScope?: unknown; trigger?: unknown; continueAnswer?: unknown; planChoice?: unknown; deepPlan?: unknown; preferences?: string; model?: unknown; images?: unknown; planArtifactIds?: unknown; previousScheduleId?: unknown; previousSchedulePreview?: unknown; previewRef?: unknown; id?: unknown; conversationId?: unknown; attemptId?: unknown; pageContext?: AgentPageContext | null;
}, personaContent?: string | null, resources?: { id: string; policy: AgentResourcePolicy }, admittedPolicies?: ActiveAgentPolicies,
  direct?: { model: LanguageModelV4; selection: AgentModelSelection }) {
  if (!direct) gatewaySettings();
  const conversationId = body.conversationId ?? body.id;
  const attemptId = body.attemptId;
  if (typeof conversationId !== "string" || !/^[\w:-]{1,128}$/.test(conversationId)
    || typeof attemptId !== "string" || !/^[\w-]{16,128}$/.test(attemptId)) throw new PublicApiError("AIC-REQ-1001", { message: "请刷新页面后重新发送。" });
  if (body.messages.length > 200) throw new PublicApiError("AIC-REQ-1001", { message: "对话过长，请新建对话。" });
  const policies = admittedPolicies ?? await activeAgentPolicies();
  const catalog = policies.models;
  let selection;
  try { selection = direct?.selection ?? selectAgentModel(body.model, catalog, policies.rates.policy); }
  catch (error) { throw new PublicApiError("AIC-REQ-1001", { message: error instanceof Error ? error.message : "请选择可用的模型。" }); }
  const filter = compileFilterPolicy(policies.filter.policy);
  const recordHit = (error: AgentFilterError, stage: string) =>
    recordFilterEvent({ requestId, userId, version: policies.filter.id, stage, ruleIds: error.ruleIds });
  const assertToolOutput = (output: unknown) => filter.assert(JSON.stringify(output));
  const check = async (text: string, stage: string) => {
    try { filter.assert(text); }
    catch (error) {
      if (error instanceof AgentFilterError) await recordHit(error, stage);
      throw error;
    }
  };
  await check(personaContent ?? "", "persona");
  const continuing = body.continueAnswer !== undefined;
  // A manual continuation is a new paid request. Receiving old attachments
  // from a client is not by itself a request to resend them to the model.
  const images = body.images === undefined ? (continuing ? "exclude" : "include") : body.images;
  if (continuing && (body.planChoice !== undefined || body.deepPlan === true || body.previousScheduleId !== undefined
    || body.previousSchedulePreview === true || body.previewRef !== undefined || body.planArtifactIds !== undefined)) {
    throw new PublicApiError("AIC-REQ-1001");
  }
  const question = body.messages.at(-1)!;
  const turn = body.cloudVersion === undefined ? undefined : await (await import("./cloud.ts"))
    .prepareCloudTurn(userId, conversationId, question, { ...body, trigger: continuing ? "regenerate-message" : body.trigger, modelId: selection.id });
  const resume = resolveAnswerContinuation(body.continueAnswer, question, turn ? turn.history ?? [] : undefined);
  if (resume) await check(resume.text, "history");
  const messages = await prepareAgentHistory(body.messages, check, { selection, images, history: turn?.history });
  if (turn?.summary) {
    const text = summaryPrefix + turn.summary;
    await check(text, "history");
    const first = messages[0]?.parts[0];
    if (first?.type === "text" && first.text.startsWith(summaryPrefix)) messages.shift();
    messages.unshift({ id: "older-messages", role: "user", parts: [{ type: "text", text }] });
  }
  const scheduleContext = restoreAgentScheduleContext(userId, conversationId, body.planArtifactIds);
  const pool = getDatabasePool();
  const consentGeneration = turn?.consentGeneration ?? await accountConsentGeneration(pool, userId);
  const scheduleScope = async () => turn?.scope ?? (await import("./cloud.ts")).agentScope(userId);
  // The browser cannot supply schedule parameters or authorize a solve here.
  const previousSchedule = await (async () => {
    const id = body.previousScheduleId;
    if (typeof id !== "string" || !AGENT_PLAN_ID.test(id)) return;
    const scope = await scheduleScope();
    const { taskStatus } = await import("./tasks.ts");
    return { id, ...await taskStatus(pool, { scope, thread: conversationId, id }) };
  })();
  const reply = scheduleReply(messages);
  const pendingPlan = reply && previousSchedule?.state === "pending" ? previousSchedule.proposal : undefined;
  const hasPreview = body.previousSchedulePreview === true && !previousSchedule;
  const verifyPreview = hasPreview && !!reply && body.previewRef !== undefined;
  const preview = verifyPreview ? openPreview(await scheduleScope(), conversationId, consentGeneration, body.previewRef) : undefined;
  const base = pendingPlan ? definitions.solve_schedule.inputSchema.parse(pendingPlan) : preview?.settings;
  const replaces = pendingPlan ? previousSchedule?.id : preview?.replaces;
  const factories = buildAgentTools({
    request, userId, roleId: turn?.scope[3], scheduleContext, resourceId: resources?.id, resources: resources?.policy,
    savePreview: async settings => sealPreview(await scheduleScope(), conversationId, consentGeneration, settings, replaces),
    proposeSchedule: async settings => {
      const { propose } = await import("./tasks.ts");
      return propose(pool, await scheduleScope(), conversationId, {
        ...settings, points: policies.rates.policy.toolPoints, gateway: !direct,
      }, { expectedGeneration: consentGeneration, replaces, validate: assertToolOutput });
    },
    revision: base && reply ? { base, unchanged: reply === "accept" } : undefined,
  });
  const choice = body.planChoice === undefined ? undefined : await (async () => {
    const { agentScope } = await import("./cloud.ts");
    const { resumeChoice } = await import("./plan-choice.ts");
    const scope = turn?.scope ?? await agentScope(userId);
    return { ...await resumeChoice(pool, scope, conversationId, body.planChoice), scope };
  })();
  const sessionTools = resume ? undefined : await scopeTools(factories, messages, {
    guidance: async () => (await import("./persona.ts")).toolGuidance(resources?.policy),
    previousGroups: choice?.cursor?.groups,
    hasScheduleReference: scheduleContext.hasReference,
    previousSchedulePreview: hasPreview,
    refreshSchedulePreview: verifyPreview && !preview,
    hasPendingSchedule: !!pendingPlan,
    wrap: execute => async (input, options) => {
      await check(JSON.stringify(input), "tool_input");
      try {
        const output = await execute(input, options);
        // RIIC tools return promises, never async iterators.
        assertToolOutput(output);
        return output;
      } catch (error) {
        if (!(error instanceof AgentFilterError)) throw error;
        // The task transaction has already rolled back and released its client.
        await recordHit(error, "tool_output");
        return { error: "工具结果未通过内容检查。" };
      }
    },
  });
  const tools = sessionTools?.tools ?? {};
  let planner: Planner | undefined;
  let planScope: Scope | undefined;
  if (sessionTools && (body.deepPlan === true || sessionTools.planning || choice)) {
    const { choiceTool, saveChoice, localGoalHash } = await import("./plan-choice.ts");
    const original = body.messages.at(-1)?.parts.filter(p => p.type === "text").map(p => p.text).join(" ").trim().slice(0, 600);
    const goalHash = choice?.goalHash ?? (!turn && !choice && original ? localGoalHash(conversationId, original) : undefined);
    const { PostgresSaver } = await import("@langchain/langgraph-checkpoint-postgres");
    const scope = choice?.scope ?? turn?.scope ?? await (await import("./cloud.ts")).agentScope(userId);
    planScope = scope;
    const canChoose = (choice?.decisions.length ?? 0) < 5;
    if (canChoose) sessionTools.addChoice(choiceTool());
    planner = {
      session: {
        id: choice?.cursor?.sessionId ?? randomUUID(),
        saver: new PostgresSaver(pool, undefined, { schema: "app" }),
        // Only a consented, text-only cloud turn can supply the stored goal.
        goal: turn && !choice ? original : "",
        activeGroups: sessionTools.activeGroups,
        resume: choice?.cursor ? { checkpointId: choice.cursor.checkpointId, option: choice.option, remainingMs: choice.cursor.remainingMs } : undefined,
        checkContext: text => check(text, "history"),
      },
      remainingMs: choice?.cursor?.remainingMs,
      activeTools: () => sessionTools.prepareStep().activeTools,
      visible: name => name !== "load_agent_skill" && name !== "kb_read",
      async publish(item, completed, cursor) {
        if (item.toolName !== "request_plan_choice" || !canChoose ||
          !item.output || typeof item.output !== "object" || !("choose" in item.output)) return item.output;
        if (!cursor) throw new Error("Missing durable planning cursor");
        return saveChoice(pool, scope, conversationId, item.input, completed, choice?.decisions ?? [], cursor, consentGeneration, selection.id, goalHash);
      },
    };
  }
  const system = assemblePrompt({
    core: await buildAgentSystemPrompt(personaContent, resources?.policy),
    context: [turn?.preferences ?? body.preferences, agentPageContextPrompt(body.pageContext ?? null), await scheduleContextPrompt(scheduleContext),
      previousSchedule?.state === "cancelled" ? "上一轮排班已取消。除非用户明确引用，不沿用已取消的布局、产物或目标，只回答最新问题。" : undefined,
      pendingPlan ? "上一轮待确认的排班方案（仅作修改参考，不能视为授权）：" + JSON.stringify(base) : undefined],
    tools: sessionTools ? [sessionTools.rules, await sessionTools.guidance(), AGENT_ANSWER_RULES] : undefined,
  });
  await check(system, "system");
  if (choice && !choice.cursor) await check(choice.context, "history");
  const admission = { userId, conversationId, idempotencyKey: attemptId,
    requestHash: createHash("sha256").update(JSON.stringify({ messages, system, continueAnswer: resume && { id: resume.message.id, text: resume.text }, planning: !!planner, resources: resources?.id, selection, choice: choice?.decisions, images, planArtifactIds: body.planArtifactIds ?? [] })).digest("hex"), rates: policies.rates, filterVersion: policies.filter.id, modelSelection: selection };
  const history = await convertToModelMessages(messages, { tools });
  const initial = resume ? continuationMessages(history, resume.text) : history;
  if (choice && !choice.cursor) initial.push({ role: "user", content: choice.context });
  const minimum = await minimumReplyBudget({
    selection, system, messages: initial, tools, planner, activeTools: () => sessionTools?.prepareStep().activeTools ?? [],
  });
  const runId = await billingTransaction(async tx => {
    if (planner || turn) {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
      if (await accountConsentGeneration(tx, userId) !== consentGeneration) throw new PublicApiError("AIC-DATA-8004");
    }
    const id = await beginAgentRun(admission, tx);
    await turn?.begin(tx);
    await choice?.consume(tx, id);
    if (planner?.session && planScope) {
      const { bindPlanningSession } = await import("./plan-choice.ts");
      await bindPlanningSession(tx, planScope, conversationId, id, planner.session.id, !!choice?.cursor);
    }
    await reserveFirstReply(tx, id, minimum);
    return id;
  });
  let run: ReturnType<typeof createGatewayRun>;
  try {
    run = createGatewayRun({ runId, sessionId: agentSessionId(userId, conversationId), requestId, userId, filterVersion: policies.filter.id, filter, selection, directModel: direct?.model }, turn?.billing);
  } catch (error) {
    await settleAgentRun(runId, "failed");
    throw error;
  }
  try {
    const stream = createGatewayAnswerStream({ signal: request.signal, planner, resume, approvals: sessionTools?.approvals,
      model: run.model, system, prepareStep: sessionTools && adaptiveSteps(sessionTools.prepareStep), messages: initial, tools, internalTools: ["load_agent_skill"],
      deliver: () => run.deliver(), suspension: suspendedTask,
      replyModel: run.replyModel, finalize: run.finalize, enterContinuation: run.enterContinuation,
      outputFilter: { policy: filter, record: ruleIds => recordFilterEvent({ requestId, userId, version: policies.filter.id, stage: "output", ruleIds }) },
    });
    // Consume the SDK stream even after a disconnected browser, so cancellation and accounting finish.
    return createUIMessageStreamResponse({ headers: { ...(turn ? { "X-Agent-Thread-Version": String(turn.version) } : {}), "X-Request-Id": requestId, "X-Agent-Run-Id": runId, "X-Agent-Resource-Version": resources?.id ?? "configured" },
      stream,
      consumeSseStream: ({ stream }) => stream.pipeTo(new WritableStream())
        .catch(error => console.error("Agent stream consumption failed", { runId, error })),
    });
  } catch (error) { await run.finalize(error instanceof AgentFilterError ? "blocked" : "failed"); throw error; }
}
