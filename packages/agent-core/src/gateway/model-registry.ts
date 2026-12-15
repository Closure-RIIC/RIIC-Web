import { isAgentModelId, type AgentModelCapabilities, type AgentModelId, type AgentModelProtocol, type AgentReplyModel } from "@riic/contracts/agent";

export interface ModelRouteRef { provider: string; model: string }
export const routeKey = (route: ModelRouteRef) => `${route.provider}/${route.model}`;

/**
 * Declarative model entry. Adding a model = registering one entry; nothing else in
 * the runtime is keyed on a hardcoded model list.
 */
export interface AgentModelDefinition {
  id: AgentModelId;
  label: string;
  /** Primary upstream route as reported by the gateway (`provider/model`). */
  provider: string;
  model: string;
  protocol: AgentModelProtocol;
  capabilities: AgentModelCapabilities;
  /** Per-call output cap for this model (clean, per model; no global hard limit). */
  maxOutputTokens: number;
  /** Context window in tokens (informational; pricing tiers belong to the rate policy). */
  contextWindow?: number;
  /** Max images per request when `capabilities.vision`. */
  maxImages?: number;
  /** Ordered fallback routes the gateway may answer with; each must be verified + priced. */
  fallbacks?: ModelRouteRef[];
  /** Name sent to the gateway (e.g. a route group); defaults to `provider/model`. */
  gatewayModel?: string;
  reasoningEffort?: "low" | "medium" | "high";
}

export interface ResolvedAgentModel extends AgentModelDefinition {
  /** Every route allowed to answer: primary first, then fallbacks. */
  routes: ModelRouteRef[];
  gatewayModel: string;
}

export const BUILTIN_AGENT_MODELS: readonly AgentModelDefinition[] = [
  {
    id: "deepseek", label: "DeepSeek Flash", provider: "riic-deepseek", model: "deepseek-v4.1-flash", protocol: "chat",
    capabilities: { vision: false, reasoning: false, longContext: false }, maxOutputTokens: 16_384, contextWindow: 128_000,
    fallbacks: [{ provider: "riic-glm", model: "glm-5.3-flash" }], gatewayModel: "group/riic-agent",
  },
  {
    id: "glm", label: "GLM-5.3 Flash", provider: "riic-glm", model: "glm-5.3-flash", protocol: "chat",
    capabilities: { vision: false, reasoning: false, longContext: false }, maxOutputTokens: 16_384, contextWindow: 128_000,
  },
  {
    id: "gpt", label: "GPT-6.1 Sol", provider: "riic-gpt", model: "gpt-6.1-sol", protocol: "responses",
    capabilities: { vision: true, reasoning: true, longContext: true }, maxOutputTokens: 32_768, contextWindow: 400_000,
    maxImages: 4, reasoningEffort: "medium",
  },
];

const ROUTE_PART = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const ROUTE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

function validateDefinition(def: AgentModelDefinition): AgentModelDefinition {
  if (!def || !isAgentModelId(def.id)) throw new Error("Invalid model id");
  if (typeof def.label !== "string" || !def.label.trim() || def.label.length > 60) throw new Error(`Invalid label for model ${def.id}`);
  for (const route of [def, ...(def.fallbacks ?? [])]) {
    if (!ROUTE_PART.test(route.provider) || !ROUTE_MODEL.test(route.model)) throw new Error(`Invalid route for model ${def.id}`);
  }
  if (!["chat", "responses", "anthropic"].includes(def.protocol)) throw new Error(`Invalid protocol for model ${def.id}`);
  if (!Number.isSafeInteger(def.maxOutputTokens) || def.maxOutputTokens < 1 || def.maxOutputTokens > 1_000_000) throw new Error(`Invalid maxOutputTokens for model ${def.id}`);
  if (def.capabilities.vision ? !(Number.isSafeInteger(def.maxImages) && def.maxImages! > 0) : def.maxImages) throw new Error(`Invalid image limit for model ${def.id}`);
  const keys = [def, ...(def.fallbacks ?? [])].map(routeKey);
  if (new Set(keys).size !== keys.length || keys.length > 4) throw new Error(`Invalid fallback routes for model ${def.id}`);
  return structuredClone(def);
}

export class ModelRegistry {
  readonly #models = new Map<string, AgentModelDefinition>();
  constructor(definitions: Iterable<AgentModelDefinition> = BUILTIN_AGENT_MODELS) {
    for (const def of definitions) this.register(def);
  }
  register(def: AgentModelDefinition) {
    if (this.#models.has(def.id)) throw new Error(`Model ${def.id} is already registered`);
    this.#models.set(def.id, validateDefinition(def));
    return this;
  }
  /** Replace an entry (e.g. host env overrides the upstream model name). */
  override(id: AgentModelId, patch: Partial<Omit<AgentModelDefinition, "id">>) {
    const current = this.#models.get(id);
    if (!current) throw new Error(`Unknown model ${id}`);
    this.#models.set(id, validateDefinition({ ...current, ...patch, id }));
    return this;
  }
  has(id: unknown): id is AgentModelId { return typeof id === "string" && this.#models.has(id); }
  get(id: AgentModelId): AgentModelDefinition {
    const def = this.#models.get(id);
    if (!def) throw new Error(`Unknown model ${id}`);
    return structuredClone(def);
  }
  list(): AgentModelDefinition[] { return [...this.#models.values()].map(def => structuredClone(def)); }

  /**
   * Resolve a public selection. `isEnabled` lets the host apply its published model
   * policy (enabled flag, configured routes, priced routes); unknown or disabled ids fail closed.
   */
  resolve(id: unknown, options: { defaultId: AgentModelId; isEnabled?: (def: AgentModelDefinition) => boolean; routes?: (def: AgentModelDefinition) => ModelRouteRef[] }): ResolvedAgentModel {
    const selected = id === undefined || id === null || id === "" ? options.defaultId : id;
    if (!this.has(selected)) throw new AgentModelUnavailableError("请选择可用的模型。");
    const def = this.get(selected);
    if (options.isEnabled && !options.isEnabled(def)) throw new AgentModelUnavailableError("所选模型暂不可用，请选择其他模型或联系管理员完成配置。");
    const routes = options.routes?.(def) ?? [{ provider: def.provider, model: def.model }, ...(def.fallbacks ?? [])];
    if (!routes.length || !routes.some(route => route.provider === def.provider && route.model === def.model)) throw new AgentModelUnavailableError("所选模型暂不可用，请选择其他模型或联系管理员完成配置。");
    return { ...def, routes: routes.map(route => ({ ...route })), gatewayModel: def.gatewayModel ?? routeKey(def) };
  }
}

export class AgentModelUnavailableError extends Error {
  constructor(message: string) { super(message); this.name = "AgentModelUnavailableError"; }
}

export function createDefaultModelRegistry(extra: Iterable<AgentModelDefinition> = []) {
  const registry = new ModelRegistry();
  for (const def of extra) registry.register(def);
  return registry;
}

/** Public reply-model identity for a verified answering route. */
export function replyModelForRoute(selection: ResolvedAgentModel, route: ModelRouteRef, registry?: ModelRegistry): AgentReplyModel {
  if (route.provider === selection.provider && route.model === selection.model) return { id: selection.id, label: selection.label };
  const known = registry?.list().find(def => def.provider === route.provider && def.model === route.model);
  return known ? { id: known.id, label: known.label } : { id: route.provider, label: route.model };
}
