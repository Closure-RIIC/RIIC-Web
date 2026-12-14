import type { AgentModelId } from "./agent-models.ts";
import type { RatePolicy } from "./server/billing/rate-policy.ts";

export type AgentModelEntry = {
  id: AgentModelId;
  label: string;
  enabled: boolean;
  maxOutputTokens?: number;
  maxImages: number;
  maxImageBytes: number;
  maxImagePixels: number;
  /** Per-image reservation in input tokens. Absence uses the catalog default. */
  imageTokensPerImage?: number;
};

export type AgentModelPolicy = {
  schema: 1;
  defaultModel: AgentModelId;
  models: AgentModelEntry[];
};

export type AgentModelRoute = {
  provider: string;
  model: string;
};

export type AgentModelSelection = AgentModelEntry & {
  provider: string;
  model: string;
  vision: boolean;
  protocol: "chat" | "responses";
  policyVersion: string;
  routes?: AgentModelRoute[];
  gatewayModel?: string;
};

export type AgentModelSettingsPayload = {
  schema: 1;
  rates: RatePolicy;
  models: AgentModelPolicy;
};

export type AgentModelSettingsVersion = {
  id: string;
  version: number;
  status: "draft" | "active" | "retired";
  payload: AgentModelSettingsPayload;
  created_at: string;
  ratesId: string | null;
  modelsId: string | null;
};

export type ModelSettingsData = {
  active: { id: string; ratesId: string; modelsId: string; payload: AgentModelSettingsPayload } | null;
  initialPayload: AgentModelSettingsPayload;
  expectedActive: { ratesId: string | null; modelsId: string | null };
  versions: AgentModelSettingsVersion[];
};

export type AgentModelSettingsChange = {
  action: "draft" | "publish" | "rollback";
  reason: string;
  expectedActive: { ratesId: string | null; modelsId: string | null };
  payload?: AgentModelSettingsPayload;
  id?: string;
};
