import { Command } from "@langchain/langgraph";
import { createUIMessageStream, type ModelMessage, type UIMessage, type UIMessageChunk } from "ai";
import type { AgentChatMode, AgentMessageMetadata, AgentPageContext, AgentResumeRequest, AgentSuspendedPayload, AgentUIDataParts, ToolsetId } from "@riic/contracts/agent";
import { AGENT_TASK_SUSPENDED_PART } from "@riic/contracts/agent";
import { agentErrorText } from "../errors.ts";
import { buildAgentGraph, type AgentGraphDeps, type AgentGraphState, type AgentRunStatus, type PendingConfirmation } from "./agent-graph.ts";
import { confirmedConfiguration, type AgentToolContext } from "../toolsets/registry.ts";

export type AgentUIMessage = UIMessage<AgentMessageMetadata, AgentUIDataParts>;

export interface AgentRunOutcome {
  threadId: string;
  status: Exclude<AgentRunStatus, "running">;
  finishReason?: string | null;
  activeToolsets: ToolsetId[];
  suspended?: AgentSuspendedPayload;
}

export interface AgentRunHooks {
  /** Current message metadata (e.g. the verified `replyModel`). */
  messageMetadata?: () => AgentMessageMetadata;
  /** Called exactly once when the stream settles (settle billing, persist thread, ...). */
  onFinish?: (outcome: AgentRunOutcome) => void | Promise<void>;
}

export interface StartAgentRunInput {
  /** LangGraph thread id = task run id (resume handle). */
  threadId: string;
  messages: ModelMessage[];
  mode?: AgentChatMode;
  requestedToolsets?: ToolsetId[];
  pageContext?: AgentPageContext | null;
}

export class AgentRunStateError extends Error {
  readonly code: "not_found" | "not_suspended" | "expired" | "invalid_patch";
  constructor(code: AgentRunStateError["code"], message: string = code) { super(message); this.name = "AgentRunStateError"; this.code = code; }
}

export interface AgentRunSnapshot {
  status: AgentRunStatus | "missing";
  pending?: PendingConfirmation;
  values?: AgentGraphState;
}

type Deps<T extends AgentToolContext> = AgentGraphDeps<T>;
const threadConfig = (threadId: string) => ({ configurable: { thread_id: threadId } });

/** Inspect a run from its checkpoint (no model, tools or network needed). */
export async function getAgentRunState<T extends AgentToolContext>(deps: Deps<T>, threadId: string): Promise<AgentRunSnapshot> {
  const graph = buildAgentGraph(deps);
  const snapshot = await graph.getState(threadConfig(threadId));
  if (!snapshot.createdAt) return { status: "missing" };
  const values = snapshot.values as AgentGraphState;
  const interrupted = snapshot.tasks.some(task => task.interrupts.length > 0);
  if (interrupted && values.pending) return { status: "suspended", pending: values.pending, values };
  return { status: snapshot.next.length ? "running" : values.status, values };
}

