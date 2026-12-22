import "@tanstack/react-start/server-only";
import { createHash } from "node:crypto";
import { convertToModelMessages, createUIMessageStreamResponse, type ToolSet, type UIMessage } from "ai";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { activeAgentPolicies, agentSessionId, beginAgentRun, beginToolCharge, finishToolCharge, recordFilterEvent } from "../billing/agent-accounting.ts";
import { AgentFilterError, compileFilterPolicy } from "./filter-policy.ts";
import { createGatewayRun } from "./gateway-runtime.ts";
import { gatewaySettings } from "./gateway-config.ts";
import { assemblePrompt } from "@riic/agent-core/runtime/prompt";
import { AGENT_ANSWER_RULES, scopeTools } from "@riic/agent-tools-arknights";
import { buildAgentSystemPrompt, toolGuidance } from "./persona.ts";
import { createGatewayAnswerStream } from "./gateway-answer-stream.ts";
import { buildAgentTools, prepareSchedule } from "./tools.ts";
import { prepareAgentHistory } from "./message-history.ts";
import type { AgentResourcePolicy } from "./resource-policy.ts";
import { agentPageContextPrompt, type AgentPageContext } from "../../agent-page-context.ts";
import { restoreAgentScheduleContext } from "./schedule-context-service.ts";
import { scheduleContextPrompt } from "./schedule-context.ts";
import { executeDirectSolveSchedule } from "./direct-solve.ts";

export async function gatewayChat(request: Request, userId: string, requestId: string, body: {
  messages: UIMessage[]; planArtifactIds?: unknown; id?: unknown; conversationId?: unknown; attemptId?: unknown; pageContext?: AgentPageContext | null;
}, personaContent?: string | null, resources?: { id: string; policy: AgentResourcePolicy }) {
  gatewaySettings();
  const conversationId = body.conversationId ?? body.id;
  const attemptId = body.attemptId;
  if (typeof conversationId !== "string" || !/^[\w:-]{1,128}$/.test(conversationId)
    || typeof attemptId !== "string" || !/^[\w-]{16,128}$/.test(attemptId)) throw new PublicApiError("AIC-REQ-1001", { message: "请刷新页面后重新发送。" });
  if (body.messages.length > 200) throw new PublicApiError("AIC-REQ-1001", { message: "对话过长，请新建对话。" });
  const policies = await activeAgentPolicies();
  const filter = compileFilterPolicy(policies.filter.policy);
  const check = async (text: string, stage: string) => {
    try { filter.assert(text); }
    catch (error) {
      if (error instanceof AgentFilterError) await recordFilterEvent({ requestId, userId, version: policies.filter.id, stage, ruleIds: error.ruleIds });
      throw error;
    }
  };
  await check(personaContent ?? "", "persona");
  const messages = await prepareAgentHistory(body.messages, check);
  const scheduleContext = restoreAgentScheduleContext(userId, conversationId, body.planArtifactIds);
  const factories = buildAgentTools({
    request, userId, scheduleContext, resources: resources?.policy,
    proposeSchedule: async settings => executeDirectSolveSchedule(
      userId, settings, await prepareSchedule({ request, userId }, settings), { gatewayBilling: true, scheduleContext },
    ),
  });
  const sessionTools = await scopeTools(factories, messages, {
    guidance: () => toolGuidance(resources?.policy),
    hasScheduleReference: scheduleContext.hasReference,
    wrap: execute => async (input, options) => {
      await check(JSON.stringify(input), "tool_input");
      return execute(input, options);
    },
  });
  const tools: ToolSet = { ...sessionTools.tools };
  const solveExec = sessionTools.approvals.get("solve_schedule");
  if (solveExec && tools.solve_schedule) tools.solve_schedule = { ...tools.solve_schedule, execute: solveExec };
  const system = assemblePrompt({
    core: await buildAgentSystemPrompt(personaContent, resources?.policy),
    context: [agentPageContextPrompt(body.pageContext ?? null), await scheduleContextPrompt(scheduleContext)],
    tools: [sessionTools.rules, await sessionTools.guidance(), AGENT_ANSWER_RULES],
  });
  await check(system, "system");
  const runId = await beginAgentRun({ userId, conversationId, idempotencyKey: attemptId,
    requestHash: createHash("sha256").update(JSON.stringify({ messages, system, resources: resources?.id, planArtifactIds: body.planArtifactIds ?? [] })).digest("hex"), rates: policies.rates, filterVersion: policies.filter.id });
  const run = createGatewayRun({ runId, sessionId: agentSessionId(userId, conversationId), filter });
  try {
    const toolReservations = new Map<string, string>();
    for (const [name, tool] of Object.entries(tools)) {
      const execute = tool.execute;
      if (!execute) continue;
      tool.execute = async (input, options) => {
        const chargeId = name === "solve_schedule" ? await beginToolCharge(runId, options.toolCallId, name) : undefined;
        try {
          const output = await execute(input, options);
          // RIIC tools return promises, never async iterators.
          await check(JSON.stringify(output), "tool_output");
          const failed = !!output && typeof output === "object" && "error" in output;
          if (chargeId) {
            if (failed) await finishToolCharge(chargeId, false);
            else toolReservations.set(options.toolCallId, chargeId);
          }
          return output;
        } catch (error) {
          if (chargeId) await finishToolCharge(chargeId, false);
          if (error instanceof AgentFilterError) return { error: "工具结果未通过内容检查。" };
          throw error;
        }
      };
    }
    const stream = createGatewayAnswerStream({
      signal: request.signal,
      model: run.model,
      system,
      messages: await convertToModelMessages(messages, { tools }),
      tools,
      prepareStep: () => sessionTools.prepareStep(),
      enterContinuation: run.enterContinuation,
      deliver: async (toolCallId) => {
        const chargeId = toolCallId ? toolReservations.get(toolCallId) : undefined;
        if (toolCallId && chargeId) {
          toolReservations.delete(toolCallId);
          await finishToolCharge(chargeId, true);
          return;
        }
        await run.deliver();
      },
      finalize: run.finalize,
      outputFilter: {
        policy: filter,
        record: ruleIds => recordFilterEvent({ requestId, userId, version: policies.filter.id, stage: "output", ruleIds }),
      },
    });
    // Consume the SDK stream even after a disconnected browser, so cancellation and accounting finish.
    return createUIMessageStreamResponse({
      headers: { "X-Request-Id": requestId, "X-Agent-Run-Id": runId, "X-Agent-Resource-Version": resources?.id ?? "configured" },
      stream,
      consumeSseStream: ({ stream }) => stream.pipeTo(new WritableStream()).catch(() => {}),
    });
  } catch (error) { await run.finalize(error instanceof AgentFilterError ? "blocked" : "failed"); throw error; }
}
