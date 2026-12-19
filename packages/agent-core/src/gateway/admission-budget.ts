import type { ModelMessage, ToolSet } from "ai";
import { convertToLanguageModelPrompt, prepareTools } from "ai/internal";
import type { Planner } from "../runtime/planner.ts";
import { modelCallBudget } from "../billing-guard/model-budget.ts";
import { AGENT_MIN_OUTPUT_TOKENS } from "./execution-limits.ts";

// Use the SDK's representation of active schemas and inline files. No model
// or tool is invoked here. The guarded model rechecks every actual SDK step.
export async function minimumReplyBudget(input: {
  selection: Parameters<typeof modelCallBudget>[0];
  system: string;
  messages: ModelMessage[];
  tools: ToolSet;
  activeTools: () => string[];
  planner?: Planner;
}) {
  const first = input.planner
    ? await (await import("../runtime/planner.ts")).initialPlanningPrompt(input.system, input.messages, input.planner)
    : { system: input.system, messages: input.messages, activeTools: input.activeTools() };
  const selected = Object.fromEntries(Object.entries(input.tools).filter(([name]) => first.activeTools.includes(name)));
  const [prompt, tools] = await Promise.all([
    convertToLanguageModelPrompt({
      prompt: { instructions: first.system, messages: first.messages }, supportedUrls: {},
      download: async files => {
        if (files.length) throw new Error("Remote attachments are not allowed");
        return [];
      },
    }),
    prepareTools({ tools: selected }),
  ]);
  return modelCallBudget(input.selection, { prompt, tools, maxOutputTokens: AGENT_MIN_OUTPUT_TOKENS });
}
