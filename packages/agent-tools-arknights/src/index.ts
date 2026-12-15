import { createAccountHealthToolset } from "./account-health.ts";
import { createCalculatorsToolset } from "./calculators.ts";
import { createCoreLookupToolset } from "./core-lookup.ts";
import { createKnowledgeRagToolset } from "./knowledge-rag.ts";
import { createScheduleWorkflowToolset } from "./schedule-workflow.ts";
import type { ArknightsToolDependencies, ArknightsToolName, ArknightsToolsetDefinition, ToolsetId } from "./types.ts";

/** The 15 deterministic Arknights tools, grouped as in contracts §5.1. */
export const ARKNIGHTS_TOOLSET_TOOLS = {
  "core-lookup": ["query_skills", "resolve_operator", "read_schedule"],
  "knowledge-rag": ["kb_route", "kb_read", "load_agent_skill"],
  calculators: ["calculate_mastery", "calculate_training", "calculate_recruitment"],
  "account-health": ["diagnose_account", "analyze_stock_and_training", "analyze_daily_production", "diagnose_account_health"],
  "schedule-workflow": ["preview_solve_defaults", "solve_schedule"],
} as const satisfies Record<ToolsetId, readonly ArknightsToolName[]>;

/**
 * Builds the five Arknights `ToolsetDefinition`s, ready to register in `@riic/agent-core`'s `ToolsetRegistry`.
 * `deps` carries every host capability (Skland, workspace, solver, artifact store, knowledge, billing, calculators).
 */
export function createArknightsToolsets(deps: ArknightsToolDependencies): ArknightsToolsetDefinition[] {
  return [
    createCoreLookupToolset(deps),
    createKnowledgeRagToolset(deps),
    createCalculatorsToolset(deps),
    createAccountHealthToolset(deps),
    createScheduleWorkflowToolset(deps),
  ];
}

export { createCoreLookupToolset, createCoreLookupTools } from "./core-lookup.ts";
export { createKnowledgeRagToolset, createKnowledgeRagTools, readKnowledgeDoc, searchKnowledgeBase } from "./knowledge-rag.ts";
export { createCalculatorsToolset, createCalculatorTools } from "./calculators.ts";
export { createAccountHealthToolset, createAccountHealthTools } from "./account-health.ts";
export {
  createScheduleWorkflowToolset, createScheduleWorkflowTools, createSolveScheduleConfirmationSpec, isScheduleConfirmationRequired,
  scheduleConfirmationDecisionSchema,
  scheduleConfirmationPatchSchema, SCHEDULE_CONFIRMATION_REQUIRED, type ScheduleConfirmationRequired,
} from "./schedule-workflow.ts";
export {
  AGENT_PLAN_ID, AGENT_PLAN_REFERENCE_LIMIT, AgentScheduleContext, agentPlanReferences, parsePlanReferences, scheduleContextPrompt,
  scheduleGoldBalance, verifiedScheduleSummary,
} from "./schedule-context.ts";
export { healthDemandSchema, reportDaySchema } from "./health-bundle.ts";
export * from "./types.ts";
