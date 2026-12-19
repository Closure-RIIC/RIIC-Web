import type { ModelMessage, PrepareStepFunction, ToolSet } from "ai";

export { compactHistory, rollingSummary } from "../memory/history.ts";

// Never carry intermediate assistant drafts or reasoning into a planning step.
// Preserve tool call/result pairs and all provider metadata on those calls.
export function planningMessages(initial: ModelMessage[], responses: ModelMessage[]) {
  const history = [...initial];
  for (const message of responses) {
    if (message.role !== "assistant") { history.push(message); continue; }
    if (typeof message.content === "string") continue;
    const calls = message.content.filter(part => part.type === "tool-call");
    if (calls.length) history.push({...message,content:calls});
  }
  return history;
}

export function finalPlanSystem(system: string, limited: boolean) {
  return system + "\n请仅根据已核实的依据交付最终答复。未核实处明确说明，不能补造工具结果。" +
    (limited ? "规划已触发上限，简述已完成步骤和未完成项。" : "");
}

export function waitingForApproval(step?: { content?: { type: string }[]; toolResults: { output: unknown }[] }) {
  if (step?.content?.some(part => part.type === "tool-approval-request")) return true;
  return step?.toolResults.some(({ output }) => !!output && typeof output === "object"
    && "confirmationRequired" in output && output.confirmationRequired === true) ?? false;
}

// The regular chat path needs only the last two outcomes. Durable planning
// and its independent loop live in planner.ts.
export function adaptiveSteps(
  prepare: (options: { allowTools: boolean }) => { activeTools: string[] },
): PrepareStepFunction<ToolSet> {
  return ({ steps, initialMessages, responseMessages, stepNumber }) => {
    const consecutiveErrors = steps.length >= 2 && steps.slice(-2).every(step =>
      step.content.some(part => part.type === "tool-error") || step.toolResults.some(({ output }) =>
        !!output && typeof output === "object" && "error" in output));
    const final = waitingForApproval(steps.at(-1)) || consecutiveErrors;
    const { activeTools } = prepare({ allowTools: !final });
    const isolated = stepNumber > 1 || steps.some(step => step.toolCalls.length > 1);
    return {
      activeTools: final ? [] : activeTools,
      ...(final ? { toolChoice: "none" as const } : {}),
      ...(isolated ? { messages: planningMessages(initialMessages, responseMessages) } : {}),
    };
  };
}
