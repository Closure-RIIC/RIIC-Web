import "@tanstack/react-start/server-only";

import type { AppErrorCode } from "@riic/arknights-domain/types";
import { areRateLimitsEnabled, PublicApiError } from "@riic/platform-server/api-contract";

type RateEntry = {
  count: number;
  resetAt: number;
};

type BucketStore = {
  entries: Map<string, RateEntry>;
  maxKeys: number;
  lastPrunedAt: number;
};

type McpRateLimitState = {
  buckets: Map<string, BucketStore>;
};

const DEFAULT_USER_BUCKET_MAX_KEYS = 20_000;
const DEFAULT_IP_BUCKET_MAX_KEYS = 10_000;
const PRUNE_INTERVAL_MS = 5_000;
const PRUNE_MIN_SIZE = 256;

const rateGlobal = globalThis as typeof globalThis & { __aicMcpRateLimitState?: McpRateLimitState };

function getRateLimitState(): McpRateLimitState {
  if (!rateGlobal.__aicMcpRateLimitState || !rateGlobal.__aicMcpRateLimitState.buckets) {
    rateGlobal.__aicMcpRateLimitState = { buckets: new Map() };
  }
  return rateGlobal.__aicMcpRateLimitState;
}

function defaultMaxKeysForBucket(bucket: string): number {
  return bucket.includes(":ip") ? DEFAULT_IP_BUCKET_MAX_KEYS : DEFAULT_USER_BUCKET_MAX_KEYS;
}

function getBucketStore(bucket: string, maxKeys?: number): BucketStore {
  const state = getRateLimitState();
  let store = state.buckets.get(bucket);
  if (!store) {
    store = {
      entries: new Map(),
      maxKeys: Math.max(1, maxKeys ?? defaultMaxKeysForBucket(bucket)),
      lastPrunedAt: 0,
    };
    state.buckets.set(bucket, store);
  }
  return store;
}

function pruneBucketStore(store: BucketStore, now: number, force = false): void {
  if (!force && (store.entries.size < PRUNE_MIN_SIZE || now - store.lastPrunedAt < PRUNE_INTERVAL_MS)) {
    return;
  }
  store.lastPrunedAt = now;
  for (const [key, entry] of store.entries) {
    if (entry.resetAt <= now) {
      store.entries.delete(key);
    }
  }
}

/**
 * Isolated per-bucket sharded rate limiter for Open API / MCP (/api/v1/*).
 * - Never shares storage with platform-server's global guardState.rates, so IP floods
 *   against /api/v1/* can never evict login/billing/admin/website rate-limit entries.
 * - Each bucket has its own Map and capacity cap, so mcp:ip floods can never evict
 *   per-user free-tier or per-tool rate-limit counters.
 * - O(1) hot path with periodic throttled pruning instead of per-request O(N) scans.
 */
export function enforceMcpRateLimit(
  bucket: string,
  subject: string,
  limit: number,
  windowMs: number,
  code: AppErrorCode = "AIC-RATE-6001",
  options: { maxKeys?: number; now?: number } = {},
): void {
  if (!areRateLimitsEnabled()) return;
  const now = options.now ?? Date.now();
  const store = getBucketStore(bucket, options.maxKeys);
  pruneBucketStore(store, now, false);

  const current = store.entries.get(subject);
  if (!current || current.resetAt <= now) {
    if (current) {
      store.entries.delete(subject);
    }
    if (store.entries.size >= store.maxKeys) {
      pruneBucketStore(store, now, true);
      while (store.entries.size >= store.maxKeys) {
        const oldestKey = store.entries.keys().next().value;
        if (oldestKey === undefined) break;
        store.entries.delete(oldestKey);
      }
    }
    store.entries.set(subject, { count: 1, resetAt: now + windowMs });
    return;
  }

  if (current.count >= limit) {
    throw new PublicApiError(code, {
      retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
    });
  }
  current.count += 1;
}

/** Non-mutating check whether a subject has already reached the limit in a given bucket. */
export function isMcpRateLimited(
  bucket: string,
  subject: string,
  limit: number,
  options: { now?: number } = {},
): { limited: boolean; retryAfter?: number } {
  if (!areRateLimitsEnabled()) return { limited: false };
  const now = options.now ?? Date.now();
  const store = getRateLimitState().buckets.get(bucket);
  if (!store) return { limited: false };
  const current = store.entries.get(subject);
  if (!current || current.resetAt <= now) return { limited: false };
  if (current.count >= limit) {
    return {
      limited: true,
      retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
    };
  }
  return { limited: false };
}

/** Record one failure/event hit into an isolated bucket without throwing (used for failed-auth throttling). */
export function recordMcpRateLimitHit(
  bucket: string,
  subject: string,
  windowMs: number,
  options: { maxKeys?: number; now?: number } = {},
): number {
  if (!areRateLimitsEnabled()) return 0;
  const now = options.now ?? Date.now();
  const store = getBucketStore(bucket, options.maxKeys);
  pruneBucketStore(store, now, false);

  const current = store.entries.get(subject);
  if (!current || current.resetAt <= now) {
    if (current) store.entries.delete(subject);
    if (store.entries.size >= store.maxKeys) {
      pruneBucketStore(store, now, true);
      while (store.entries.size >= store.maxKeys) {
        const oldestKey = store.entries.keys().next().value;
        if (oldestKey === undefined) break;
        store.entries.delete(oldestKey);
      }
    }
    store.entries.set(subject, { count: 1, resetAt: now + windowMs });
    return 1;
  }
  current.count += 1;
  return current.count;
}

/** Test helper to clear isolated MCP rate-limit buckets. */
export function resetMcpRateLimitState(): void {
  getRateLimitState().buckets.clear();
}

/** Introspection helper for unit tests verifying per-bucket isolation & capacity caps. */
export function getMcpRateLimitBucketSize(bucket: string): number {
  return getRateLimitState().buckets.get(bucket)?.entries.size ?? 0;
}
