import type { LanguageModelV4Usage } from "@ai-sdk/provider";

/**
 * Measured token usage of one provider call. `cachedInputTokens` (read) and
 * `cacheWriteTokens` are subsets of `inputTokens`; `reasoningTokens` is a subset of
 * `outputTokens`. Unknown counters stay `undefined` — never coerced to zero.
 */
export interface NormalizedModelUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export class GatewayUsageError extends Error {
  constructor(message: string) { super(message); this.name = "GatewayUsageError"; }
}

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
const MAX_TOKENS = 2_147_483_647;
function count(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_TOKENS) throw new GatewayUsageError(`Invalid ${label} token usage`);
  return value;
}
function agree(a: number | undefined, b: number | undefined, label: string) {
  if (a !== undefined && b !== undefined && a !== b) throw new GatewayUsageError(`Conflicting ${label} token usage`);
  return a ?? b;
}

/**
 * Cache-write tokens from SDK usage, falling back to well-known raw provider fields
 * (OpenAI-compatible `prompt_tokens_details.cache_write_tokens`, Anthropic
 * `cache_creation_input_tokens`). Conflicting sources fail closed.
 */
export function readCacheWriteTokens(usage: LanguageModelV4Usage): number | undefined {
  const raw = record(usage.raw);
  const details = record(raw?.prompt_tokens_details);
  const sdk = count(usage.inputTokens?.cacheWrite, "cache write");
  const openAi = count(details?.cache_write_tokens, "cache write");
  const anthropic = count(raw?.cache_creation_input_tokens, "cache write");
  return agree(agree(sdk, openAi, "cache write"), anthropic, "cache write");
}

/** Returns `undefined` when the provider did not measure input/output totals (call stays unmeasured). */
export function normalizeModelUsage(usage: LanguageModelV4Usage | undefined): NormalizedModelUsage | undefined {
  if (!usage) return undefined;
  const inputTokens = count(usage.inputTokens?.total, "input");
  const outputTokens = count(usage.outputTokens?.total, "output");
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cachedInputTokens = count(usage.inputTokens.cacheRead, "cache read") ?? 0;
  const cacheWriteTokens = readCacheWriteTokens(usage);
  const reasoningTokens = count(usage.outputTokens.reasoning, "reasoning");
  if (cachedInputTokens + (cacheWriteTokens ?? 0) > inputTokens) throw new GatewayUsageError("Cache usage exceeds input usage");
  if (reasoningTokens !== undefined && reasoningTokens > outputTokens) throw new GatewayUsageError("Reasoning usage exceeds output usage");
  return {
    inputTokens, outputTokens, cachedInputTokens,
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}
