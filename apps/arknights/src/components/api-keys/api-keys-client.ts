import { useEffect, useState } from "react";
import type { McpAccessMode, McpToolCategory, McpToolName } from "@/mcp-policy";

export interface UserMcpApiKeyItem {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  status: "active" | "revoked";
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface UserMcpApiKeysAccess {
  accessMode: McpAccessMode;
  visible: boolean;
  signedIn: boolean;
  emailVerified: boolean;
  canManage: boolean;
  maxActiveKeys: number;
  wallet: {
    paidPoints: number;
    monthlyPoints: number;
    monthlyExpiresAt: string | null;
    totalPoints: number;
    reservedPoints: number;
  } | null;
  tools: Array<{
    name: McpToolName;
    titleZh: string;
    titleEn: string;
    category: McpToolCategory;
    points: number;
    maxConcurrentPerUser: number;
    rateLimitCount: number;
    rateLimitWindowSeconds: number;
  }>;
}

export interface UserMcpApiKeysList {
  keys: UserMcpApiKeyItem[];
  activeCount: number;
  maxActiveKeys: number;
}

export interface CreatedUserMcpApiKey {
  apiKey: string;
  key: UserMcpApiKeyItem;
}

export type ApiUsageRange = "today" | "yesterday" | "7d" | "30d" | "this_month" | "last_month" | "custom";
export type ApiUsageGranularity = "hour" | "day";

export interface ApiUsageSeriesMeta {
  id: string;
  label: string;
  subLabel?: string | null;
}

export interface ApiUsageToolBreakdown {
  toolName: string;
  titleZh: string;
  titleEn: string;
  calls: number;
  paidCalls: number;
  freeCalls: number;
  points: number;
}

export interface ApiUsageKeyBreakdown {
  keyId: string;
  name: string;
  keyPrefix: string | null;
  deleted: boolean;
  calls: number;
  paidCalls: number;
  freeCalls: number;
  points: number;
}

export interface UserMcpApiUsage {
  range: ApiUsageRange;
  granularity: ApiUsageGranularity;
  startDate: string;
  endDate: string;
  from: string;
  to: string;
  toolFilter: string;
  keyFilter: string;
  wallet: {
    paidPoints: number;
    monthlyPoints: number;
    monthlyExpiresAt: string | null;
    totalPoints: number;
    reservedPoints: number;
  };
  lifetime: {
    totalPoints: number;
    totalCalls: number;
    paidCalls: number;
    freeCalls: number;
  };
  availableKeys: Array<{
    id: string;
    name: string;
    keyPrefix: string | null;
    deleted: boolean;
  }>;
  summary: {
    totalPoints: number;
    totalCalls: number;
    paidCalls: number;
    freeCalls: number;
  };
  byTool: ApiUsageToolBreakdown[];
  byKey: ApiUsageKeyBreakdown[];
  dailyByTool: {
    series: ApiUsageSeriesMeta[];
    points: Array<Record<string, string | number>>;
    calls: Array<Record<string, string | number>>;
  };
  dailyByKey: {
    series: ApiUsageSeriesMeta[];
    points: Array<Record<string, string | number>>;
    calls: Array<Record<string, string | number>>;
  };
}

async function parseApiResponse<T>(response: Response, fallbackError: string): Promise<T> {
  const payload = await response.json().catch(() => null) as { data?: T; error?: { message?: string } } | null;
  if (!response.ok || !payload?.data) {
    throw new Error(payload?.error?.message ?? fallbackError);
  }
  return payload.data;
}

export async function readUserMcpApiUsage(
  params: { range: ApiUsageRange; startDate?: string; endDate?: string; tool?: string; keyId?: string },
  signal?: AbortSignal,
): Promise<UserMcpApiUsage> {
  const query = new URLSearchParams({ range: params.range });
  if (params.range === "custom" && params.startDate && params.endDate) {
    query.set("startDate", params.startDate);
    query.set("endDate", params.endDate);
  }
  if (params.tool) query.set("tool", params.tool);
  if (params.keyId) query.set("keyId", params.keyId);
  const response = await fetch(`/api/account/api-keys/usage?${query.toString()}`, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  return parseApiResponse<UserMcpApiUsage>(response, "api_usage_unavailable");
}

export async function readUserMcpApiKeysAccess(signal?: AbortSignal): Promise<UserMcpApiKeysAccess> {
  const response = await fetch("/api/account/api-keys/access", {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  return parseApiResponse<UserMcpApiKeysAccess>(response, "api_keys_unavailable");
}

export async function listUserMcpApiKeysClient(signal?: AbortSignal): Promise<UserMcpApiKeysList> {
  const response = await fetch("/api/account/api-keys", {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  return parseApiResponse<UserMcpApiKeysList>(response, "api_keys_list_failed");
}

export async function createUserMcpApiKeyClient(input: {
  name: string;
  expiresInDays: number | null;
}): Promise<CreatedUserMcpApiKey> {
  const response = await fetch("/api/account/api-keys", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: input.name,
      ...(input.expiresInDays !== null ? { expiresInDays: input.expiresInDays } : {}),
    }),
  });
  return parseApiResponse<CreatedUserMcpApiKey>(response, "api_keys_create_failed");
}

export async function revokeUserMcpApiKeyClient(keyId: string): Promise<{ revoked: true; id: string }> {
  const response = await fetch(`/api/account/api-keys/${encodeURIComponent(keyId)}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  return parseApiResponse<{ revoked: true; id: string }>(response, "api_keys_revoke_failed");
}

export function useApiKeysMenuVisible(userId: string | null, pending: boolean): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (pending || !userId) {
      setVisible(false);
      return;
    }
    let controller: AbortController | null = null;
    const refresh = () => {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void readUserMcpApiKeysAccess(request.signal)
        .then((data) => setVisible(data.visible))
        .catch(() => {
          if (!request.signal.aborted) setVisible(false);
        });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      controller?.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [userId, pending]);
  return !pending && Boolean(userId) && visible;
}
