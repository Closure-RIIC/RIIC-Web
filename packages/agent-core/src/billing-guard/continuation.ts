import type { LanguageModelV4CallOptions, LanguageModelV4Middleware, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { AGENT_STEP_LIMIT } from "../errors.ts";
import { AgentAnswerRejectedError } from "../safety/answer-boundary.ts";
import { createInlineThinkingFilter, INTERNAL_ANSWER_MARKERS } from "../safety/answer-markers.ts";
import type { CompiledFilter } from "../safety/filter-policy.ts";

const CONTINUE = "Continue the incomplete answer from where it stopped. Use the same language and the existing results. Write only the missing text. Do not repeat the answer or call tools.";
type Part = LanguageModelV4StreamPart;
// Private marker between adjacent middleware layers. Never derive billing mode from prompt content.
export const continuationCall = Symbol("continuationCall");

/** One logical text block for the filter and answer boundary, one verified bill per physical call. */
export function continuationMiddleware(filter: CompiledFilter, maxSteps: number): LanguageModelV4Middleware {
  let calls = 0;
  return {
    specificationVersion: "v4",
    wrapStream: async ({ params, model }) => {
      if (++calls > maxSteps) throw new Error(AGENT_STEP_LIMIT);
      const first = await model.doStream(params);
      let reader = first.stream.getReader();
      let cancelled = false;
      async function* parts(): AsyncGenerator<Part> {
        let answer = "";
        let textId: string | undefined;
        let continuing = false;
        const strip = createInlineThinkingFilter();
        try {
          while (!cancelled) {
            let segment = "";
            let tools = false;
            let ended = false;
            let finish: Extract<Part, { type: "finish" }> | undefined;
            while (!cancelled) {
              const next = await reader.read();
              if (next.done) break;
              const part = next.value;
              if (part.type === "finish") { finish = part; break; }
              if (part.type === "error") { yield part; return; }
              if (part.type.startsWith("tool-")) tools = true;
              // Discard invalid output, but read through finish so its measured usage can settle.
              if (continuing && tools) continue;
              if (part.type === "text-start") {
                if (textId === undefined) { textId = part.id; yield part; }
                ended = false;
              } else if (part.type === "text-delta") {
                if (textId === undefined || ended) throw new AgentAnswerRejectedError("Invalid text sequence");
                segment += strip(part.delta);
                yield { ...part, id: textId };
              } else if (part.type === "text-end") {
                ended = true;
              } else if (!continuing) yield part;
            }
            if (cancelled) return;
            if (!finish) throw new Error("Missing model finish");
            await reader.cancel().catch(() => {});
            const reason = finish.finishReason.unified;
            if (continuing && (tools || reason === "tool-calls")) throw new AgentAnswerRejectedError("Tool call in a continuation");
            if (reason !== "length" || !segment.trim() || !ended || tools || params.abortSignal?.aborted) {
              if (textId !== undefined && ended && reason !== "error") yield { type: "text-end", id: textId };
              yield continuing && !segment.trim() && reason === "stop"
                ? { ...finish, finishReason: { unified: "length", raw: "no_progress" } } : finish;
              return;
            }
            if (calls >= maxSteps) throw new Error(AGENT_STEP_LIMIT);
            answer += segment;
            if (INTERNAL_ANSWER_MARKERS.test(answer)) throw new AgentAnswerRejectedError("Invalid continuation");
            continuing = true;
            calls++;
            const nextParams: LanguageModelV4CallOptions & { [continuationCall]: true } = {
              [continuationCall]: true,
              ...params, tools: undefined, toolChoice: undefined,
              prompt: [...params.prompt,
                { role: "assistant", content: [{ type: "text", text: filter.mask(answer).text }] },
                { role: "user", content: [{ type: "text", text: CONTINUE }] },
              ],
            };
            const response = await model.doStream(nextParams);
            reader = response.stream.getReader();
            if (cancelled) await reader.cancel();
          }
        } catch (error) {
          if (!cancelled) yield { type: "error", error };
        } finally { await reader.cancel().catch(() => {}); }
      }
      const iterator = parts();
      return {
        ...first,
        stream: new ReadableStream<Part>({
          async pull(controller) {
            const part = await iterator.next();
            if (cancelled) return;
            if (part.done) controller.close();
            else controller.enqueue(part.value);
          },
          async cancel(reason) {
            cancelled = true;
            await reader.cancel(reason).catch(() => {});
            await iterator.return(undefined);
          },
        }),
      };
    },
  };
}
