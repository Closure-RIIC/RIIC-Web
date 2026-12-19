import { createUIMessageStream, stepCountIs, streamText, type PrepareStepFunction, type ModelMessage, type ToolSet, type UIMessage, type UIMessageChunk } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { AGENT_INCOMPLETE_ANSWER, AGENT_INSUFFICIENT_POINTS, AGENT_STEP_LIMIT } from "../safety/agent-chat-errors.ts";
import { AGENT_MAX_MODEL_STEPS, AGENT_MAX_OUTPUT_TOKENS } from "./execution-limits.ts";
import { AGENT_STREAM_TIMEOUT, createAgentStreamPolicy } from "../safety/stream-policy.ts";
import { createFilteredTextBuffer, type CompiledFilter } from "../safety/filter-policy.ts";
import { createContinuableAgentAnswerBoundary } from "../safety/answer-boundary.ts";

import type { Planner } from "../runtime/planner.ts";
import { approvalForStep, approvalPolicy, type ApprovalHandlers } from "../runtime/approval.ts";

import { finalPlanSystem, planningMessages, waitingForApproval } from "../runtime/steps.ts";

type Outcome = "completed" | "failed" | "cancelled";
type EndChunk = Extract<UIMessageChunk, { type: "text-end" }>;
const CONTINUE: ModelMessage = { role: "user", content: "Continue the incomplete answer to the previous user request from where it stopped. Answer in the same language, use the tool results already present, and write only the missing continuation. Do not repeat the existing text or describe this instruction." };

function appendAnswer(history: ModelMessage[], text: string): ModelMessage[] {
  if (!text) return history;
  const last = history.at(-1);
  if (last?.role !== "assistant") return [...history, { role: "assistant", content: text }];
  return [...history.slice(0, -1), { ...last, content: typeof last.content === "string" ? last.content + text : [...last.content, { type: "text", text }] }];
}

export function continuationMessages(history: ModelMessage[], text: string): ModelMessage[] {
  return [...appendAnswer(history, text), CONTINUE];
}

