import { summaryPrefix } from "@riic/agent-core/memory/history";
import { assemblePrompt } from "@riic/agent-core/runtime/prompt";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { AgentModelSelection } from "./model-policy.ts";
import type { Planner } from "@riic/agent-core/runtime/planner";
import { adaptiveSteps } from "@riic/agent-core/runtime/steps";
import { scopeTools } from "@riic/agent-tools-arknights";
import "@tanstack/react-start/server-only";
import { createHash } from "node:crypto";
import { convertToModelMessages, createUIMessageStreamResponse, type ToolSet, type UIMessage } from "ai";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { activeAgentPolicies, agentSessionId, beginAgentRun, recordFilterEvent, settleAgentRun, type ActiveAgentPolicies } from "../billing/agent-accounting.ts";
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
  messages: UIMessage[]; cloudVersion?: unknown; cloudScope?: unknown; trigger?: unknown; planChoice?: unknown; deepPlan?: unknown; preferences?: string; model?: unknown; images?: unknown; planArtifactIds?: unknown; id?: unknown; conversationId?: unknown; attemptId?: unknown; pageContext?: AgentPageContext | null;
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
  const check = async (text: string, stage: string) => {
    try { filter.assert(text); }
    catch (error) {
      if (error instanceof AgentFilterError) await recordFilterEvent({ requestId, userId, version: policies.filter.id, stage, ruleIds: error.ruleIds });
      throw error;
    }
  };
  await check(personaContent ?? "", "persona");
  const messages = await prepareAgentHistory(body.messages, check, { selection, images: body.images });
  const turn = body.cloudVersion === undefined ? undefined : await (await import("./cloud.ts"))
    .prepareCloudTurn(userId, conversationId, body.messages.at(-1)!, body);
  if (turn?.summary) {
    const text = summaryPrefix + turn.summary;
    await check(text, "history");
    const first = messages[0]?.parts[0];
    if (first?.type === "text" && first.text.startsWith(summaryPrefix)) messages.shift();
    messages.unshift({ id: "older-messages", role: "user", parts: [{ type: "text", text }] });
  }
  const scheduleContext = restoreAgentScheduleContext(userId, conversationId, body.planArtifactIds);
  const tools: ToolSet = buildAgentTools({ request, userId, gatewayBilling: !direct, solvePoints: policies.rates.policy.toolPoints, scheduleContext, resourceId: resources?.id, resources: resources?.policy });
  const sessionTools = scopeTools(tools, messages, undefined, async () => (await import("./persona.ts")).toolGuidance(resources?.policy));
  const choice = body.planChoice === undefined ? undefined : await (async () => {
    const { getDatabasePool } = await import("@riic/platform-server/db");
    const { agentScope } = await import("./cloud.ts");
    const { resumeChoice } = await import("./plan-choice.ts");
    return resumeChoice(getDatabasePool(), await agentScope(userId), conversationId, body.planChoice);
  })();
  let planner: Planner | undefined;
  if (body.deepPlan === true || sessionTools.planning || choice) {
    const { choiceTool, saveChoice } = await import("./plan-choice.ts");
    const canChoose = (choice?.decisions.length ?? 0) < 5;
    if (canChoose) sessionTools.addChoice(choiceTool());
    planner = {
      activeTools: () => sessionTools.prepareStep().activeTools,
      visible: name => name !== "load_agent_skill" && name !== "kb_read",
      async publish(item, completed) {
        if (item.toolName !== "request_plan_choice" || !canChoose ||
          !item.output || typeof item.output !== "object" || !("choose" in item.output)) return item.output;
        const { getDatabasePool } = await import("@riic/platform-server/db");
        const { agentScope } = await import("./cloud.ts");
        return saveChoice(getDatabasePool(), await agentScope(userId), conversationId, item.input, completed, choice?.decisions ?? []);
      },
    };
  }
  const system = assemblePrompt({
    core: await buildAgentSystemPrompt(personaContent, resources?.policy),
    context: [body.preferences, agentPageContextPrompt(body.pageContext ?? null), await scheduleContextPrompt(scheduleContext)],
    tools: [sessionTools.rules, await sessionTools.guidance()],
  });
  await check(system, "system");
  if (choice) await check(choice.context, "history");
  const admission = { userId, conversationId, idempotencyKey: attemptId,
    requestHash: createHash("sha256").update(JSON.stringify({ messages, system, planning: !!planner, resources: resources?.id, selection, choice: choice?.decisions, images: body.images ?? "include", planArtifactIds: body.planArtifactIds ?? [] })).digest("hex"), rates: policies.rates, filterVersion: policies.filter.id, modelSelection: selection };
  const runId = choice || turn
    ? await (await import("../billing/agent-accounting.ts")).billingTransaction(async tx => {
        const id = await beginAgentRun(admission, tx);
        await turn?.begin(tx);
        await choice?.consume(tx, id);
        return id;
      })
    : await beginAgentRun(admission);
  let run: ReturnType<typeof createGatewayRun>;
  try {
    run = createGatewayRun({ runId, sessionId: agentSessionId(userId, conversationId), requestId, userId, filterVersion: policies.filter.id, filter, selection, directModel: direct?.model });
  } catch (error) {
    await settleAgentRun(runId, "failed");
    throw error;
  }
  try {
    for (const tool of Object.values(tools)) {
      const execute = tool.execute;
      if (!execute) continue;
      tool.execute = async (input, options) => {
        await check(JSON.stringify(input), "tool_input");
        try {
          const output = await execute(input, options);
          // RIIC tools return promises, never async iterators.
          await check(JSON.stringify(output), "tool_output");
          return output;
        } catch (error) {
          if (error instanceof AgentFilterError) return { error: "工具结果未通过内容检查。" };
          throw error;
        }
      };
    }
    const initial = await convertToModelMessages(messages, { tools });
    if (choice) initial.push({ role: "user", content: choice.context });
    const stream = createGatewayAnswerStream({ signal: request.signal, planner,
      model: run.model, system, prepareStep: adaptiveSteps(sessionTools.prepareStep), messages: initial, tools,
      deliver: () => run.deliver(), persist: turn?.finish,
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
