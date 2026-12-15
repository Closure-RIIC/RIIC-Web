import { AGENT_MODEL_IDS, AGENT_MODELS, isAgentModelId, type AgentModelChoice, type AgentModelId } from "../../agent-models.ts";
import { agentRequestBodyLimit, DEFAULT_AGENT_IMAGE_LIMITS } from "../../agent-image-limits.ts";
import type { AgentModelEntry, AgentModelPolicy, AgentModelRoute, AgentModelSelection } from "../../agent-model-settings.ts";
import { MAX_MODEL_CALL_OUTPUT_TOKENS, SUPPLEMENTAL_MODEL_ID, SUPPLEMENTAL_MODEL_PROVIDER, type RatePolicy } from "./rate-policy.ts";

export type { AgentModelEntry, AgentModelPolicy, AgentModelRoute, AgentModelSelection };

const DEFAULT_IMAGE_TOKEN_RESERVATION = 8_192;

export function imageReservation(entry: Pick<AgentModelEntry, "id" | "imageTokensPerImage">) {
  return entry.imageTokensPerImage ?? (AGENT_MODELS[entry.id].vision ? DEFAULT_IMAGE_TOKEN_RESERVATION : 0);
}

export function canAcceptImages(entry: AgentModelEntry) {
  return AGENT_MODELS[entry.id].vision && entry.maxImages > 0 && imageReservation(entry) > 0;
}

export function reservedInputTokens(entry: AgentModelEntry, promptBytes: number, imageCount: number) {
  if (imageCount && (!canAcceptImages(entry) || imageCount > entry.maxImages)) throw new Error("Image budget is not configured");
  const tokens = promptBytes + 8_192 + imageCount * imageReservation(entry);
  if (!Number.isSafeInteger(tokens)) throw new Error("Invalid model token reservation");
  return tokens;
}

export function configuredModelName(id: AgentModelId): string {
  const prefix = `AGENT_LLM_${id.toUpperCase()}_`;
  const configuredDefault = process.env.AGENT_LLM_PROVIDER?.trim().toLowerCase() === "glm" ? "glm" : "deepseek";
  const legacyModel = id !== "gpt" && id === configuredDefault ? process.env.AGENT_LLM_MODEL?.trim() : undefined;
  return process.env[`${prefix}MODEL`]?.trim() || legacyModel || AGENT_MODELS[id].model;
}

export function configuredSupplementalModelName(): string {
  return process.env.AGENT_LLM_DEEPSEEK_OFFICIAL_MODEL?.trim() || SUPPLEMENTAL_MODEL_ID;
}

export function defaultModelPolicy(): AgentModelPolicy {
  return {
    schema: 1,
    defaultModel: "deepseek",
    models: AGENT_MODEL_IDS.map(id => ({
      ...DEFAULT_AGENT_IMAGE_LIMITS,
      id,
      label: AGENT_MODELS[id].label,
      enabled: id !== "gpt",
      maxOutputTokens: AGENT_MODELS[id].defaultMaxOutputTokens,
      maxImages: AGENT_MODELS[id].vision ? DEFAULT_AGENT_IMAGE_LIMITS.maxImages : 0,
    })),
  };
}

export function parseModelPolicy(value: unknown): AgentModelPolicy {
  if (!value || typeof value !== "object") throw new Error("Invalid model policy");
  const p = structuredClone(value) as AgentModelPolicy;
  if (p.schema !== 1 || !isAgentModelId(p.defaultModel) || !Array.isArray(p.models) || p.models.length !== AGENT_MODEL_IDS.length) {
    throw new Error("Invalid model catalog");
  }
  const remaining = new Set<string>(AGENT_MODEL_IDS);
  for (const row of p.models) {
    if (
      !row
      || !remaining.delete(row.id)
      || typeof row.label !== "string"
      || !row.label.trim()
      || row.label.length > 60
      || [...row.label].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
      || typeof row.enabled !== "boolean"
    ) {
      throw new Error("Invalid model entry");
    }
    // A historical shared limit was never a per-image reservation.
    const legacy = row as AgentModelEntry & { imageBudgetMode?: unknown };
    if (legacy.imageBudgetMode === "shared-input-limit" && AGENT_MODELS[row.id].vision) {
      row.imageTokensPerImage = DEFAULT_IMAGE_TOKEN_RESERVATION;
    } else if (legacy.imageBudgetMode !== undefined && legacy.imageBudgetMode !== "per-image") {
      throw new Error("Invalid image budget mode");
    }
    delete legacy.imageBudgetMode;
    if (row.imageTokensPerImage !== undefined && (!Number.isSafeInteger(row.imageTokensPerImage) || row.imageTokensPerImage < 0)) {
      throw new Error("Invalid image token reservation");
    }

    if (row.maxOutputTokens !== undefined) {
      if (!Number.isSafeInteger(row.maxOutputTokens) || row.maxOutputTokens < 256 || row.maxOutputTokens > MAX_MODEL_CALL_OUTPUT_TOKENS) {
        throw new Error("Invalid maxOutputTokens");
      }
    } else {
      row.maxOutputTokens = AGENT_MODELS[row.id].defaultMaxOutputTokens;
    }

    for (const [key, min] of [["maxImages", 0], ["maxImageBytes", 1024], ["maxImagePixels", 1024]] as const) {
      if (!Number.isSafeInteger(row[key]) || row[key] < min) {
        throw new Error("Invalid attachment limits");
      }
    }
    if (!AGENT_MODELS[row.id].vision && (row.maxImages !== 0 || imageReservation(row) !== 0)) {
      throw new Error("Text model cannot accept images");
    }
    agentRequestBodyLimit(row);
    if (canAcceptImages(row)) reservedInputTokens(row, 0, row.maxImages);
  }
  if (!p.models.find(row => row.id === p.defaultModel)?.enabled) {
    throw new Error("Default model must be enabled");
  }
  return p;
}

