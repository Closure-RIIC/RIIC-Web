import { entrypoint } from "@langchain/langgraph";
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

export function waitingForApproval(step?: { toolResults: { output: unknown }[] }) {
  return step?.toolResults.some(({ output }) => !!output && typeof output === "object"
    && "confirmationRequired" in output && output.confirmationRequired === true) ?? false;
}

type Step = { failed:boolean; pending:boolean; calls:number };
const decide = entrypoint({name:"agent-step-policy"},async ({steps,tools}:{steps:Step[];tools:string[]}) => {
  const last = steps.at(-1);
  if (last?.pending || (last?.failed && steps.at(-2)?.failed)) return {tools:[],final:true};
  return {tools,final:false};
});

export function adaptiveSteps(active: () => {activeTools:string[]}): PrepareStepFunction<ToolSet> {
  return async ({steps,initialMessages,responseMessages,stepNumber}) => {
    const {activeTools} = active();
    if (stepNumber === 0) return {activeTools};
    const facts = steps.map(step => ({
      calls:step.toolCalls.length,
      failed:step.content.some(p=>p.type === "tool-error") || step.toolResults.some(({output}) =>
        !!output && typeof output === "object" && "error" in output),
      pending: waitingForApproval(step),
    }));
    const decision = await decide.invoke({steps:facts,tools:activeTools});
    const isolated = stepNumber > 1 || facts.some(f => f.calls > 1);
    return {
      activeTools:decision.tools,
      ...(decision.final ? {toolChoice:"none" as const} : {}),
      ...(isolated ? {messages:planningMessages(initialMessages,responseMessages)} : {}),
    };
  };
}
