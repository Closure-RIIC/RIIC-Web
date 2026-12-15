import type { LanguageModelV4Middleware, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { ToolSet } from "ai";
import { AgentFilterError, createFilteredTextBuffer, type CompiledFilter, type FilterStage } from "./filter-policy.ts";

export type FilterEvent = { stage: FilterStage; ruleIds: string[] };
export type FilterEventRecorder = (event: FilterEvent) => void | Promise<void>;

const TOOL_ARGUMENT_LIMIT = 64_000;
const FILTERED_TOOL_OUTPUT = { error: "工具结果未通过内容检查。" };
type Output = TransformStreamDefaultController<LanguageModelV4StreamPart>;

/**
 * Provider-level output guard (`LanguageModelV4` middleware): masks text/reasoning with a
 * held streaming buffer per block, buffers tool-input deltas until the final tool call
 * passes the policy, and records output hits once per provider call. A violation fails
 * the call closed with an `error` part; the rest of the provider stream is drained (so the
 * call still settles with measured usage) but never forwarded.
 */
export function agentFilterMiddleware(options: { filter: CompiledFilter; onHit?: FilterEventRecorder }): LanguageModelV4Middleware {
  const { filter, onHit } = options;
  return {
    specificationVersion: "v4",
    wrapStream: async ({ doStream }) => {
      const result = await doStream();
      const buffers = new Map<string, ReturnType<typeof createFilteredTextBuffer>>();
      const hits = new Set<string>();
      const toolParts = new Map<string, LanguageModelV4StreamPart[]>();
      let toolBytes = 0;
      let reported = false;
      let blocked = false;
      const report = async () => {
        if (reported || !hits.size) return;
        reported = true;
        await onHit?.({ stage: "output", ruleIds: [...hits] });
      };
      const key = (kind: string, id: string) => `${kind}:${id}`;

      async function guard(part: LanguageModelV4StreamPart, output: Output) {
        switch (part.type) {
          case "text-start":
          case "reasoning-start":
            buffers.set(key(part.type.split("-")[0], part.id), createFilteredTextBuffer(filter, ids => ids.forEach(id => hits.add(id))));
            output.enqueue(part);
            return;
          case "text-delta":
          case "reasoning-delta": {
            const buffer = buffers.get(key(part.type.split("-")[0], part.id));
            if (!buffer) throw new Error("Unexpected text stream sequence");
            const delta = buffer.push(part.delta);
            if (delta) output.enqueue({ ...part, delta });
            return;
          }
          case "text-end":
          case "reasoning-end": {
            const kind = part.type.split("-")[0];
            const delta = buffers.get(key(kind, part.id))?.push("", true);
            buffers.delete(key(kind, part.id));
            if (delta) output.enqueue(kind === "text" ? { type: "text-delta", id: part.id, delta } : { type: "reasoning-delta", id: part.id, delta });
            output.enqueue(part);
            return;
          }
          case "tool-input-start":
            toolParts.set(part.id, [part]);
            return;
          case "tool-input-delta":
          case "tool-input-end": {
            if (part.type === "tool-input-delta") toolBytes += part.delta.length;
            if (toolBytes > TOOL_ARGUMENT_LIMIT) throw new Error("Tool argument limit exceeded");
            const list = toolParts.get(part.id);
            if (!list) throw new Error("Unexpected tool stream sequence");
            list.push(part);
            return;
          }
          case "tool-call":
            try { filter.assert(part.input, "tool_input"); }
            catch (error) {
              if (error instanceof AgentFilterError) await onHit?.({ stage: "tool_input", ruleIds: error.ruleIds });
              throw error;
            }
            for (const held of toolParts.get(part.toolCallId) ?? []) output.enqueue(held);
            toolParts.delete(part.toolCallId);
            output.enqueue(part);
            return;
          case "finish":
            await report();
            output.enqueue(part);
            return;
          default:
            output.enqueue(part);
        }
      }

      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
          async transform(part, output) {
            if (blocked) {
              if (part.type === "finish") {
                await report();
                output.enqueue({ ...part, finishReason: { unified: "error", raw: "content_filtered" } });
              }
              return;
            }
            try { await guard(part, output); }
            catch (error) {
              blocked = true;
              for (const buffer of buffers.values()) buffer.discard();
              buffers.clear();
              toolParts.clear();
              output.enqueue({ type: "error", error });
            }
          },
          // Unfinished buffers are dropped (never flushed) when the stream ends abnormally.
          async flush() {
            for (const buffer of buffers.values()) buffer.discard();
            await report();
          },
        })),
      };
    },
  };
}

/**
 * The seven-stage content pipeline. Input-side stages (`persona`, `input`, `attachment`,
 * `system`) are asserted by the host/runtime before a model call; `tool_input`/`tool_output`
 * wrap every tool; `output` is the streaming middleware above.
 */
export function createFilterPipeline(options: { filter: CompiledFilter; record?: FilterEventRecorder }) {
  const { filter, record } = options;
  async function check(text: string, stage: FilterStage) {
    try { filter.assert(text, stage); }
    catch (error) {
      if (error instanceof AgentFilterError) await record?.({ stage, ruleIds: error.ruleIds });
      throw error;
    }
  }
  return {
    filter,
    check,
    /** Guard each tool's input and output. Filtered output becomes a tool error, never raw text. */
    guardTools<T extends ToolSet>(tools: T): T {
      const guarded: ToolSet = {};
      for (const [name, tool] of Object.entries(tools)) {
        const execute = tool.execute;
        if (!execute) { guarded[name] = tool; continue; }
        guarded[name] = {
          ...tool,
          execute: async (input: unknown, options: Parameters<typeof execute>[1]) => {
            await check(JSON.stringify(input ?? null), "tool_input");
            const output = await execute(input as never, options);
            try { await check(JSON.stringify(output ?? null), "tool_output"); }
            catch (error) {
              if (error instanceof AgentFilterError) return { ...FILTERED_TOOL_OUTPUT };
              throw error;
            }
            return output;
          },
        } as typeof tool;
      }
      return guarded as T;
    },
    outputMiddleware(): LanguageModelV4Middleware {
      return agentFilterMiddleware({ filter, onHit: record });
    },
  };
}
export type AgentFilterPipeline = ReturnType<typeof createFilterPipeline>;
