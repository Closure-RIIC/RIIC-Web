import { createUIMessageStream, stepCountIs, streamText, type ModelMessage, type PrepareStepFunction, type ToolSet, type UIMessageChunk } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { AGENT_INCOMPLETE_ANSWER, AGENT_STEP_LIMIT } from "../../agent-chat-errors.ts";
import { AGENT_MAX_MODEL_STEPS, AGENT_MAX_OUTPUT_TOKENS } from "../billing/rate-policy.ts";
import { AGENT_STREAM_TIMEOUT, createAgentStreamPolicy } from "./stream-policy.ts";
import { createFilteredTextBuffer, type CompiledFilter } from "./filter-policy.ts";
import { withAgentAnswerBoundary } from "./answer-boundary.ts";

type Outcome = "completed" | "failed" | "cancelled";
type EndChunk = Extract<UIMessageChunk, { type: "text-end" }>;
const CONTINUE: ModelMessage = {
  role: "user",
  content: "Continue the incomplete answer to the previous user request from where it stopped. Answer in the same language, use the tool results already present, and write only the missing continuation. Do not repeat the existing text or describe this instruction.",
};

function appendAnswer(history: ModelMessage[], text: string): ModelMessage[] {
  if (!text) return history;
  const last = history.at(-1);
  if (last?.role !== "assistant") return [...history, { role: "assistant", content: text }];
  return [
    ...history.slice(0, -1),
    { ...last, content: typeof last.content === "string" ? last.content + text : [...last.content, { type: "text", text }] },
  ];
}

export function createGatewayAnswerStream(input: {
  signal: AbortSignal;
  model: LanguageModelV4;
  system: string;
  messages: ModelMessage[];
  tools: ToolSet;
  prepareStep?: PrepareStepFunction<ToolSet>;
  enterContinuation?: () => void;
  deliver?: (toolCallId?: string) => Promise<void>;
  finalize: (state: Outcome) => Promise<void>;
  outputFilter?: { policy: CompiledFilter; record: (ids: string[]) => Promise<void> };
}) {
  const policy = createAgentStreamPolicy(input.signal);
  const deadline = performance.now() + AGENT_STREAM_TIMEOUT.totalMs;
  const boundedModel = withAgentAnswerBoundary(input.model);
  const stream = createUIMessageStream({
    onError: policy.errorText,
    execute: async ({ writer }) => {
      let outcome: Outcome = "failed";
      let pendingEnd: EndChunk | undefined;
      let terminalError: Extract<UIMessageChunk, { type: "error" | "abort" }> | undefined;
      const buffers = new Map<string, ReturnType<typeof createFilteredTextBuffer>>();
      const hits = new Set<string>();
      let delivered = false;
      let stepHasText = false;
      let emittedText = "";
      const write = async (chunk: UIMessageChunk) => {
        if (input.signal.aborted && (chunk.type === "text-delta" || chunk.type === "tool-output-available")) return;
        const visibleText = chunk.type === "text-delta" && Boolean(chunk.delta.trim());
        const toolResult = chunk.type === "tool-output-available" && !chunk.preliminary && chunk.output != null
          && !(typeof chunk.output === "object" && ("error" in chunk.output || ("ok" in chunk.output && chunk.output.ok === false)));
        // Mark only content released by the last filter, not buffered or hidden text.
        writer.write(chunk);
        if (chunk.type === "text-delta") emittedText += chunk.delta;
        if (toolResult || (visibleText && !delivered)) {
          await input.deliver?.(toolResult ? chunk.toolCallId : undefined);
          delivered = true;
        }
        if (visibleText) stepHasText = true;
      };
      const send = async (chunk: UIMessageChunk) => {
        // Single output filter kept open across continuation segments so cross-segment
        // matches and allow phrases are handled once after `<think>` stripping.
        if (input.outputFilter && chunk.type === "text-start") {
          buffers.set(chunk.id, createFilteredTextBuffer(input.outputFilter.policy, ids => ids.forEach(id => hits.add(id))));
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

      const continuationAnswer = () => {
        const rawTail = pendingEnd ? (buffers.get(pendingEnd.id)?.pending() ?? "") : "";
        const safeTail = rawTail && input.outputFilter && !input.outputFilter.policy.policy.allow.length
          ? input.outputFilter.policy.mask(rawTail).text
          : rawTail;
        return emittedText + safeTail;
      };

      async function generate(continuation: boolean, messages: ModelMessage[]) {
        input.signal.throwIfAborted();
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) throw new DOMException("Agent response timed out", "TimeoutError");
        const result = streamText({
          ...policy.options,
          timeout: { totalMs: remaining },
          maxRetries: 0,
          maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS,
          model: boundedModel,
          system: input.system,
          messages,
          ...(continuation ? {} : { tools: input.tools, ...(input.prepareStep ? { prepareStep: input.prepareStep } : {}) }),
          stopWhen: stepCountIs(continuation ? 1 : AGENT_MAX_MODEL_STEPS),
        });
        let target = continuation ? pendingEnd?.id : undefined;
        for await (const chunk of result.toUIMessageStream({
          sendStart: !continuation,
          sendFinish: false,
          sendReasoning: false,
          onError: policy.errorText,
        })) {
          if (chunk.type === "error" || chunk.type === "abort") { terminalError ??= chunk; continue; }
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
        let result = await generate(false, input.messages);
        let baseHistory: ModelMessage[] | undefined;
        let stepsUsed = 0;
        while (!terminalError && !input.signal.aborted) {
          const steps = await result.steps;
          const last = steps.at(-1);
          if (!last || last.toolCalls.length) {
            if (last?.toolCalls.length && stepsUsed + steps.length >= AGENT_MAX_MODEL_STEPS) {
              terminalError = { type: "error", errorText: AGENT_STEP_LIMIT };
            }
            break;
          }
          stepsUsed += steps.length;
          const reason = last.finishReason;
          if (reason === "stop") {
            await closeText();
            if (stepHasText) outcome = "completed";
            break;
          }
          if (reason !== "length" || !last.text.trim()) break;
          if (stepsUsed >= AGENT_MAX_MODEL_STEPS) {
            terminalError = { type: "error", errorText: AGENT_STEP_LIMIT };
            break;
          }
          if (!baseHistory) {
            input.enterContinuation?.();
            baseHistory = [...input.messages, ...steps.slice(0, -1).flatMap(step => step.response.messages)];
          }
          result = await generate(true, [...appendAnswer(baseHistory, continuationAnswer()), CONTINUE]);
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
        } finally {
          if (input.signal.aborted) outcome = "cancelled";
          await input.finalize(outcome);
        }
      }

      if (outcome === "failed") {
        writer.write({ type: "message-metadata", messageMetadata: { answerStatus: "incomplete" } });
        writer.write(terminalError ?? { type: "error", errorText: AGENT_INCOMPLETE_ANSWER });
      } else if (terminalError) {
        writer.write(terminalError);
      } else if (outcome === "cancelled") {
        writer.write({ type: "abort" });
      } else if (outcome === "completed") {
        writer.write({ type: "finish", finishReason: "stop" });
      }
    },
  });
  return stream.pipeThrough(policy.transform);
}