export function createGatewayAnswerStream(input: {
  resume?: { message: UIMessage; text: string };
  signal: AbortSignal;
  model: LanguageModelV4;
  system: string;
  messages: ModelMessage[];
  tools: ToolSet;
  approvals?: ApprovalHandlers;
  internalTools?: readonly string[];
  prepareStep?: PrepareStepFunction<ToolSet>;
  planner?: Planner;
  enterContinuation?: () => void;
  deliver?: (toolCallId?: string) => Promise<void>;
  replyModel: () => unknown;
  finalize: (state: Outcome, reply: UIMessage) => Promise<void>;
  suspension?: (output: unknown) => Record<string, unknown> | undefined;
  outputFilter?: { policy: CompiledFilter; record: (ids: string[]) => Promise<void> };
}) {
  const policy = createAgentStreamPolicy(input.signal);
  const deadline = performance.now() + Math.min(AGENT_STREAM_TIMEOUT.totalMs, input.planner?.remainingMs ?? Infinity);
  const boundary = createContinuableAgentAnswerBoundary(input.model);
  let outcome: Outcome = "failed";
  const stream = createUIMessageStream({
    originalMessages: input.resume ? [input.resume.message] : undefined,
    onError: policy.errorText,
    // The SDK assembles the filtered UI message. Keep the run reserved until
    // the host can commit that exact message together with its charge.
    onEnd: ({ responseMessage, isCancelled }) => input.finalize(isCancelled ? "cancelled" : outcome, responseMessage),
    execute: async ({ writer }) => {
      let pendingEnd: EndChunk | undefined;
      let terminalError: Extract<UIMessageChunk, { type: "error" | "abort" }> | undefined;
      let progress: { status: string; completed: string[] } | undefined;
      let initial = input.messages;
      let stepsUsed = 0;
      const metadata = () => ({ replyModel: input.replyModel(), ...(input.resume ? { continued: true } : {}), ...(progress ? { planning: progress } : {}) });
      const buffers = new Map<string, ReturnType<typeof createFilteredTextBuffer>>();
      const hits = new Set<string>();
      const internalCalls = new Set<string>();
      let delivered = false;
      let afterLength = false;
      let stepHasText = false;
      let emittedText = "";
      const write = async (chunk: UIMessageChunk) => {
        if (input.signal.aborted && (chunk.type === "text-delta" || chunk.type === "tool-output-available")) return;
        // Model-only setup must neither leak instructions into the UI nor
        // mark a failed turn as delivered before the user sees any result.
        if ((chunk.type === "tool-input-start" || chunk.type === "tool-input-available") &&
            input.internalTools?.includes(chunk.toolName)) internalCalls.add(chunk.toolCallId);
        if ("toolCallId" in chunk && internalCalls.has(chunk.toolCallId)) return;
        const visibleText = chunk.type === "text-delta" && Boolean(chunk.delta.trim());
        const toolResult = chunk.type === "tool-output-available" && !chunk.preliminary && chunk.output != null
          && !(typeof chunk.output === "object" && ("error" in chunk.output || ("ok" in chunk.output && chunk.output.ok === false)));
        // Mark only content released by the last filter, not buffered or hidden text.
        writer.write(chunk);
        if (chunk.type === "text-delta") emittedText += chunk.delta;
        if (chunk.type === "tool-output-available" && !chunk.preliminary && input.suspension) {
          const data = input.suspension(chunk.output);
          if (data) writer.write({ type: "data-task-suspended", data, transient: true });
        }
        if (toolResult || (visibleText && !delivered)) {
          await input.deliver?.(toolResult ? chunk.toolCallId : undefined);
          delivered = true;
        }
        if (visibleText) stepHasText = true;
      };
      const send = async (chunk: UIMessageChunk) => {
        // Provider filters end at a model call. Keep this filter open on the
        // visible text block so a match split across calls is still redacted.
        if (input.outputFilter && chunk.type === "text-start") {
          buffers.set(chunk.id, createFilteredTextBuffer(input.outputFilter.policy, ids => ids.forEach(id => hits.add(id)), input.resume?.text));
        } else if (chunk.type === "text-delta") {
          const buffer = buffers.get(chunk.id);
          if (buffer) {
            const delta = buffer.push(chunk.delta);
            if (delta) await write({ ...chunk, delta });
            return;
          }
        } else if (chunk.type === "text-end") {
          const delta = buffers.get(chunk.id)?.push("", true);
          buffers.delete(chunk.id);
          if (delta) await write({ type: "text-delta", id: chunk.id, delta });
        }
        await write(chunk);
      };

      const closeText = async () => {
        const end = pendingEnd;
        pendingEnd = undefined;
        if (end) await send(end);
      };

      // Only replay visible, filtered text. A split protocol marker remains
      // held by the boundary until the next segment can disambiguate it.
      const continuationAnswer = () => {
        const tail = pendingEnd ? buffers.get(pendingEnd.id)?.pending() ?? "" : "";
        return emittedText + (tail && input.outputFilter ? input.outputFilter.policy.mask(tail).text : tail);
      };

      async function generate(continuation: boolean, messages: ModelMessage[], readOnly = false) {
        input.signal.throwIfAborted();
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) throw new DOMException("Agent response timed out", "TimeoutError");
        const result = streamText({ ...policy.options, timeout: { totalMs: remaining }, maxRetries: 0,
          maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS, model: boundary.model, messages,
          system: input.planner
            ? finalPlanSystem(input.system, progress?.status === "errors" || progress?.status === "limit")
            : input.system,
          ...(continuation || input.planner || readOnly ? {} : {
            tools: input.tools, prepareStep: input.prepareStep, toolApproval: approvalPolicy(input.approvals),
          }),
          stopWhen: [stepCountIs(continuation || input.planner ? 1 : AGENT_MAX_MODEL_STEPS),
            ({ steps }) => waitingForApproval(steps.at(-1))],
        });
        let target = continuation ? pendingEnd?.id : undefined;
        const pendingInputs = new Set<string>();
        for await (const chunk of result.toUIMessageStream({ sendStart: !continuation && !input.planner && !readOnly, sendFinish: false, sendReasoning: false,
          messageMetadata: ({ part }) => part.type === "start" || part.type === "start-step" ? metadata() : undefined,
          onError: policy.errorText,
        })) {
          if (chunk.type === "error" || chunk.type === "abort") { terminalError ??= chunk; continue; }
          // Do not display a half-written action or a duplicate approval.
          // Emit the single validated proposal after all parallel reads finish.
          if ((chunk.type === "tool-input-start" || chunk.type === "tool-input-available") &&
              input.approvals?.has(chunk.toolName)) pendingInputs.add(chunk.toolCallId);
          if (chunk.type === "tool-approval-request" || ("toolCallId" in chunk && pendingInputs.has(chunk.toolCallId)
              && chunk.type !== "tool-input-error")) continue;
          if (continuation) {
            // Keep the existing text part open across the length boundary, so
            // split sentences, lists and Markdown all render as one body.
            if (chunk.type === "text-delta") {
              if (!target) { target = chunk.id; await send({ type: "text-start", id: target }); }
              await send({ ...chunk, id: target });
              pendingEnd = { type: "text-end", id: target };
            } else if (chunk.type === "message-metadata") writer.write(chunk);
          } else if (chunk.type === "text-end") {
            await closeText(); pendingEnd = chunk;
          } else {
            if (chunk.type !== "finish-step" && chunk.type !== "message-metadata") await closeText();
            if (chunk.type === "start-step") { stepHasText = false; emittedText = ""; }
            await send(chunk);
          }
        }
        return result;
      }

      try {
        if (input.planner) {
          const { runIsolatedPlan } = await import("../runtime/planner.ts");
          progress = { status: "planning", completed: [] };
          writer.write({ type: "start", messageMetadata: metadata() });
          const plan = await runIsolatedPlan({
            model: input.model, messages: input.messages, tools: input.tools, system: input.system,
            signal: input.signal, deadline, planner: input.planner, approvals: input.approvals,
            async emit({ toolName, toolCallId, input, output }) {
              if (!progress) return;
              progress = { status: "planning", completed: [...progress.completed, toolName] };
              await send({ type: "start-step" });
              await send({ type: "tool-input-available", toolName, toolCallId, input });
              await send({ type: "tool-output-available", toolCallId, output });
              await send({ type: "finish-step" });
            },
          });
          progress = { status: plan.status, completed: plan.completed };
          stepsUsed = plan.steps;
          initial = plan.messages;
        }
        if (progress?.status === "waiting") {
          outcome = "completed";
        } else {
          // Resume the SDK message in place. Only new deltas can mark this
          // paid request delivered. Never re-enter a tool loop or approval.
          if (input.resume) writer.write({ type: "start", messageId: input.resume.message.id, messageMetadata: metadata() });
          let result = await generate(!!input.resume, initial);
          let history: ModelMessage[] | undefined;
          let previousTail = "";
          while (!terminalError && !input.signal.aborted) {
            const steps = await result.steps;
            const last = steps.at(-1);
            if (last && waitingForApproval(last)) {
              const { action, deferred, responses } = await approvalForStep(last, input.approvals, initial, input.signal);
              if (deferred) {
                stepsUsed += steps.length;
                if (stepsUsed >= AGENT_MAX_MODEL_STEPS) {
                  terminalError = { type: "error", errorText: AGENT_STEP_LIMIT };
                  break;
                }
                initial = planningMessages(initial, [...steps.slice(0, -1).flatMap(step => step.response.messages), ...responses]);
                result = await generate(false, initial, true);
                continue;
              }
              if (action) {
                await send({ type: "tool-input-available", toolName: action.toolName, toolCallId: action.toolCallId, input: action.input });
                await send({ type: "tool-output-available", toolCallId: action.toolCallId, output: action.output });
              }
              outcome = "completed";
              break;
            }
            if (!last || last.toolCalls.length) {
              if (last?.toolCalls.length && stepsUsed + steps.length >= AGENT_MAX_MODEL_STEPS) {
                terminalError = { type: "error", errorText: AGENT_STEP_LIMIT };
              }
              break;
            }
            stepsUsed += steps.length;
            const reason = last.finishReason;
            // A prefix held from the previous call belongs in the transcript only
            // when released; it does not count as progress made by this call.
            const newText = last.text.startsWith(previousTail) ? last.text.slice(previousTail.length) : last.text;
            if (reason === "stop") {
              await closeText();
              // An explicit empty stop may terminate a previous complete segment.
              // A reasoning-only response still leaves the visible answer incomplete.
              if (stepHasText && (newText.trim() || (history && !last.text && !last.reasoningText && !previousTail))) outcome = "completed";
              break;
            }
            if (reason !== "length" || !newText.trim()) break;
            if (stepsUsed >= AGENT_MAX_MODEL_STEPS) {
              terminalError = { type: "error", errorText: AGENT_STEP_LIMIT };
              break;
            }
            if (!history) {
              input.enterContinuation?.();
              history = [...initial, ...steps.slice(0, -1).flatMap(step => step.response.messages)];
            }
            // Preview the held prefix for the next call without storing it twice.
            previousTail = boundary.continueFromTail();
            afterLength = true;
            result = await generate(true, continuationMessages(history, continuationAnswer() + previousTail));
          }
        }
      } catch (error) {
        if (!input.signal.aborted) terminalError ??= { type: "error", errorText: policy.errorText(error) };
      } finally {
        if (input.signal.aborted) outcome = "cancelled";
        try {
          if (input.signal.aborted) for (const buffer of buffers.values()) buffer.discard();
          await closeText();
          if (hits.size) await input.outputFilter?.record([...hits]);
        } catch (error) {
          if (outcome !== "cancelled") { outcome = "failed"; terminalError ??= { type: "error", errorText: policy.errorText(error) }; }
        }
        if (input.signal.aborted) outcome = "cancelled";
      }

      if (outcome === "failed") {
        const canContinue = afterLength && stepHasText && terminalError?.type === "error" && terminalError.errorText === AGENT_INSUFFICIENT_POINTS;
        writer.write({ type: "message-metadata", messageMetadata: { ...metadata(), answerStatus: "incomplete",
          ...(canContinue || (input.resume && stepHasText) ? { canContinue } : {}) } });
        terminalError ??= { type: "error", errorText: AGENT_INCOMPLETE_ANSWER };
      }
      if (terminalError) writer.write(terminalError);
      else if (outcome === "cancelled") writer.write({ type: "abort" });
      else if (outcome === "completed") writer.write({ type: "finish", finishReason: "stop",
        messageMetadata: { ...metadata(), ...(input.resume ? { answerStatus: "complete", canContinue: false } : {}) } });
    },
  });
  return stream.pipeThrough(policy.transform);
}
