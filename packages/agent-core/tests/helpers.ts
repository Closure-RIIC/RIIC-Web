import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart, LanguageModelV4Usage } from "@ai-sdk/provider";
import { createDefaultModelRegistry } from "../src/gateway/model-registry.ts";
import { compileFilterPolicy, DEFAULT_FILTER_POLICY } from "../src/safety/filter-policy.ts";

export const registry = createDefaultModelRegistry();
export const deepseek = registry.resolve("deepseek", { defaultId: "deepseek" });
export const DEEPSEEK_MEMBER = "riic-deepseek/deepseek-v4.1-flash";
export const GLM_MEMBER = "riic-glm/glm-5.3-flash";

export const filter = compileFilterPolicy({
  ...DEFAULT_FILTER_POLICY,
  rules: [...DEFAULT_FILTER_POLICY.rules, { id: "secret-word", text: "机密代号", kind: "word", enabled: true }],
});

export function usage(input = 100, output = 20, extra: Partial<LanguageModelV4Usage["inputTokens"]> = {}, raw?: LanguageModelV4Usage["raw"]): LanguageModelV4Usage {
  return {
    inputTokens: { total: input, noCache: undefined, cacheRead: undefined, cacheWrite: undefined, ...extra },
    outputTokens: { total: output, text: output, reasoning: undefined },
    ...(raw ? { raw } : {}),
  };
}

export function textTurn(deltas: string[], options: { member?: string | null; finish?: "stop" | "length" | "content-filter" | "error"; id?: string } = {}): LanguageModelV4StreamPart[] {
  const id = options.id ?? "t1";
  return [
    { type: "stream-start", warnings: [] },
    ...(options.member === null ? [] : [{ type: "response-metadata" as const, id: "resp-1", modelId: options.member ?? DEEPSEEK_MEMBER }]),
    { type: "text-start", id },
    ...deltas.map(delta => ({ type: "text-delta" as const, id, delta })),
    { type: "text-end", id },
    { type: "finish", usage: usage(), finishReason: { unified: options.finish ?? "stop", raw: options.finish ?? "stop" } },
  ];
}

export function toolTurn(toolName: string, input: unknown, toolCallId = "call-1", member = DEEPSEEK_MEMBER): LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "response-metadata", id: "resp-tool", modelId: member },
    { type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) },
    { type: "finish", usage: usage(), finishReason: { unified: "tool-calls", raw: "tool_calls" } },
  ];
}

/** Mock provider that plays one scripted turn per `doStream` call and records the call options. */
export function scriptedModel(turns: LanguageModelV4StreamPart[][]) {
  const calls: LanguageModelV4CallOptions[] = [];
  let index = 0;
  const model = new MockLanguageModelV4({
    provider: "riic-gateway",
    modelId: "group/riic-agent",
    doStream: async (options: LanguageModelV4CallOptions) => {
      calls.push(options);
      const turn = turns[index++];
      if (!turn) throw new Error(`Unexpected model call #${index}`);
      return { stream: simulateReadableStream({ chunks: turn }) };
    },
  });
  return { model, calls, get remaining() { return turns.length - index; } };
}

export async function collect<T>(stream: ReadableStream<T> | AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream as AsyncIterable<T>) out.push(item);
  return out;
}

export function visibleText(chunks: Array<{ type: string; delta?: string }>) {
  return chunks.filter(chunk => chunk.type === "text-delta").map(chunk => chunk.delta).join("");
}