/** Match the deployed gateway model routes; entry enablement controls the public selector. */
export function configuredAgentRoutes(id: AgentModelId): AgentModelRoute[] {
  const ready = new Set((process.env.AGENT_GATEWAY_MODELS ?? "deepseek,glm").split(",").map(value => value.trim()).filter(Boolean));
  const route = (key: AgentModelId): AgentModelRoute => ({ provider: AGENT_MODELS[key].provider, model: configuredModelName(key) });
  if (!ready.has(id)) return [];
  if (id !== "deepseek") return [route(id)];
  return [
    route("deepseek"),
    ...(ready.has("glm") ? [route("glm")] : []),
    ...(process.env.AGENT_GATEWAY_OFFICIAL_FALLBACK_ENABLED === "1"
      ? [{ provider: SUPPLEMENTAL_MODEL_PROVIDER, model: configuredSupplementalModelName() }]
      : []),
  ];
}

export function configuredAgentChoices(policy: AgentModelPolicy, rates: RatePolicy): AgentModelChoice[] {
  return policy.models.map(entry => {
    const definition = AGENT_MODELS[entry.id];
    const routes = configuredAgentRoutes(entry.id);
    const priced = routes.every(route => rates.models.some(rate => rate.provider === route.provider && rate.model === route.model));
    const reason = !entry.enabled
      ? "disabled"
      : !routes.length
        ? "route_unconfigured"
        : !priced
          ? "rate_missing"
          : undefined;
    return {
      id: entry.id,
      label: entry.label,
      vision: canAcceptImages(entry),
      available: !reason,
      maxOutputTokens: entry.maxOutputTokens ?? definition.defaultMaxOutputTokens,
      ...(reason ? { reason } : {}),
      ...(canAcceptImages(entry) ? {
        imageLimits: {
          maxImages: entry.maxImages,
          maxImageBytes: entry.maxImageBytes,
          maxImagePixels: entry.maxImagePixels,
        },
      } : {}),
    };
  });
}

export function selectAgentModel(
  value: unknown,
  catalog: { id: string; policy: AgentModelPolicy },
  rates: RatePolicy,
): AgentModelSelection {
  const id = value === undefined || value === null ? catalog.policy.defaultModel : value;
  if (!isAgentModelId(id)) throw new Error("请选择可用的模型。");
  if (!configuredAgentChoices(catalog.policy, rates).find(choice => choice.id === id)?.available) {
    throw new Error("所选模型暂不可用，请选择其他模型或联系管理员完成配置。");
  }
  const entry = catalog.policy.models.find(row => row.id === id)!;
  const definition = AGENT_MODELS[id];
  const modelName = configuredModelName(id);
  return {
    ...entry,
    maxOutputTokens: entry.maxOutputTokens ?? definition.defaultMaxOutputTokens,
    provider: definition.provider,
    model: modelName,
    vision: canAcceptImages(entry),
    protocol: definition.protocol,
    policyVersion: catalog.id,
    routes: configuredAgentRoutes(id),
    gatewayModel: id === "deepseek" ? "group/riic-agent" : `${definition.provider}/${modelName}`,
  };
}

export type AdminModelDirectoryEntry = {
  provider: string;
  model: string;
  order: number;
  role: "primary" | "secondary" | "reserve" | "vision";
  rateConfigured: boolean;
  routeConfigured: boolean | null;
  observedAt: string | null;
};

/** Build the ordered admin model directory from active published rates and configured routes. */
export function adminModelDirectory(versions: Array<{ kind: string; status: string; payload: unknown }>): AdminModelDirectoryEntry[] {
  const active = versions.find(row => row.kind === "rates" && row.status === "active");
  const payload = active?.payload as { models?: Array<{ provider?: string; model?: string }> } | undefined;
  const rates = Array.isArray(payload?.models) ? payload.models : [];

  const catalog = [
    { provider: AGENT_MODELS.deepseek.provider, model: configuredModelName("deepseek"), order: 1, role: "primary" as const },
    { provider: AGENT_MODELS.glm.provider, model: configuredModelName("glm"), order: 2, role: "secondary" as const },
    { provider: SUPPLEMENTAL_MODEL_PROVIDER, model: configuredSupplementalModelName(), order: 3, role: "reserve" as const },
    { provider: AGENT_MODELS.gpt.provider, model: configuredModelName("gpt"), order: 4, role: "vision" as const },
  ];

  return catalog.map(row => ({
    ...row,
    rateConfigured: rates.some(rate => rate.provider === row.provider && rate.model === row.model),
    routeConfigured: null,
    observedAt: null,
  }));
}
