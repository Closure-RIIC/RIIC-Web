import { tool, type ToolApprovalConfiguration, type ToolSet } from "ai";
import { z } from "zod";
import { TOOLSET_IDS, isToolsetId, type AgentChatMode, type AgentPageContext, type AgentScope, type AgentSuspendReason, type AgentWorkflowKind, type ToolsetId } from "@riic/contracts/agent";

/** Host-agnostic context every tool factory receives. Domain packages extend it. */
export interface AgentToolContext {
  userId: string;
  /** LangGraph thread id of the current run (also the suspended task handle). */
  threadId: string;
  scope?: AgentScope;
  pageContext?: AgentPageContext | null;
  signal?: AbortSignal;
  userRequest?: string;
  /** Private per-run authorization. Never supplied as a model argument. */
  approvedCall?: { toolCallId: string; toolName: string; input: unknown; modified: boolean };
}

export interface ToolConfirmationDescription {
  summary: string;
  previews?: Record<string, string[]>;
  proposedConfig: Record<string, unknown>;
  editableFields: string[];
  /** Fields the server would otherwise assume (shown to the user). */
  assumedFields?: string[];
  estimatedPoints?: number;
}

/** Declares that a tool's call must be confirmed by the user (LangGraph `interrupt()`). */
// Method signatures (bivariant) so a spec typed for a concrete tool input fits the registry.
export interface ToolConfirmationSpec<TInput = unknown, TContext extends AgentToolContext = AgentToolContext> {
  workflowKind?: AgentWorkflowKind;
  reason?: AgentSuspendReason;
  /** Whether this particular call needs confirmation (default: always). */
  when?(input: TInput, ctx: TContext): boolean | Promise<boolean>;
  describe(input: TInput, ctx: TContext): ToolConfirmationDescription | Promise<ToolConfirmationDescription>;
  /**
   * Pin the confirmed configuration into the tool input (`{...proposedConfig, ...userPatch}`;
   * user patch keys are already validated against `editableFields`). Default: shallow merge.
   */
  applyPatch?(input: TInput, confirmedConfig: Record<string, unknown>, proposed?: Record<string, unknown>): TInput;
  /** Suspension lifetime (default 30 minutes). */
  ttlMs?: number;
}

export interface ToolsetDefinition<TContext extends AgentToolContext = AgentToolContext> {
  id: ToolsetId;
  /** One-line routing hint shown while the toolset is inactive (max 80 chars). */
  description: string;
  /** Operating rules injected only while the toolset is active. */
  rulePrompt: string;
  /** Only `core-lookup` is always active. */
  alwaysActive?: boolean;
  /** `schedule-workflow`: at least one tool needs system-level confirmation. */
  requiresConfirmation?: boolean;
  /** Deterministic pre-activation signals (no extra LLM call). */
  activation?: { keywords?: readonly (string | RegExp)[]; pages?: readonly string[] };
  createTools: (ctx: TContext) => ToolSet;
  /** Confirmation specs keyed by tool name. */
  confirmations?: Record<string, ToolConfirmationSpec<unknown, TContext>>;
}

export const TOOLSET_ACTIVATION_TOOL = "activate_toolsets";
const DESCRIPTION_LIMIT = 80;

export interface BuiltToolsets {
  /** All tools of all toolsets (+ the activation meta-tool); `activeTools` limits what is sent. */
  tools: ToolSet;
  owners: Map<string, ToolsetId>;
  namesByToolset: Map<ToolsetId, string[]>;
}

export interface ToolsetSelectionInput {
  text?: string;
  pageContext?: AgentPageContext | null;
  requested?: readonly ToolsetId[];
  mode?: AgentChatMode;
}

/** Declarative registry of the five domain toolsets with deterministic + model-driven activation. */
export class ToolsetRegistry<TContext extends AgentToolContext = AgentToolContext> {
  readonly #definitions: ToolsetDefinition<TContext>[];

  constructor(definitions: Iterable<ToolsetDefinition<TContext>>) {
    const list = [...definitions];
    const seen = new Set<ToolsetId>();
    for (const def of list) {
      if (!isToolsetId(def.id) || seen.has(def.id)) throw new Error(`Invalid or duplicate toolset ${String(def.id)}`);
      seen.add(def.id);
      if (!def.description.trim() || [...def.description].length > DESCRIPTION_LIMIT) throw new Error(`Toolset ${def.id} description must be 1-${DESCRIPTION_LIMIT} chars`);
      if (def.alwaysActive && def.id !== "core-lookup") throw new Error("Only core-lookup may be always active");
      if (def.requiresConfirmation && !Object.keys(def.confirmations ?? {}).length) throw new Error(`Toolset ${def.id} requires confirmation specs`);
    }
    // Stable, contract order.
    this.#definitions = list.sort((a, b) => TOOLSET_IDS.indexOf(a.id) - TOOLSET_IDS.indexOf(b.id));
  }

