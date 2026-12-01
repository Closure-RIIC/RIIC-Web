import "@tanstack/react-start/server-only";
import { createHash } from "node:crypto";
import { convertToModelMessages, createUIMessageStreamResponse, type ToolSet, type UIMessage } from "ai";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { activeAgentPolicies, agentSessionId, beginAgentRun, beginToolCharge, finishToolCharge, recordFilterEvent, type ActiveAgentPolicies } from "../billing/agent-accounting.ts";
import { AgentFilterError, compileFilterPolicy } from "./filter-policy.ts";
import { createGatewayRun } from "./gateway-runtime.ts";
import { gatewaySettings } from "./gateway-config.ts";
import { buildAgentSystemPrompt } from "./persona.ts";
import { createGatewayAnswerStream } from "./gateway-answer-stream.ts";
import { buildAgentTools } from "./tools.ts";
import { prepareAgentHistory } from "./message-history.ts";
import type { AgentResourcePolicy } from "./resource-policy.ts";
import { agentPageContextPrompt, type AgentPageContext } from "../../agent-page-context.ts";
import { selectAgentModel } from "./model-catalog.ts";

import { restoreAgentScheduleContext } from "./schedule-context-service.ts";
import { scheduleContextPrompt } from "./schedule-context.ts";

export async function gatewayChat(request: Request, userId: string, requestId: string, body: {
  messages: UIMessage[]; model?: unknown; images?: unknown; planArtifactIds?: unknown; id?: unknown; conversationId?: unknown; attemptId?: unknown; pageContext?: AgentPageContext | null;
}, personaContent?: string | null, resources?: { id: string; policy: AgentResourcePolicy }, admittedPolicies?: ActiveAgentPolicies) {
  gatewaySettings();
  const conversationId = body.conversationId ?? body.id;
  const attemptId = body.attemptId;
  if (typeof conversationId !== "string" || !/^[\w:-]{1,128}$/.test(conversationId)
    || typeof attemptId !== "string" || !/^[\w-]{16,128}$/.test(attemptId)) throw new PublicApiError("AIC-REQ-1001", { message: "请刷新页面后重新发送。" });
  if (body.messages.length > 200) throw new PublicApiError("AIC-REQ-1001", { message: "对话过长，请新建对话。" });
  const policies = admittedPolicies ?? await activeAgentPolicies();
  const catalog = policies.models;
  let selection;
  try { selection = selectAgentModel(body.model, catalog, policies.rates.policy); }
  catch (error) { throw new PublicApiError("AIC-REQ-1001", { message: error instanceof Error ? error.message : "请选择可用的模型。" }); }
  const filter = compileFilterPolicy(policies.filter.policy);
  const check = async (text: string, stage: string) => {
    try { filter.assert(text); }
    catch (error) {
      if (error instanceof AgentFilterError) await recordFilterEvent({ requestId, userId, version: policies.filter.id, stage, ruleIds: error.ruleIds });
      throw error;
    }
  };
  await check(personaContent ?? "", "persona");
  const messages = await prepareAgentHistory(body.messages, check, { selection, images: body.images });
  const scheduleContext = restoreAgentScheduleContext(userId, conversationId, body.planArtifactIds);
  const system = `${await buildAgentSystemPrompt(personaContent, resources?.policy)}${agentPageContextPrompt(body.pageContext ?? null)}${await scheduleContextPrompt(scheduleContext)}`;
  await check(system, "system");
  const runId = await beginAgentRun({ userId, conversationId, idempotencyKey: attemptId,
    requestHash: createHash("sha256").update(JSON.stringify({ messages, system, resources: resources?.id, selection, images: body.images ?? "include", planArtifactIds: body.planArtifactIds ?? [] })).digest("hex"), rates: policies.rates, filterVersion: policies.filter.id, modelSelection: selection });
  const run = createGatewayRun({ runId, sessionId: agentSessionId(userId, conversationId), requestId, userId, filterVersion: policies.filter.id, filter, selection });
  try {
    const tools: ToolSet = buildAgentTools({ request, userId, gatewayBilling: true, scheduleContext, resources: resources?.policy });
    const toolReservations = new Map<string, string>();
    for (const [name, tool] of Object.entries(tools)) {
      const execute = tool.execute;
      if (!execute) continue;
      tool.execute = async (input, options) => {
        request.signal.throwIfAborted();
        options.abortSignal?.throwIfAborted();
        await check(JSON.stringify(input), "tool_input");
        const chargeId = name === "solve_schedule" ? await beginToolCharge(runId, options.toolCallId, name) : undefined;
        try {
          const output = await execute(input, options);
          request.signal.throwIfAborted();
          options.abortSignal?.throwIfAborted();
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
    const stream = createGatewayAnswerStream({ signal: request.signal,
      model: run.model, system, messages: await convertToModelMessages(messages, { tools }), tools,
      deliver: async toolCallId => {
        const chargeId = toolCallId && toolReservations.get(toolCallId);
        if (chargeId) await finishToolCharge(chargeId, true);
        else await run.deliver();
      },
      replyModel: run.replyModel, finalize: run.finalize,
      outputFilter: { policy: filter, record: ruleIds => recordFilterEvent({ requestId, userId, version: policies.filter.id, stage: "output", ruleIds }) },
    });
    // Consume the SDK stream even after a disconnected browser, so cancellation and accounting finish.
    return createUIMessageStreamResponse({ headers: { "X-Request-Id": requestId, "X-Agent-Run-Id": runId, "X-Agent-Resource-Version": resources?.id ?? "configured" },
      stream,
      consumeSseStream: ({ stream }) => stream.pipeTo(new WritableStream())
        .catch(error => console.error("Agent stream consumption failed", { runId, error })),
    });
  } catch (error) { await run.finalize(error instanceof AgentFilterError ? "blocked" : "failed"); throw error; }
}
