import { createUIMessageStream, stepCountIs, streamText, type ModelMessage, type ToolSet, type UIMessageChunk } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { AGENT_MAX_MODEL_STEPS, AGENT_MAX_OUTPUT_TOKENS } from "./execution-limits.ts";
import { AGENT_STREAM_TIMEOUT, createAgentStreamPolicy } from "./stream-policy.ts";
import { createFilteredTextBuffer, type CompiledFilter } from "./filter-policy.ts";
import { createContinuableAgentAnswerBoundary } from "./answer-boundary.ts";

type Outcome = "completed" | "failed" | "cancelled";
type EndChunk = Extract<UIMessageChunk, { type: "text-end" }>;
const CONTINUE: ModelMessage = { role: "user", content: "Continue the incomplete answer to the previous user request from where it stopped. Answer in the same language, use the tool results already present, and write only the missing continuation. Do not repeat the existing text or describe this instruction." };

export function createGatewayAnswerStream(input: {
  signal: AbortSignal;
  model: LanguageModelV4;
  system: string;
  messages: ModelMessage[];
  tools: ToolSet;
  deliver?: (toolCallId?: string) => Promise<void>;
  replyModel: () => unknown;
  finalize: (state: Outcome) => Promise<void>;
  outputFilter?: { policy: CompiledFilter; record: (ids: string[]) => Promise<void> };
}) {
  const policy = createAgentStreamPolicy(input.signal);
  const deadline = performance.now() + AGENT_STREAM_TIMEOUT.totalMs;
  const boundary = createContinuableAgentAnswerBoundary(input.model);
  const stream = createUIMessageStream({
    onError: policy.errorText,
    execute: async ({ writer }) => {
      let outcome: Outcome = "failed";
      let pendingEnd: EndChunk | undefined;
      let terminalError: Extract<UIMessageChunk, { type: "error" | "abort" }> | undefined;
      const metadata = () => ({ replyModel: input.replyModel() });
      const buffers = new Map<string, ReturnType<typeof createFilteredTextBuffer>>();
      const hits = new Set<string>();
      let delivered = false;
      let stepHasText = false;
      const write = async (chunk: UIMessageChunk) => {
        if (input.signal.aborted && (chunk.type === "text-delta" || chunk.type === "tool-output-available")) return;
        const visibleText = chunk.type === "text-delta" && Boolean(chunk.delta.trim());
        const toolResult = chunk.type === "tool-output-available" && !chunk.preliminary && chunk.output != null
          && !(typeof chunk.output === "object" && ("error" in chunk.output || ("ok" in chunk.output && chunk.output.ok === false)));
        // Mark only content released by the last filter, not buffered or hidden text.
        writer.write(chunk);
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

      async function generate(continuation: boolean, messages: ModelMessage[]) {
        input.signal.throwIfAborted();
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) throw new DOMException("Agent response timed out", "TimeoutError");
        const result = streamText({ ...policy.options, timeout: { totalMs: remaining }, maxRetries: 0,
          maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS, model: boundary.model, system: input.system, messages,
          ...(continuation ? {} : { tools: input.tools }), stopWhen: stepCountIs(continuation ? 1 : AGENT_MAX_MODEL_STEPS),
        });
        let appendedText = false;
        let target = continuation ? pendingEnd?.id : undefined;
        for await (const chunk of result.toUIMessageStream({ sendStart: !continuation, sendFinish: false, sendReasoning: false,
          messageMetadata: ({ part }) => part.type === "start" || part.type === "start-step" ? metadata() : undefined,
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
              appendedText ||= Boolean(chunk.delta.trim());
            } else if (chunk.type === "message-metadata") writer.write(chunk);
          } else if (chunk.type === "text-end") {
            await closeText(); pendingEnd = chunk;
          } else {
            if (chunk.type !== "finish-step" && chunk.type !== "message-metadata") await closeText();
            if (chunk.type === "start-step") stepHasText = false;
            await send(chunk);
          }
        }
        return { result, appendedText };
      }

      try {
        const { result } = await generate(false, input.messages);
        if (!terminalError && !input.signal.aborted) {
          const reason = await result.finishReason;
          if (reason === "stop") {
            await closeText();
            if (stepHasText) outcome = "completed";
          }
          else if (reason === "length") {
            const steps = await result.steps;
            if (steps.length < AGENT_MAX_MODEL_STEPS && !steps.at(-1)?.toolCalls.length) {
              // Use the SDK's executed tool messages, never replay the tools.
              // beginModelCall checks prior usage and holds credit before sending.
              const history = steps.flatMap(step => step.response.messages);
              const tail = boundary.continueFromTail();
              if (tail) {
                const last = history.at(-1);
                if (last?.role === "assistant") {
                  history[history.length - 1] = { ...last, content: typeof last.content === "string" ? last.content + tail : [...last.content, { type: "text", text: tail }] };
                } else history.push({ role: "assistant", content: tail });
              }
              const continuation = await generate(true, [...input.messages, ...history, CONTINUE]);
              if (!terminalError && !input.signal.aborted && continuation.appendedText && await continuation.result.finishReason === "stop") {
                await closeText();
                if (stepHasText) outcome = "completed";
              }
            }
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
        } finally {
          if (input.signal.aborted) outcome = "cancelled";
          await input.finalize(outcome);
        }
      }

      if (outcome === "failed") writer.write({ type: "message-metadata", messageMetadata: { ...metadata(), answerStatus: "incomplete" } });
      if (terminalError) writer.write(terminalError);
      else if (outcome === "cancelled") writer.write({ type: "abort" });
      else if (outcome === "completed") writer.write({ type: "finish", finishReason: "stop", messageMetadata: metadata() });
    },
  });
  return stream.pipeThrough(policy.transform);
}
