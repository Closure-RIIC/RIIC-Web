import { Annotation, END, interrupt, START, StateGraph, type BaseCheckpointSaver, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { stepCountIs, streamText, type ModelMessage, type ToolSet, type UIMessageChunk } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { AgentChatMode, AgentPageContext, AgentResumeDecision, AgentSuspendedPayload, ToolsetId } from "@riic/contracts/agent";
import { AGENT_CONTENT_REJECTED, AGENT_INTERRUPTED_ERROR, AGENT_STEP_LIMIT, AGENT_TOOL_FAILURE_LIMIT, agentErrorText } from "../errors.ts";
import { assembleAgentPrompt, type PromptStats } from "../prompts/assembler.ts";
import type { AgentFilterPipeline } from "../safety/filter-pipeline.ts";
import { activatedToolsets, applyConfirmation, confirmedConfiguration, type AgentToolContext, type ToolsetRegistry } from "../toolsets/registry.ts";

export type AgentRunStatus = "running" | "suspended" | "completed" | "incomplete" | "failed" | "cancelled";

/** A tool call awaiting user confirmation (persisted in the checkpoint). */
export interface PendingConfirmation {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  payload: AgentSuspendedPayload;
}

export interface ResumeValue { decision: AgentResumeDecision; patch?: Record<string, unknown> }

type MessagesUpdate = ModelMessage[] | { replace: ModelMessage[] };

/** Graph state (LangGraph `Annotation.Root`); everything here is JSON-serializable and checkpointed. */
export const AgentState = Annotation.Root({
  messages: Annotation<ModelMessage[], MessagesUpdate>({
    reducer: (left, right) => Array.isArray(right) ? left.concat(right) : right.replace,
    default: () => [],
  }),
  mode: Annotation<AgentChatMode>({ reducer: (_, right) => right, default: () => "auto" }),
  requestedToolsets: Annotation<ToolsetId[]>({ reducer: (_, right) => right, default: () => [] }),
  pageContext: Annotation<AgentPageContext | null>({ reducer: (_, right) => right, default: () => null }),
  activeToolsets: Annotation<ToolsetId[]>({ reducer: (_, right) => right, default: () => [] }),
  system: Annotation<string>({ reducer: (_, right) => right, default: () => "" }),
  persona: Annotation<string | null>({ reducer: (_, right) => right, default: () => null }),
  dynamicContext: Annotation<string[]>({ reducer: (_, right) => right, default: () => [] }),
  consecutiveFailures: Annotation<number>({ reducer: (_, right) => right, default: () => 0 }),
  promptStats: Annotation<PromptStats | null>({ reducer: (_, right) => right, default: () => null }),
  pending: Annotation<PendingConfirmation | null>({ reducer: (_, right) => right, default: () => null }),
  status: Annotation<AgentRunStatus>({ reducer: (_, right) => right, default: () => "running" }),
  finishReason: Annotation<string | null>({ reducer: (_, right) => right, default: () => null }),
  modelSteps: Annotation<number>({ reducer: (_, right) => right, default: () => 0 }),
  decisions: Annotation<Array<{ toolCallId: string; decision: AgentResumeDecision; approved: boolean; at: string }>>({
    reducer: (left, right) => left.concat(right),
    default: () => [],
  }),
});
export type AgentGraphState = typeof AgentState.State;
export type AgentGraphInput = typeof AgentState.Update;

export interface AgentGraphDeps<TContext extends AgentToolContext = AgentToolContext> {
  registry: ToolsetRegistry<TContext>;
  /** Per-run tool context; the same instance is passed to tool factories and confirmation specs. */
  toolContext: TContext;
  /** Guarded model from `createGuardedAgentModel` (never a raw provider). */
  model: LanguageModelV4;
  /** From the selected model's registry entry. */
  maxOutputTokens: number;
  checkpointer: BaseCheckpointSaver;
  /** Model steps per run, across resumes (default 12). */
  maxSteps?: number;
  /** Total wall time of one `runModel` invocation (default 10 minutes). */
  totalTimeoutMs?: number;
  persona?: string | null;
  dynamicContext?: readonly string[];
  coreRules?: string;
  /** Seven-stage pipeline: guards tools (`tool_input`/`tool_output`) and the assembled `system` prompt. */
  filter?: AgentFilterPipeline;
  /** Host hook, e.g. per-tool charging. Applied after the filter guard. */
  wrapTools?: (tools: ToolSet) => ToolSet;
  signal?: AbortSignal;
  now?: () => number;
}

const DEFAULT_MAX_STEPS = 12;
const DEFAULT_TOTAL_MS = 10 * 60_000;
const DEFAULT_CONFIRM_TTL_MS = 30 * 60_000;

function lastUserText(messages: readonly ModelMessage[]) {
  const last = [...messages].reverse().find(message => message.role === "user");
  if (!last) return "";
  return typeof last.content === "string" ? last.content : last.content.map(part => part.type === "text" ? part.text : "").join("\n");
}

/** Rewrite one pending tool call's input in place (the confirmed configuration is what executes). */
function withToolCallInput(messages: readonly ModelMessage[], toolCallId: string, input: unknown): ModelMessage[] {
  return messages.map(message => {
    if (message.role !== "assistant" || typeof message.content === "string") return message;
    if (!message.content.some(part => part.type === "tool-call" && part.toolCallId === toolCallId)) return message;
    return {
      ...message,
      content: message.content.map(part => {
        if (part.type === "tool-call" && part.toolCallId === toolCallId) return { ...part, input };
        // The pre-validation input snapshot no longer applies; the SDK re-validates `input`.
        if (part.type === "tool-approval-request" && part.toolCallId === toolCallId) {
          const rest: Record<string, unknown> = { ...part };
          delete rest.inputSchemaInput;
          return rest;
        }
        return part;
      }),
    } as ModelMessage;
  });
}

export function parseResumeValue(value: unknown): ResumeValue {
  const input = value as Partial<ResumeValue> | null;
  if (!input || !["confirm", "modify", "cancel"].includes(input.decision as string)) throw new Error("Invalid resume value");
  const patch = input.patch && typeof input.patch === "object" && !Array.isArray(input.patch) ? input.patch : undefined;
  return { decision: input.decision as AgentResumeDecision, ...(patch ? { patch } : {}) };
}

/**
 * LangGraph `StateGraph`:
 *   START → selectToolsets → assemblePrompt → runModel ─┬─(pending confirmation)→ confirmAction → runModel
 *                                                       └─→ END
 * `runModel` runs AI SDK 7 `streamText` (tool loop, native `toolApproval`, dynamic toolsets
 * via `prepareStep`) and forwards UI chunks through LangGraph's custom stream writer.
 * `confirmAction` suspends with native `interrupt()`; `Command({ resume })` continues it,
 * also after a process restart (state lives only in the checkpointer).
 */
export function buildAgentGraph<TContext extends AgentToolContext>(deps: AgentGraphDeps<TContext>) {
  const { registry, toolContext: ctx } = deps;
  const now = deps.now ?? Date.now;
  const maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS;
  let built: ReturnType<typeof registry.build> | undefined;
  const tools = () => {
    if (!built) {
      built = registry.build(ctx);
      let set = built.tools;
      if (deps.filter) set = deps.filter.guardTools(set);
      if (deps.wrapTools) set = deps.wrapTools(set);
      built = { ...built, tools: set };
    }
    return built;
  };
  const assemble = (state: AgentGraphState, active: readonly ToolsetId[]) => assembleAgentPrompt({
    persona: state.persona, dynamicContext: state.dynamicContext, coreRules: deps.coreRules,
    toolsets: registry.list(), active,
  });

  async function selectToolsets(state: AgentGraphState) {
    return {
      activeToolsets: registry.select({ text: lastUserText(state.messages), pageContext: state.pageContext, requested: state.requestedToolsets, mode: state.mode }),
      status: "running" as const,
    };
  }

  async function assemblePrompt(state: AgentGraphState) {
    const prompt = assemble(state, state.activeToolsets);
    await deps.filter?.check(prompt.system, "system");
    return { system: prompt.system, promptStats: prompt.stats };
  }

  async function runModel(state: AgentGraphState, config: LangGraphRunnableConfig) {
    ctx.userRequest = lastUserText(state.messages);
    ctx.pageContext = state.pageContext;
    const write = (chunk: UIMessageChunk) => config.writer?.(chunk);
    const { tools: toolSet } = tools();
    let active = registry.normalize(state.activeToolsets);
    let system = state.system;
    const remainingSteps = maxSteps - state.modelSteps;
    if (remainingSteps <= 0) throw new Error(AGENT_STEP_LIMIT);
    let failures = state.consecutiveFailures;
    let failureLimit = false;
    let sawError = false;

    const result = streamText({
      model: deps.model,
      instructions: system,
      messages: state.messages,
      tools: toolSet,
      activeTools: registry.activeToolNames(tools(), active),
      toolApproval: registry.toolApproval(ctx),
      stopWhen: [stepCountIs(remainingSteps), () => failureLimit],
      onStepFinish: ({ content }) => {
        for (const part of content) {
          if (part.type !== "tool-error" && part.type !== "tool-result") continue;
          const failed = part.type === "tool-error" || (part.output && typeof part.output === "object" && "error" in part.output);
          failures = failed ? failures + 1 : 0;
          if (failures >= 3) { failureLimit = true; break; }
        }
      },
      maxOutputTokens: deps.maxOutputTokens,
      maxRetries: 0,
      abortSignal: deps.signal,
      timeout: { totalMs: deps.totalTimeoutMs ?? DEFAULT_TOTAL_MS },
      // Model-driven activation: widen active tools/rules for the following steps.
      prepareStep: async ({ steps }) => {
        const next = registry.normalize([...active, ...activatedToolsets(steps)]);
        if (next.length !== active.length) {
          active = next;
          const prompt = assemble(state, active);
          await deps.filter?.check(prompt.system, "system");
          system = prompt.system;
          return { activeTools: registry.activeToolNames(tools(), active), instructions: system };
        }
        return { activeTools: registry.activeToolNames(tools(), active), instructions: system };
      },
      onError: () => {},
    });

    for await (const chunk of result.toUIMessageStream({ sendStart: false, sendFinish: false, sendReasoning: false, onError: agentErrorText })) {
      if (chunk.type === "error") sawError = true;
      write(chunk);
    }

    let response: Awaited<typeof result.response>;
    let steps: Awaited<typeof result.steps>;
    let finishReason: string;
    try {
      [response, steps, finishReason] = await Promise.all([result.response, result.steps, result.finishReason]);
    } catch {
      return { status: (deps.signal?.aborted ? "cancelled" : "failed") as AgentRunStatus, finishReason: "error", activeToolsets: active, system };
    }

    const approvals = (steps.at(-1)?.content ?? []).flatMap(part =>
      part.type === "tool-approval-request" && !part.isAutomatic ? [part] : []);
    const exhausted = steps.length >= remainingSteps && (approvals.length || finishReason === "tool-calls");
    if (!sawError && !deps.signal?.aborted && !["stop", "length", "tool-calls"].includes(finishReason)) {
      sawError = true;
      write({ type: "error", errorText: finishReason === "content-filter" ? AGENT_CONTENT_REJECTED : AGENT_INTERRUPTED_ERROR });
    }
    if (!sawError && (failureLimit || exhausted)) {
      sawError = true;
      write({ type: "error", errorText: failureLimit ? AGENT_TOOL_FAILURE_LIMIT : AGENT_STEP_LIMIT });
    }
    let pending: PendingConfirmation | null = null;
    const extra: ModelMessage[] = [];
    if (approvals.length && !sawError) {
      const [first, ...rest] = approvals;
      const spec = registry.confirmationFor(first.toolCall.toolName);
      if (!spec) throw new Error(`No confirmation spec for ${first.toolCall.toolName}`);
      const description = await spec.describe(first.toolCall.input, ctx);
      pending = {
        approvalId: first.approvalId,
        toolCallId: first.toolCall.toolCallId,
        toolName: first.toolCall.toolName,
        input: first.toolCall.input,
        payload: {
          taskRunId: ctx.threadId,
          workflowKind: spec.workflowKind ?? "schedule_confirm",
          reason: spec.reason ?? "confirm_high_cost_action",
          toolName: first.toolCall.toolName,
          toolCallId: first.toolCall.toolCallId,
          summary: description.summary,
          previews: description.previews,
          proposedConfig: description.proposedConfig,
          editableFields: description.editableFields,
          ...(description.assumedFields ? { assumedFields: description.assumedFields } : {}),
          ...(description.estimatedPoints === undefined ? {} : { estimatedPoints: description.estimatedPoints }),
          expiresAt: new Date(now() + (spec.ttlMs ?? DEFAULT_CONFIRM_TTL_MS)).toISOString(),
        },
      };
      // One confirmation at a time: further approval requests in the same step are declined.
      if (rest.length) {
        extra.push({ role: "tool", content: rest.map(part => ({ type: "tool-approval-response" as const, approvalId: part.approvalId, approved: false, reason: "Only one confirmation can be pending; ask again after it is resolved." })) });
      }
    }

    const status: AgentRunStatus = deps.signal?.aborted ? "cancelled"
      : sawError ? "failed"
      : pending ? "suspended"
      : finishReason === "length" ? "incomplete"
      : "completed";
    return {
      messages: [...response.messages, ...extra] as ModelMessage[],
      activeToolsets: active,
      system,
      pending,
      status,
      finishReason,
      modelSteps: state.modelSteps + steps.length,
      consecutiveFailures: failures,
    };
  }

  async function confirmAction(state: AgentGraphState, config: LangGraphRunnableConfig) {
    const pending = state.pending;
    if (!pending) return {};
    // Native LangGraph HITL: the graph suspends here; `Command({ resume })` returns the decision.
    const resume = parseResumeValue(interrupt(pending.payload));
    const expired = now() > Date.parse(pending.payload.expiresAt);
    let approved = !expired && resume.decision !== "cancel";
    let reason: string | undefined = expired ? "The confirmation expired." : resume.decision === "cancel" ? "The user cancelled this action." : undefined;
    let messages = state.messages;
    if (approved) {
      try {
        const spec = registry.confirmationFor(pending.toolName);
        if (!spec) throw new Error(`No confirmation spec for ${pending.toolName}`);
        const confirmed = confirmedConfiguration(pending.payload.proposedConfig, resume.decision === "modify" ? resume.patch : undefined, pending.payload.editableFields);
        const input = applyConfirmation(spec, pending.input, confirmed, pending.payload.proposedConfig);
        ctx.approvedCall = { toolCallId: pending.toolCallId, toolName: pending.toolName, input, modified: resume.decision === "modify" };
        messages = withToolCallInput(messages, pending.toolCallId, input);
        config.writer?.({ type: "tool-input-available", toolCallId: pending.toolCallId, toolName: pending.toolName, input } satisfies UIMessageChunk);
      } catch {
        approved = false;
        reason = "The confirmed configuration was invalid.";
      }
    }
    const response: ModelMessage = {
      role: "tool",
      content: [{ type: "tool-approval-response", approvalId: pending.approvalId, approved, ...(reason ? { reason } : {}) }],
    };
    return {
      messages: { replace: [...messages, response] },
      pending: null,
      status: (approved ? "running" : "cancelled") as AgentRunStatus,
      decisions: [{ toolCallId: pending.toolCallId, decision: resume.decision, approved, at: new Date(now()).toISOString() }],
    };
  }

  return new StateGraph(AgentState)
    .addNode("selectToolsets", selectToolsets)
    .addNode("assemblePrompt", assemblePrompt)
    .addNode("runModel", runModel)
    .addNode("confirmAction", confirmAction)
    .addEdge(START, "selectToolsets")
    .addEdge("selectToolsets", "assemblePrompt")
    .addEdge("assemblePrompt", "runModel")
    .addConditionalEdges("runModel", state => state.pending ? "confirmAction" : END, ["confirmAction", END])
    .addConditionalEdges("confirmAction", state => state.status === "cancelled" ? END : "runModel", ["runModel", END])
    .compile({ checkpointer: deps.checkpointer });
}
export type AgentGraph = ReturnType<typeof buildAgentGraph>;
