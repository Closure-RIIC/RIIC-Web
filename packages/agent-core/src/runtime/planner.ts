import { entrypoint } from "@langchain/langgraph";
import { stepCountIs, streamText, type ModelMessage, type ToolSet } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { planningMessages } from "./steps.ts";

export type Evidence = { toolName: string; toolCallId: string; input: unknown; output: unknown };
export type PlanOutcome = "ready" | "waiting" | "errors" | "limit";
export type PlanStep = { responses: ModelMessage[]; evidence: Evidence[]; failed: boolean };
export type Planner = {
  activeTools: () => string[];
  publish: (item: Evidence, completed: string[]) => Promise<unknown>;
  visible: (name: string) => boolean;
};

function pending(value: unknown): boolean {
  return !!value && typeof value === "object" && "confirmationRequired" in value && value.confirmationRequired === true;
}

/** Each invocation owns its history and failure counter. Only validated tool
 * results cross the boundary. User decisions are durable external interrupts. */
export function planLoop(input: {
  initial: ModelMessage[];
  signal: AbortSignal;
  deadline: number;
  maxRounds: number;
  next: (messages: ModelMessage[], remaining: number, round: number) => Promise<PlanStep>;
  publish: (item: Evidence, completed: string[]) => Promise<unknown>;
}) {
  const graph = entrypoint({ name: "isolated-planner" }, async (initial: ModelMessage[]) => {
    let messages = [...initial];
    let failures = 0;
    const completed: string[] = [];
    const stop = (status: PlanOutcome, steps: number) => ({ status, steps, messages, completed });
    for (let round = 1; round <= input.maxRounds; round++) {
      input.signal.throwIfAborted();
      const remaining = Math.floor(input.deadline - performance.now());
      if (remaining <= 0) throw new DOMException("Planning timed out", "TimeoutError");
      const step = await input.next(messages, remaining, round);
      input.signal.throwIfAborted();
      if (performance.now() >= input.deadline) throw new DOMException("Planning timed out", "TimeoutError");
      // Never pass generated thoughts, draft answers or system messages to the
      // parent. The model can only learn from complete tool exchanges.
      messages = planningMessages(messages, step.responses.filter(m => m.role === "assistant" || m.role === "tool"));
      for (const item of step.evidence) {
        const result = await input.publish(item, [...completed]);
        if (pending(result)) return stop("waiting", round);
        if (item.output && typeof item.output === "object" && !("error" in item.output)) completed.push(item.toolName);
      }
      failures = step.failed ? failures + 1 : 0;
      if (failures >= 2) return stop("errors", round);
      if (!step.failed && !step.evidence.length) return stop("ready", round);
    }
    return stop("limit", input.maxRounds);
  });
  return graph.invoke(input.initial, { signal: input.signal });
}

const instructions = [
  "本轮在独立规划流程中收集依据。按需并行调用只读工具，不输出给用户的草稿。",
  "需要用户选择方案时仅调用 request_plan_choice，排班仅调用一次 solve_schedule 生成确认卡。",
  "已有足够依据时结束工具调用，最终答复由下一步根据工具返回生成。",
].join("\n");

export async function runIsolatedPlan(input: {
  model: LanguageModelV4; system: string; messages: ModelMessage[]; tools: ToolSet;
  signal: AbortSignal; deadline: number; planner: Planner;
  emit: (evidence: Evidence) => Promise<void>;
}) {
  const { model, tools, signal, planner } = input;
  const seen = new Set<string>();
  return planLoop({
    initial: input.messages, signal, deadline: input.deadline, maxRounds: 6,
    async next(messages, remaining) {
      const result = streamText({
        model, messages, tools, activeTools: planner.activeTools(),
        system: input.system + "\n" + instructions,
        maxOutputTokens: 2048, abortSignal: signal, maxRetries: 0, timeout: { totalMs: remaining },
        stopWhen: stepCountIs(1), onError: () => {},
      });
      for await (const part of result.fullStream) {
        if (part.type === "error") throw part.error;
        if (part.type === "abort") throw signal.reason ?? new DOMException("Planning timed out", "TimeoutError");
      }
      const [step] = await result.steps;
      if (!step) throw new Error("Missing planning step");
      const evidence = step.toolResults.map(({ toolName, toolCallId, input, output }) =>
        ({ toolName, toolCallId, input, output }));
      const failed = step.content.some(p => p.type === "tool-error") ||
        evidence.some(({ output }) => !!output && typeof output === "object" && "error" in output);
      return { responses: step.response.messages, evidence, failed };
    },
    async publish(item, completed) {
      const output = await planner.publish(item, completed);
      if (planner.visible(item.toolName) && !seen.has(item.toolCallId)) {
        seen.add(item.toolCallId);
        await input.emit({ ...item, output });
      }
      return output;
    },
  });
}