  list(): readonly ToolsetDefinition<TContext>[] { return this.#definitions; }
  get(id: ToolsetId) { return this.#definitions.find(def => def.id === id); }
  ids(): ToolsetId[] { return this.#definitions.map(def => def.id); }

  /** Deterministic pre-selection: always-active + requested + page match + keyword match (`deep` => all). */
  select(input: ToolsetSelectionInput = {}): ToolsetId[] {
    if (input.mode === "deep") return this.ids();
    const text = input.text?.normalize("NFKC").toLowerCase() ?? "";
    const page = input.pageContext?.page;
    const selected = new Set<ToolsetId>();
    for (const def of this.#definitions) {
      if (def.alwaysActive || input.requested?.includes(def.id)) { selected.add(def.id); continue; }
      if (page && def.activation?.pages?.includes(page)) { selected.add(def.id); continue; }
      if (text && def.activation?.keywords?.some(keyword => typeof keyword === "string" ? text.includes(keyword.toLowerCase()) : keyword.test(text))) selected.add(def.id);
    }
    return this.normalize(selected);
  }

  normalize(ids: Iterable<ToolsetId>): ToolsetId[] {
    const set = new Set(ids);
    for (const def of this.#definitions) if (def.alwaysActive) set.add(def.id);
    return this.ids().filter(id => set.has(id));
  }

  /** Build every toolset's tools once per run; names must be globally unique. */
  build(ctx: TContext): BuiltToolsets {
    const tools: ToolSet = {};
    const owners = new Map<string, ToolsetId>();
    const namesByToolset = new Map<ToolsetId, string[]>();
    for (const def of this.#definitions) {
      const created = def.createTools(ctx);
      const names = Object.keys(created);
      for (const name of names) {
        if (owners.has(name) || name === TOOLSET_ACTIVATION_TOOL) throw new Error(`Duplicate tool name ${name}`);
        owners.set(name, def.id);
        tools[name] = created[name];
      }
      for (const name of Object.keys(def.confirmations ?? {})) if (!names.includes(name)) throw new Error(`Confirmation for unknown tool ${name}`);
      namesByToolset.set(def.id, names);
    }
    tools[TOOLSET_ACTIVATION_TOOL] = this.activationTool();
    return { tools, owners, namesByToolset };
  }

  /** Tool names to expose for the given active toolsets (+ meta-tool while anything is inactive). */
  activeToolNames(built: BuiltToolsets, active: readonly ToolsetId[]): string[] {
    const names = active.flatMap(id => built.namesByToolset.get(id) ?? []);
    return active.length < this.#definitions.length ? [...names, TOOLSET_ACTIVATION_TOOL] : names;
  }

  /** Meta-tool letting the model widen its own toolsets mid-turn (applied via `prepareStep`). */
  activationTool() {
    const ids = this.ids() as [ToolsetId, ...ToolsetId[]];
    return tool({
      description: "Enable additional capability groups when the current tools cannot answer. Choose from the inactive groups listed in the system prompt.",
      inputSchema: z.object({ toolsets: z.array(z.enum(ids)).min(1).max(ids.length) }),
      execute: async ({ toolsets }) => ({ activated: toolsets }),
    });
  }

  confirmationFor(toolName: string): ToolConfirmationSpec<unknown, TContext> | undefined {
    for (const def of this.#definitions) {
      const spec = def.confirmations?.[toolName];
      if (spec) return spec;
    }
    return undefined;
  }

  /** AI SDK 7 native `toolApproval` configuration derived from confirmation specs. */
  toolApproval(ctx: TContext): ToolApprovalConfiguration<ToolSet, never> {
    const config: Record<string, (input: unknown) => Promise<"user-approval" | "not-applicable">> = {};
    for (const def of this.#definitions) {
      for (const [name, spec] of Object.entries(def.confirmations ?? {})) {
        config[name] = async input => (spec.when ? await spec.when(input, ctx) : true) ? "user-approval" : "not-applicable";
      }
    }
    return config as ToolApprovalConfiguration<ToolSet, never>;
  }
}

/** Collect toolsets the model activated via the meta-tool in completed steps. */
export function activatedToolsets(steps: ReadonlyArray<{ toolCalls: ReadonlyArray<{ toolName: string; input: unknown }> }>): ToolsetId[] {
  const out = new Set<ToolsetId>();
  for (const step of steps) {
    for (const call of step.toolCalls) {
      if (call.toolName !== TOOLSET_ACTIVATION_TOOL) continue;
      const list = (call.input as { toolsets?: unknown })?.toolsets;
      if (Array.isArray(list)) for (const id of list) if (isToolsetId(id)) out.add(id);
    }
  }
  return [...out];
}

export class ConfirmationPatchError extends Error {
  constructor(message: string) { super(message); this.name = "ConfirmationPatchError"; }
}

/** Validate a user patch against editable fields and build the confirmed configuration. */
export function confirmedConfiguration(proposedConfig: Record<string, unknown>, patch: Record<string, unknown> | undefined, editableFields: readonly string[]) {
  const keys = Object.keys(patch ?? {});
  const invalid = keys.filter(key => !editableFields.includes(key));
  if (invalid.length) throw new ConfirmationPatchError(`Fields are not editable: ${invalid.join(", ")}`);
  return { ...structuredClone(proposedConfig), ...structuredClone(patch ?? {}) };
}

/** Pin the confirmed configuration into a tool input via the spec (default shallow merge). */
export function applyConfirmation<T>(spec: ToolConfirmationSpec<T, AgentToolContext>, input: T, confirmed: Record<string, unknown>, proposed?: Record<string, unknown>): T {
  return spec.applyPatch ? spec.applyPatch(structuredClone(input), confirmed, proposed) : { ...(input as Record<string, unknown>), ...confirmed } as T;
}
