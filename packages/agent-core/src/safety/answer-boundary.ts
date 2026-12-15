import type { LanguageModelV4Middleware, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createInlineThinkingFilter, INTERNAL_ANSWER_MARKERS } from "./answer-markers.ts";

// Keep only suffixes that could still become one of INTERNAL_ANSWER_MARKERS.
const MARKER_PREFIXES = [
  "[客户端提供的历史工具结果", "[system]", "[[system]",
  "<|im_start|>", "<|im_end|>", "<|start_header_id|>", "<|end_header_id|>", "<|eot_id|>",
  '"toolcallid"', '"tool_call_id"', '"type"',
];

/** Length of the prefix that can be released without risking a split protocol marker. */
export function safeAnswerTextLength(text: string) {
  // Fold only ASCII: Unicode lowercasing can change string length.
  const lower = text.replace(/[A-Z]/g, char => char.toLowerCase());
  for (const match of lower.matchAll(/[[<"]/g)) {
    const suffix = lower.slice(match.index);
    if (MARKER_PREFIXES.some(marker => marker.startsWith(suffix))
      || /^"(?:toolcallid|tool_call_id)"\s*$/.test(suffix)
      || /^"type"\s*(?::\s*)?$/.test(suffix)) return match.index;
    const value = /^"type"\s*:\s*"([^"]*)$/.exec(suffix)?.[1];
    if (value !== undefined && ("tool-".startsWith(value) || value.startsWith("tool-"))) return match.index;
  }
  // A provider may split a UTF-16 surrogate pair between deltas.
  return /[\uD800-\uDBFF]$/.test(text) ? text.length - 1 : text.length;
}

export class AgentAnswerRejectedError extends Error {
  constructor(message: string) { super(message); this.name = "AgentAnswerRejectedError"; }
}

type TextPart = Extract<LanguageModelV4StreamPart, { type: "text-start" | "text-delta" | "text-end" }>;

export interface AnswerBoundaryOptions {
  /** Called once, right before the first visible answer text is released. */
  onDelivered?: () => void | Promise<void>;
  /** Per provider call: raw text (incl. hidden) and part-count fault budget. */
  maxStreamTextChars?: number;
  maxStreamParts?: number;
  /** Max held (unreleased) protocol tail. */
  maxHeldChars?: number;
}

/**
 * Answer boundary (`LanguageModelV4` middleware): strips inline thinking, holds possible
 * protocol markers across deltas, rejects leaked internal protocol, drops narration that
 * precedes a tool call, and bounds faulty streams.
 */
export function agentAnswerBoundaryMiddleware(options: AnswerBoundaryOptions = {}): LanguageModelV4Middleware {
  const maxText = options.maxStreamTextChars ?? 1_048_576;
  const maxParts = options.maxStreamParts ?? 131_072;
  const maxHeld = options.maxHeldChars ?? 4_096;
  let deliveryMarked = false;
  return {
    specificationVersion: "v4",
    wrapStream: async ({ doStream }) => {
      const result = await doStream();
      const stripThinking = createInlineThinkingFilter();
      let held: TextPart[] = [];
      let pending = "";
      let length = 0;
      let partCount = 0;
      let hasTools = false;
      let blocked = false;
      const openText = new Set<string>();
      type Output = TransformStreamDefaultController<LanguageModelV4StreamPart>;
      const discard = (output: Output) => {
        held = []; pending = "";
        for (const id of openText) output.enqueue({ type: "text-end", id });
        openText.clear();
      };
      const reject = (output: Output, message: string) => {
        blocked = true;
        discard(output);
        output.enqueue({ type: "error", error: new AgentAnswerRejectedError(message) });
      };
      const emit = async (count: number, output: Output) => {
        let consumed = 0;
        for (const part of held) {
          if (part.type === "text-delta") {
            if (!count) break;
            const delta = part.delta.slice(0, count);
            if (delta.trim() && !deliveryMarked) { deliveryMarked = true; await options.onDelivered?.(); }
            output.enqueue({ ...part, delta });
            pending = pending.slice(delta.length);
            count -= delta.length;
            if (delta.length < part.delta.length) {
              held[consumed] = { ...part, delta: part.delta.slice(delta.length) };
              break;
            }
          } else {
            if (part.type === "text-start") openText.add(part.id);
            else openText.delete(part.id);
            output.enqueue(part);
          }
          consumed++;
        }
        held = held.slice(consumed);
      };
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
          async transform(part, output) {
            if (part.type === "text-delta" || part.type === "reasoning-delta") length += part.delta.length;
            if (++partCount > maxParts || length > maxText) {
              if (!blocked) reject(output, "Agent answer exceeds stream limit");
              output.terminate();
              return;
            }
            if (blocked && part.type !== "finish") return;
            // Text sent before a tool call cannot be retracted; drop held narration once a tool starts.
            if (part.type === "tool-call" || part.type === "tool-input-start") { hasTools = true; discard(output); }
            if (part.type === "text-start" || part.type === "text-delta" || part.type === "text-end") {
              if (hasTools) return;
              if (part.type === "text-delta") {
                const delta = stripThinking(part.delta);
                if (!delta) return;
                part = { ...part, delta };
                pending += delta;
              }
              held.push(part);
              if (INTERNAL_ANSWER_MARKERS.test(pending)) { reject(output, "Agent answer contains internal protocol"); return; }
              await emit(safeAnswerTextLength(pending), output);
              if (pending.length > maxHeld || held.length > maxHeld) reject(output, "Agent answer exceeds protocol tail limit");
              return;
            }
            if (part.type === "error") { blocked = true; discard(output); }
            if (part.type === "finish") {
              // Release a held tail only on a clean stop; a truncated/failed call never flushes a possible marker prefix.
              if (!blocked && !hasTools && part.finishReason.unified === "stop") await emit(pending.length, output);
              discard(output);
              output.enqueue(blocked ? { ...part, finishReason: { unified: "error", raw: "answer_rejected" } } : part);
              return;
            }
            output.enqueue(part);
          },
          // Keep text already delivered on interruption, drop unresolved prefixes.
          flush(output) { discard(output); },
        })),
      };
    },
  };
}
