import { minimumReplyBudget } from "@riic/agent-core/gateway/admission-budget";
import { summaryPrefix } from "@riic/agent-core/memory/history";
import { assemblePrompt } from "@riic/agent-core/runtime/prompt";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { AgentModelSelection } from "./model-policy.ts";
import { adaptiveSteps } from "@riic/agent-core/runtime/steps";
import { AGENT_ANSWER_RULES, scopeTools } from "@riic/agent-tools-arknights";
import "@tanstack/react-start/server-only";
import { createHash } from "node:crypto";
import { getDatabasePool } from "@riic/platform-server/db";
import { accountConsentGeneration } from "@riic/platform-server/data-consent";
import { convertToModelMessages, createUIMessageStreamResponse, type UIMessage } from "ai";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { activeAgentPolicies, agentSessionId, beginAgentRun, billingTransaction, reserveFirstReply, recordFilterEvent, settleAgentRun, type ActiveAgentPolicies } from "../billing/agent-accounting.ts";
import { AgentFilterError, compileFilterPolicy } from "./filter-policy.ts";
import { createGatewayRun } from "./gateway-runtime.ts";
import { gatewaySettings } from "./gateway-config.ts";
import { buildAgentSystemPrompt } from "./persona.ts";
import { continuationMessages, createGatewayAnswerStream } from "./gateway-answer-stream.ts";
import { buildAgentTools } from "./tools.ts";
import { prepareAgentHistory, resolveAnswerContinuation } from "./message-history.ts";
import type { AgentResourcePolicy } from "./resource-policy.ts";
import { agentPageContextPrompt, type AgentPageContext } from "../../agent-page-context.ts";
import { selectAgentModel } from "./model-catalog.ts";

import { restoreAgentScheduleContext } from "./schedule-context-service.ts";
import { scheduleContextPrompt } from "./schedule-context.ts";

export async function gatewayChat(request: Request, userId: string, requestId: string, body: {
  messages: UIMessage[]; cloudVersion?: unknown; cloudScope?: unknown; trigger?: unknown; continueAnswer?: unknown; preferences?: string; model?: unknown; images?: unknown; planArtifactIds?: unknown; id?: unknown; conversationId?: unknown; attemptId?: unknown; pageContext?: AgentPageContext | null;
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
  const check = async (text: string, stage: string) => {
    try { filter.assert(text); }
    catch (error) {
      if (error instanceof AgentFilterError) await recordHit(error, stage);
      throw error;
    }
  };
  await check(personaContent ?? "", "persona");
  const continuing = body.continueAnswer !== undefined;
  const images = body.images === undefined ? (continuing ? "exclude" : "include") : body.images;
  if (continuing && body.planArtifactIds !== undefined) {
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
  const activeRun: { id?: string } = {};
  const factories = buildAgentTools({
    request, userId, roleId: turn?.scope[3], scheduleContext, resourceId: resources?.id, resources: resources?.policy,
    proposeSchedule: async settings => {
      const [{ executeDirectSolveSchedule }, { prepareSchedule }] = await Promise.all([
        import("./direct-solve.ts"),
        import("./tools.ts"),
      ]);
      return executeDirectSolveSchedule(
        userId, settings, await prepareSchedule({ request, userId }, settings), { runId: activeRun.id, scheduleContext },
      );
    },
  });
  const sessionTools = resume ? undefined : await scopeTools(factories, messages, {
    guidance: async () => (await import("./persona.ts")).toolGuidance(resources?.policy),
    hasScheduleReference: scheduleContext.hasReference,
    wrap: execute => async (input, options) => {
      await check(JSON.stringify(input), "tool_input");
      try {
        const output = await execute(input, options);
        filter.assert(JSON.stringify(output));
        return output;
      } catch (error) {
        if (!(error instanceof AgentFilterError)) throw error;
        await recordHit(error, "tool_output");
        return { error: "工具结果未通过内容检查。" };
      }
    },
  });
  const tools = sessionTools?.tools ?? {};
  const system = assemblePrompt({
    core: await buildAgentSystemPrompt(personaContent, resources?.policy),
    context: [turn?.preferences ?? body.preferences, agentPageContextPrompt(body.pageContext ?? null), await scheduleContextPrompt(scheduleContext)],
    tools: sessionTools ? [sessionTools.rules, await sessionTools.guidance(), AGENT_ANSWER_RULES] : undefined,
  });
  await check(system, "system");
  const admission = { userId, conversationId, idempotencyKey: attemptId,
    requestHash: createHash("sha256").update(JSON.stringify({ messages, system, continueAnswer: resume && { id: resume.message.id, text: resume.text }, resources: resources?.id, selection, images, planArtifactIds: body.planArtifactIds ?? [] })).digest("hex"), rates: policies.rates, filterVersion: policies.filter.id, modelSelection: selection };
  const history = await convertToModelMessages(messages, { tools });
  const initial = resume ? continuationMessages(history, resume.text) : history;
  const minimum = await minimumReplyBudget({
    selection, system, messages: initial, tools, activeTools: () => sessionTools?.prepareStep().activeTools ?? [],
  });
  const runId = await billingTransaction(async tx => {
    if (turn) {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
      if (await accountConsentGeneration(tx, userId) !== consentGeneration) throw new PublicApiError("AIC-DATA-8004");
    }
    const id = await beginAgentRun(admission, tx);
    await turn?.begin(tx);
    await reserveFirstReply(tx, id, minimum);
    return id;
  });
  activeRun.id = runId;
  let run: ReturnType<typeof createGatewayRun>;
  try {
    run = createGatewayRun({ runId, sessionId: agentSessionId(userId, conversationId), requestId, userId, filterVersion: policies.filter.id, filter, selection, directModel: direct?.model }, turn?.billing);
  } catch (error) {
    await settleAgentRun(runId, "failed");
    throw error;
  }
  try {
    const stream = createGatewayAnswerStream({ signal: request.signal, resume,
      model: run.model, system, prepareStep: sessionTools && adaptiveSteps(sessionTools.prepareStep), messages: initial, tools, internalTools: ["load_agent_skill"],
      deliver: () => run.deliver(),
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
