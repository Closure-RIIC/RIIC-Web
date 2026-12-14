import { wrapLanguageModel } from "ai";
import type { LanguageModelV4, LanguageModelV4Middleware, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { AGENT_INTERRUPTED_ERROR, isTimeoutError } from "../errors.ts";

export interface AgentModelTimeouts { firstChunkMs: number; chunkMs: number; totalMs: number }
export const AGENT_STREAM_TIMEOUT: AgentModelTimeouts = { firstChunkMs: 60_000, chunkMs: 60_000, totalMs: 10 * 60_000 };

/**
 * Per provider stream (not per SDK step, which also includes tool execution):
 * first-chunk and inter-chunk idle timeouts. Keepalives/metadata do not reset the timer.
 * The whole-turn total is enforced by `streamText({ timeout })` in the runtime.
 */
export function agentModelTimeoutMiddleware(timeout: Pick<AgentModelTimeouts, "firstChunkMs" | "chunkMs"> = AGENT_STREAM_TIMEOUT): LanguageModelV4Middleware {
  return {
    specificationVersion: "v4",
    wrapStream: async ({ model, params }) => {
      const controller = new AbortController();
      const signal = params.abortSignal ? AbortSignal.any([params.abortSignal, controller.signal]) : controller.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clear = () => { clearTimeout(timer); signal.removeEventListener("abort", clear); };
      const arm = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(new DOMException("Model response timed out", "TimeoutError")), ms);
      };
      signal.addEventListener("abort", clear, { once: true });
      arm(timeout.firstChunkMs);
      try {
        const response = await model.doStream({ ...params, abortSignal: signal });
        const reader = response.stream.getReader();
        let terminal = false;
        let progressed = false;
        const streamError = (error: unknown) => progressed && !isTimeoutError(error) ? new Error(AGENT_INTERRUPTED_ERROR, { cause: error }) : error;
        return {
          ...response,
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            async pull(output) {
              try {
                const { value, done } = await reader.read();
                if (done) {
                  clear();
                  if (!terminal && !signal.aborted) output.enqueue({ type: "error", error: new Error(AGENT_INTERRUPTED_ERROR) });
                  output.close();
                  return;
                }
                if (value.type === "finish" || value.type === "error") { terminal = true; clear(); }
                else if (((value.type === "text-delta" || value.type === "reasoning-delta" || value.type === "tool-input-delta") && value.delta.length > 0) || value.type === "tool-call") {
                  progressed = true;
                  arm(timeout.chunkMs);
                }
                output.enqueue(value.type === "error" ? { ...value, error: streamError(value.error) } : value);
              } catch (error) {
                clear();
                output.enqueue({ type: "error", error: streamError(signal.aborted && isTimeoutError(signal.reason) ? signal.reason : error) });
                output.close();
              }
            },
            cancel(reason) { clear(); controller.abort(reason); return reader.cancel(reason); },
          }),
        };
      } catch (error) { clear(); throw error; }
    },
  };
}

export function withAgentModelTimeout(model: LanguageModelV4, timeout?: Pick<AgentModelTimeouts, "firstChunkMs" | "chunkMs">) {
  return wrapLanguageModel({ model, middleware: agentModelTimeoutMiddleware(timeout) });
}