function streamGraph<T extends AgentToolContext>(deps: Deps<T>, threadId: string, input: Parameters<ReturnType<typeof buildAgentGraph>["stream"]>[0], hooks: AgentRunHooks) {
  const graph = buildAgentGraph(deps);
  const metadata = () => hooks.messageMetadata?.() ?? {};
  return createUIMessageStream<AgentUIMessage>({
    onError: agentErrorText,
    execute: async ({ writer }) => {
      writer.write({ type: "start", messageMetadata: { ...metadata(), taskRunId: threadId } });
      let suspended: AgentSuspendedPayload | undefined;
      let outcome: AgentRunOutcome = { threadId, status: "failed", activeToolsets: [] };
      try {
        // Native LangGraph streaming: `custom` carries AI SDK UI chunks, `updates` carries interrupts.
        const stream = await graph.stream(input, { ...threadConfig(threadId), streamMode: ["custom", "updates"], signal: deps.signal });
        for await (const [mode, chunk] of stream as AsyncIterable<[string, unknown]>) {
          if (mode === "custom") { writer.write(chunk as UIMessageChunk<AgentMessageMetadata, AgentUIDataParts>); continue; }
          const interrupts = (chunk as { __interrupt__?: Array<{ value: AgentSuspendedPayload }> }).__interrupt__;
          if (interrupts?.length) {
            suspended = interrupts[0].value;
            writer.write({ type: AGENT_TASK_SUSPENDED_PART, id: suspended.toolCallId, data: suspended });
          }
        }
        const values = (await graph.getState(threadConfig(threadId))).values as AgentGraphState;
        outcome = {
          threadId,
          status: suspended ? "suspended" : values.status === "running" ? "failed" : values.status,
          finishReason: values.finishReason,
          activeToolsets: values.activeToolsets,
          ...(suspended ? { suspended } : {}),
        };
      } catch (error) {
        outcome = { threadId, status: deps.signal?.aborted ? "cancelled" : "failed", activeToolsets: [] };
        if (!deps.signal?.aborted) writer.write({ type: "error", errorText: agentErrorText(error) });
      } finally {
        await hooks.onFinish?.(outcome);
      }
      const answerStatus = outcome.status === "suspended" ? "suspended" : outcome.status === "completed" ? "complete" : "incomplete";
      const finalMetadata: AgentMessageMetadata = { ...metadata(), taskRunId: threadId, answerStatus, activeToolsets: outcome.activeToolsets };
      if (outcome.status === "cancelled") writer.write({ type: "abort" });
      else if (outcome.status === "failed") writer.write({ type: "message-metadata", messageMetadata: finalMetadata });
      else writer.write({ type: "finish", finishReason: outcome.status === "incomplete" ? "length" : "stop", messageMetadata: finalMetadata });
    },
  });
}

/** Start a turn; returns an AI SDK 7 `UIMessageStream` (wrap with `createUIMessageStreamResponse`). */
export function streamAgentRun<T extends AgentToolContext>(deps: Deps<T>, input: StartAgentRunInput, hooks: AgentRunHooks = {}) {
  if (input.threadId !== deps.toolContext.threadId) throw new Error("toolContext.threadId must equal the run thread id");
  return streamGraph(deps, input.threadId, {
    messages: input.messages,
    mode: input.mode ?? "auto",
    requestedToolsets: input.requestedToolsets ?? [],
    pageContext: input.pageContext ?? null,
  }, hooks);
}

/**
 * Resume a suspended run with LangGraph `Command({ resume })`. Validates state first so the
 * host can map errors: `not_found` => 404, `not_suspended`/`expired` => 409, `invalid_patch` => 400.
 * Idempotency keys and ownership checks are the host's responsibility.
 */
export async function resumeAgentRun<T extends AgentToolContext>(deps: Deps<T>, input: { threadId: string; resume: AgentResumeRequest }, hooks: AgentRunHooks = {}) {
  if (input.threadId !== deps.toolContext.threadId) throw new Error("toolContext.threadId must equal the run thread id");
  const state = await getAgentRunState(deps, input.threadId);
  if (state.status === "missing") throw new AgentRunStateError("not_found");
  if (state.status !== "suspended" || !state.pending) throw new AgentRunStateError("not_suspended");
  const now = deps.now ?? Date.now;
  if (now() > Date.parse(state.pending.payload.expiresAt)) throw new AgentRunStateError("expired");
  if (input.resume.decision === "modify") {
    try { confirmedConfiguration(state.pending.payload.proposedConfig, input.resume.patch, state.pending.payload.editableFields); }
    catch (error) { throw new AgentRunStateError("invalid_patch", error instanceof Error ? error.message : "invalid_patch"); }
  }
  const value = { decision: input.resume.decision, ...(input.resume.decision === "modify" ? { patch: input.resume.patch } : {}) };
  return streamGraph(deps, input.threadId, new Command({ resume: value }), hooks);
}
