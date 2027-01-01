import "@tanstack/react-start/server-only";

import { eq } from "drizzle-orm";
import { getDatabase } from "@riic/platform-server/db";
import { siteSetting } from "@riic/platform-server/db/schema";
import {
  defaultMcpApiPolicy,
  normalizeStoredMcpPolicy,
  validateMcpApiPolicy,
  type McpApiPolicy,
} from "../../mcp-policy.ts";

export const MCP_POLICY_SETTING_KEY = "mcp.api.policy";
const POLICY_CACHE_TTL_MS = 5_000;
const POLICY_ERROR_BACKOFF_MS = 2_000;

export interface LoadedMcpPolicy {
  policy: McpApiPolicy;
  source: "database" | "default";
  updatedAt: string | null;
}

type StoredPolicyRow = {
  value: unknown;
  updatedAt: Date;
};

const cacheState = globalThis as typeof globalThis & {
  __aicMcpPolicyCache?: { loaded: LoadedMcpPolicy; expiresAt: number } | null;
  __aicMcpPolicyLastKnown?: LoadedMcpPolicy | null;
};

export function invalidateMcpPolicyCache(): void {
  cacheState.__aicMcpPolicyCache = null;
}

/** Test helper to clear both hot TTL cache and last-known-good fallback policy. */
export function resetMcpPolicyCacheState(): void {
  cacheState.__aicMcpPolicyCache = null;
  cacheState.__aicMcpPolicyLastKnown = null;
}

async function defaultLoadPolicyRow(): Promise<StoredPolicyRow | null> {
  const [row] = await getDatabase()
    .select({ value: siteSetting.value, updatedAt: siteSetting.updatedAt })
    .from(siteSetting)
    .where(eq(siteSetting.key, MCP_POLICY_SETTING_KEY))
    .limit(1);
  return row ?? null;
}

export async function getMcpApiPolicy(options: {
  forceRefresh?: boolean;
  loadRow?: () => Promise<StoredPolicyRow | null>;
  env?: Record<string, string | undefined>;
} = {}): Promise<LoadedMcpPolicy> {
  const env = options.env ?? process.env;
  const now = Date.now();
  if (!options.forceRefresh && cacheState.__aicMcpPolicyCache && cacheState.__aicMcpPolicyCache.expiresAt > now) {
    return cacheState.__aicMcpPolicyCache.loaded;
  }
  if (!options.loadRow && !env.DATABASE_URL?.trim()) {
    return { policy: defaultMcpApiPolicy(env), source: "default", updatedAt: null };
  }
  try {
    const row = await (options.loadRow ?? defaultLoadPolicyRow)();
    const loaded: LoadedMcpPolicy = row
      ? {
          policy: normalizeStoredMcpPolicy(row.value, env),
          source: "database",
          updatedAt: row.updatedAt.toISOString(),
        }
      : {
          policy: defaultMcpApiPolicy(env),
          source: "default",
          updatedAt: null,
        };
    cacheState.__aicMcpPolicyCache = { loaded, expiresAt: now + POLICY_CACHE_TTL_MS };
    cacheState.__aicMcpPolicyLastKnown = loaded;
    return loaded;
  } catch {
    // Fail-safe on DB outage: retain the last known valid policy (never reverting disabled/repriced
    // settings back to public defaults); if none has been loaded yet, fail closed to "disabled".
    const fallback: LoadedMcpPolicy = cacheState.__aicMcpPolicyLastKnown ?? {
      policy: { ...defaultMcpApiPolicy(env), accessMode: "disabled" },
      source: "default",
      updatedAt: null,
    };
    cacheState.__aicMcpPolicyCache = { loaded: fallback, expiresAt: now + POLICY_ERROR_BACKOFF_MS };
    return fallback;
  }
}

export async function saveMcpApiPolicy(input: unknown): Promise<LoadedMcpPolicy> {
  const policy = validateMcpApiPolicy(input);
  const now = new Date();
  const [row] = await getDatabase()
    .insert(siteSetting)
    .values({ key: MCP_POLICY_SETTING_KEY, value: policy, updatedAt: now })
    .onConflictDoUpdate({
      target: siteSetting.key,
      set: { value: policy, updatedAt: now },
    })
    .returning({ updatedAt: siteSetting.updatedAt });
  const loaded: LoadedMcpPolicy = {
    policy,
    source: "database",
    updatedAt: (row?.updatedAt ?? now).toISOString(),
  };
  cacheState.__aicMcpPolicyCache = { loaded, expiresAt: Date.now() + POLICY_CACHE_TTL_MS };
  cacheState.__aicMcpPolicyLastKnown = loaded;
  return loaded;
}
