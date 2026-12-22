import {
  budgetPoints as coreBudgetPoints,
  defaultRatePolicy as coreDefaultRatePolicy,
  fitModelCallBudget as coreFitModelCallBudget,
  SUPPLEMENTAL_MODEL_ID,
  SUPPLEMENTAL_MODEL_PROVIDER,
  type ModelCallBudget as CoreModelCallBudget,
  type ModelRoute,
  type RatePolicy,
} from "@riic/agent-core/billing-guard/rate-policy";
import { AGENT_MAX_MODEL_STEPS, AGENT_MAX_OUTPUT_TOKENS } from "../agent/execution-limits.ts";

export {
  type LongContextRate,
  type ModelRate,
  type RatePolicy,
  type MeasuredUsage,
  type ModelRoute,
  SUPPLEMENTAL_MODEL_PROVIDER,
  SUPPLEMENTAL_MODEL_ID,
  supplementalModelRate,
  createRatePolicyDraft,
  parseRatePolicy,
  findModelRate,
  validateMeasuredUsage,
  priceModelCall,
  tokenPoints,
  modelBudgetRoutes,
} from "@riic/agent-core/billing-guard/rate-policy";

// Temporary compatibility re-exports until Branch 4 removes legacy callers.
export { AGENT_MAX_OUTPUT_TOKENS, AGENT_MAX_MODEL_STEPS };
export const MAX_MODEL_TEXT_BYTES = 512_000;
export const IMAGE_ATTACHMENT_TOKEN_BUDGET = 8_192;
export const OFFICIAL_DEEPSEEK_PROVIDER = SUPPLEMENTAL_MODEL_PROVIDER;
export const OFFICIAL_DEEPSEEK_MODEL = SUPPLEMENTAL_MODEL_ID;
export type ModelCallBudget = Omit<CoreModelCallBudget, "provider" | "model"> & { provider?: string; model?: string };

export function defaultRatePolicy(markup = "1.2"): RatePolicy {
  return coreDefaultRatePolicy(markup);
}

export function estimateModelCallBudget(params: {
  prompt: Array<{ role?: string; content: unknown }>;
  tools?: unknown;
  maxOutputTokens?: number;
}): { inputTokens: number; maxOutputTokens: number } {
  let imageCount = 0;
  const prompt = params.prompt.map(message => ({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map(part => {
          if (part && typeof part === "object" && (part as { type?: unknown }).type === "file"
            && typeof (part as { mediaType?: unknown }).mediaType === "string"
            && (part as { mediaType: string }).mediaType.startsWith("image/") && "data" in part) {
            imageCount++;
            return { type: "file", mediaType: (part as { mediaType: string }).mediaType, image: "reserved-separately" };
          }
          return part;
        })
      : message.content,
  }));
  const textBytes = Buffer.byteLength(JSON.stringify({ prompt, tools: params.tools }));
  if (textBytes > MAX_MODEL_TEXT_BYTES) throw new Error("Model request exceeds budget limits");
  const maxOutputTokens = params.maxOutputTokens ?? AGENT_MAX_OUTPUT_TOKENS;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > AGENT_MAX_OUTPUT_TOKENS) {
    throw new Error("Model request exceeds budget limits");
  }
  return {
    inputTokens: textBytes + 8_192 + imageCount * IMAGE_ATTACHMENT_TOKEN_BUDGET,
    maxOutputTokens,
  };
}

function toCoreBudget(policy: RatePolicy, budget: ModelCallBudget): CoreModelCallBudget {
  if (typeof budget.provider === "string" && typeof budget.model === "string") {
    return budget as CoreModelCallBudget;
  }
  const routes: ModelRoute[] = policy.models.slice(0, 4).map(row => ({ provider: row.provider, model: row.model }));
  return { ...budget, provider: routes[0].provider, model: routes[0].model, routes };
}

export function budgetPoints(policy: RatePolicy, budget: ModelCallBudget): number;
export function budgetPoints(policy: RatePolicy, serializedBytes: number, maxOutputTokens: number): number;
export function budgetPoints(policy: RatePolicy, request: number | ModelCallBudget, legacyMaxOutputTokens?: number): number {
  if (typeof request === "number") return coreBudgetPoints(policy, request, legacyMaxOutputTokens!);
  return coreBudgetPoints(policy, toCoreBudget(policy, request));
}

export function fitModelCallBudget(policy: RatePolicy, request: ModelCallBudget, availablePoints: number) {
  return coreFitModelCallBudget(policy, toCoreBudget(policy, request), availablePoints);
}
