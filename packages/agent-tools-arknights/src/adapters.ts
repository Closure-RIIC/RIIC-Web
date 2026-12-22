import { tool, type ToolSet } from "ai";
import type { z } from "zod";
import { definitions } from "./definitions.ts";
import { resultRules } from "./rules.ts";

export type ToolGuard = <T>(name: string, input: unknown, run: () => Promise<T>) => Promise<T | { error: string }>;
type Specs<Inputs> = {
  [Key in keyof Inputs]: { description: string; inputSchema: z.ZodType<Inputs[Key]> };
};
type Handlers<Inputs> = {
  [Key in keyof Inputs]: (input: Inputs[Key]) => Promise<unknown>;
};

function modelResult(name: string, output: unknown, instructions: string) {
  if (!output || typeof output !== "object" || "error" in output) return output;
  if (name !== "preview_solve_defaults") return { ...output, instructions };
  // Keep protocol enums in the tool result but report the actual room labels
  // to the model. Layout 243 means two trading posts, not two factories.
  const { layoutPreset, layoutSummary, layoutSource, boxSourceNote, rotationNote,
    fiammettaEnable, scenarioNote, factoryProducts, tradingProducts, note } = output as Record<string, unknown>;
  return { layoutPreset, layoutSummary, layoutSource, boxSourceNote, rotationNote,
    fiammettaEnable, scenarioNote, factoryProducts, tradingProducts, note, instructions };
}

// The host supplies TS functions and account access. SDK tool contracts and
// the projection sent to the model stay identical across adapters.
function bind<S extends Record<string, unknown>>(specs: Specs<S>) {
  return (guard: ToolGuard, handlers: Handlers<S>) => {
    const tools: ToolSet = {};
    for (const name in specs) {
      const execute = handlers[name];
      tools[name] = tool({
        ...specs[name],
        execute: async input => guard(name, input, () => execute(input)),
      });
      const instructions = resultRules[name];
      if (instructions) {
        // Preserve the original response guidance without sending it on unrelated
        // turns or storing it in UI tool cards and conversation history.
        tools[name].toModelOutput = ({ output }: { output: unknown }) => ({
          type: "text",
          value: JSON.stringify(modelResult(name, output, instructions)),
        });
      }
    }
    return tools;
  };
}

const d = definitions;
export const lookupTools = bind({
  resolve_operator: d.resolve_operator,
  query_skills: d.query_skills,
  load_agent_skill: d.load_agent_skill,
});
export const knowledgeTools = bind({ kb_route: d.kb_route, kb_read: d.kb_read });
export const gachaTools = bind({
  get_gacha_summary: d.get_gacha_summary,
  query_gacha_records: d.query_gacha_records,
});

export const calculatorTools = (
  environments: Parameters<typeof d.calculate_mastery>[0],
  tags: Parameters<typeof d.calculate_recruitment>[0],
) => bind({
  calculate_training: d.calculate_training,
  calculate_mastery: d.calculate_mastery(environments),
  calculate_recruitment: d.calculate_recruitment(tags),
});

export const healthTools = <R extends z.ZodType, D extends z.ZodType>(day: R, demand: D) => bind({
  diagnose_account: d.diagnose_account,
  analyze_stock_and_training: d.analyze_stock_and_training,
  analyze_daily_production: d.analyze_daily_production(day),
  diagnose_account_health: d.diagnose_account_health(day, demand),
});

export type AccountDiagnosis = (input: z.output<typeof d.diagnose_account.inputSchema>) => Promise<unknown>;

export function scheduleTools(artifactId: RegExp) {
  const build = bind({
    preview_solve_defaults: d.preview_solve_defaults,
    read_schedule: d.read_schedule(artifactId),
    solve_schedule: d.solve_schedule,
  });
  return (guard: ToolGuard, handlers: Parameters<typeof build>[1]) => {
    const tools = build(guard, handlers);
    tools.solve_schedule.toModelOutput = ({ output }: { output: unknown }) => {
      const projection = { ...(output as Record<string, unknown>) };
      delete projection.workbenchSession;
      return { type: "text" as const, value: JSON.stringify(projection) };
    };
    return tools;
  };
}
