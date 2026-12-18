import type { LanguageModelV4Usage } from "@ai-sdk/provider";
import { validateMeasuredUsage, type MeasuredUsage } from "./rate-policy.ts";
import { sumAgentCacheWriteTokens } from "./pricing.ts";

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function optionalCount(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!tokenCount(value)) throw new Error("Invalid cache write token usage");
  return value;
}

// The SDK may not yet expose the gateway's Chat-compatible write counter.
// Missing upstream data stays unknown; only an explicitly measured zero is zero.
export function readRuntimeCacheWriteTokens(usage: unknown): number | undefined {
  const source = record(usage);
  if (!source) throw new Error("Invalid model token usage");
  const input = record(source.inputTokens);
  if (source.inputTokens !== undefined && !input) throw new Error("Invalid model input usage");
  const sdkWrite = optionalCount(input?.cacheWrite);
  const raw = record(source.raw);
  if (source.raw !== undefined && source.raw !== null && !raw) throw new Error("Invalid raw token usage");
  let write = sdkWrite;
  for (const field of ["prompt_tokens_details", "input_tokens_details"]) {
    if (raw?.[field] == null) continue;
    const details = record(raw[field]);
    if (!details) throw new Error("Invalid raw input token details");
    const count = optionalCount(details.cache_write_tokens);
    if (write !== undefined && count !== undefined && write !== count) throw new Error("Conflicting cache write token usage");
    write ??= count;
    // Only the default 30-minute write price is supported. Do not flatten a
    // longer TTL into it if a future gateway/SDK preserves the upstream details.
    const ttlValue = details.cache_write_tokens_details;
    if (ttlValue !== undefined) {
      const ttl = record(ttlValue);
      if (!ttl) throw new Error("Invalid cache write TTL usage");
      for (const [name, count] of Object.entries(ttl)) {
        if (!tokenCount(count)) throw new Error("Invalid cache write TTL usage");
        if (name !== "ttl_30m_tokens" && count !== 0) throw new Error("Unsupported cache write TTL usage");
        if (name === "ttl_30m_tokens" && (write === undefined || count !== write)) throw new Error("Conflicting cache write TTL usage");
      }
    }
  }
  return write;
}

// Magpie may keep either Chat or Responses detail names. These counters
// describe part of total input, so never add them to each other or to the bill.
export function readRuntimeImageTokens(usage: unknown): number | undefined {
  const raw = record(record(usage)?.raw);
  let measured: number | undefined;
  for (const field of ["prompt_tokens_details", "input_tokens_details"]) {
    const value = record(raw?.[field])?.image_tokens;
    if (value == null) continue;
    if (!tokenCount(value)) throw new Error("Invalid image token usage");
    if (measured !== undefined && measured !== value) throw new Error("Conflicting image token usage");
    measured = value;
  }
  return measured;
}

// The Chat adapter fills missing counters with zero. Inspect the provider
// record before accepting the normalized values, including for direct models.
export function readRuntimeMeasurement(usage: LanguageModelV4Usage, options: {
  direct: boolean; generated: boolean; vision: boolean; responses: boolean;
}): { usage?: MeasuredUsage; error?: string } {
  const inputTokens = usage.inputTokens.total;
  const outputTokens = usage.outputTokens.total;
  if (inputTokens == null || outputTokens == null) return { error: "missing_usage" };
  if (!tokenCount(inputTokens) || !tokenCount(outputTokens) || !inputTokens || (options.generated && !outputTokens)) {
    return { error: "invalid_token_usage" };
  }
  const raw = record(usage.raw);
  const cachedInputTokens = usage.inputTokens.cacheRead ?? 0;
  const reasoningTokens = usage.outputTokens.reasoning;
  let reportedTotalTokens: number | undefined;
  if (raw) {
    // Anthropic direct input excludes cache buckets and may span several
    // iterations. The SDK aggregates those executor counts for us.
    if (options.direct && "input_tokens" in raw && !("prompt_tokens" in raw)) {
      if (!tokenCount(raw.input_tokens) || !tokenCount(raw.output_tokens)) return { error: "invalid_token_usage" };
    } else {
      const input = options.responses ? raw.input_tokens : raw.prompt_tokens;
      const output = options.responses ? raw.output_tokens : raw.completion_tokens;
      if (input !== inputTokens || output !== outputTokens) return { error: "inconsistent_token_usage" };
      const read = record(options.responses ? raw.input_tokens_details : raw.prompt_tokens_details)?.cached_tokens;
      const reasoning = record(options.responses ? raw.output_tokens_details : raw.completion_tokens_details)?.reasoning_tokens;
      if ((read != null && read !== cachedInputTokens) || (reasoning != null && reasoning !== reasoningTokens)) {
        return { error: "inconsistent_token_usage" };
      }
      if (raw.total_tokens != null) {
        if (raw.total_tokens !== inputTokens + outputTokens) return { error: "inconsistent_token_usage" };
        reportedTotalTokens = raw.total_tokens;
      }
    }
  }

  let cacheWriteTokens: number | undefined;
  try {
    cacheWriteTokens = readRuntimeCacheWriteTokens(usage);
    if (options.direct) {
      cacheWriteTokens = sumAgentCacheWriteTokens([{
        inputTokens, inputTokenDetails: { cacheReadTokens: cachedInputTokens, cacheWriteTokens }, raw: usage.raw,
      }]);
    }
  } catch { return { error: "invalid_cache_write_usage" }; }
  let imageTokens: number | undefined;
  if (options.vision) {
    try { imageTokens = readRuntimeImageTokens(usage); }
    catch { return { error: "invalid_image_usage" }; }
  }
  const measured = { inputTokens, outputTokens, cachedInputTokens,
    ...(reportedTotalTokens === undefined ? {} : { reportedTotalTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(imageTokens === undefined ? {} : { imageTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }) };
  try { validateMeasuredUsage(measured); }
  catch { return { error: "invalid_token_usage" }; }
  return { usage: measured };
}

export type GatewayUsageCounts = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
};

// Magpie's ledger stores ordinary input separately. Its cache counters use
// omitempty, so their absence means zero, unlike missing upstream usage.
export function normalizeGatewayUsageCounts(value: unknown): GatewayUsageCounts | undefined {
  const row = record(value);
  if (!row) return undefined;
  const input = row.in;
  const output = row.out;
  const read = row.cache_read === undefined ? 0 : row.cache_read;
  const write = row.cache_write === undefined ? 0 : row.cache_write;
  const write1h = row.cache_write_1h === undefined ? 0 : row.cache_write_1h;
  if (!tokenCount(input) || !tokenCount(output) || !tokenCount(read) || !tokenCount(write) || !tokenCount(write1h) || write1h !== 0) return undefined;
  const total = input + read + write;
  // The application persists token counts in PostgreSQL integer columns.
  if (!Number.isSafeInteger(total) || total > 2_147_483_647 || output > 2_147_483_647) return undefined;
  return { inputTokens: total, outputTokens: output, cachedInputTokens: read, cacheWriteTokens: write };
}
