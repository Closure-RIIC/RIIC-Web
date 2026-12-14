/**
 * Host-agnostic contracts for @riic/agent-tools-arknights.
 *
 * The package owns the *tool surface* (AI SDK 7 `tool()` + zod schemas, orchestration, error shaping) and reuses
 * `@riic/arknights-domain` directly for game mechanics (blueprints, recipes, manual operbox rules, generated catalogs).
 * Everything that needs I/O (Skland, MAA workspace, solver, artifact store, knowledge corpus, billing) or that still
 * lives in the web app's pure calculator modules (mastery / recruitment / training planner / account-health advice /
 * operator catalog) is injected through {@link ArknightsToolDependencies}. No rule is re-implemented here, and the
 * package has no framework-host (TanStack Start) imports.
 */
import type { ToolSet } from "ai";
import type {
  BaseBlueprint,
  OperBoxEntry,
  SklandInventoryItem,
  SklandOperatorStatus,
  SklandStatusSnapshot,
} from "@riic/arknights-domain/types";

// ───────────────────────────── Toolset contract (mirrors contracts §5.1) ─────────────────────────────

export type ToolsetId =
  | "core-lookup"
  | "knowledge-rag"
  | "calculators"
  | "account-health"
  | "schedule-workflow";

export const TOOLSET_IDS = ["core-lookup", "knowledge-rag", "calculators", "account-health", "schedule-workflow"] as const satisfies readonly ToolsetId[];

export type ArknightsToolName =
  | "query_skills" | "resolve_operator" | "read_schedule"
  | "kb_route" | "kb_read" | "load_agent_skill"
  | "calculate_mastery" | "calculate_training" | "calculate_recruitment"
  | "diagnose_account" | "analyze_stock_and_training" | "analyze_daily_production" | "diagnose_account_health"
  | "preview_solve_defaults" | "solve_schedule";

export interface ToolConfirmationDescription {
  summary: string;
  proposedConfig: Record<string, unknown>;
  editableFields: string[];
  estimatedPoints?: number;
  assumedFields?: string[];
}

/**
 * Structurally identical to `ToolConfirmationSpec` of `@riic/agent-core/toolsets`, with one addition: the registry
 * should pass the per-run tool context as the optional 2nd argument (needed to resolve user-specific defaults).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- must stay assignable to core's ToolConfirmationSpec<any>
export interface ToolConfirmationSpec<TInput = any> {
  workflowKind?: "schedule_confirm" | "deep_planning_loop";
  reason?: string;
  when?: (input: TInput, ctx?: ArknightsToolContext) => boolean | Promise<boolean>;
  describe: (input: TInput, ctx?: ArknightsToolContext) => ToolConfirmationDescription | Promise<ToolConfirmationDescription>;
  applyPatch?: (input: TInput, confirmedConfig: Record<string, unknown>) => TInput;
  ttlMs?: number;
}

/** Structurally identical to `ToolsetDefinition` of `@riic/agent-core` (contracts §5.1). */
export interface ArknightsToolsetDefinition {
  id: ToolsetId;
  /** Minimal routing blurb injected into the entry butler prompt (<= 80 chars). */
  description: string;
  /** Operating rules injected only while this toolset is active. */
  rulePrompt: string;
  alwaysActive?: boolean;
  requiresConfirmation?: boolean;
  /** Deterministic pre-activation signals (no extra LLM call). */
  activation?: { keywords?: readonly (string | RegExp)[]; pages?: readonly string[] };
  createTools: (ctx: ArknightsToolContext) => ToolSet;
  /** Confirmation specs keyed by tool name (AI SDK 7 native tool approval + LangGraph interrupt in the core). */
  confirmations?: Record<string, ToolConfirmationSpec>;
}

// ───────────────────────────── Per-request context ─────────────────────────────

export interface ScheduleConfirmationPayload {
  taskRunId?: string;
  workflowKind: "schedule_confirm";
  reason: "confirm_solve_defaults";
  estimatedPoints: number;
  summary: string;
  proposedConfig: {
    layout: string;
    rotation: string;
    boxSource: "skland" | "maa" | "sample";
    recipe: "balanced" | "orundum" | "money";
    fiammettaEnable: boolean;
  };
  /** Which of the proposed fields were assumed by the server (not given by the model/user). */
  assumedFields: Array<"layout" | "rotation" | "boxSource" | "recipe">;
  editableFields: Array<"layout" | "rotation" | "boxSource" | "recipe">;
  expiresAt: string;
}

export type ScheduleConfirmationPatch = {
  layout?: "243" | "153" | "333" | "252" | "342";
  rotation?: "single_24" | "abc_12_6_6" | "abc_12_12_12" | "main_backup_12_12";
  boxSource?: "skland" | "maa" | "sample";
  recipe?: "balanced" | "orundum" | "money";
  fiammettaEnable?: boolean;
};

export type ScheduleConfirmationDecision =
  | { decision: "confirm" }
  | { decision: "modify"; patch: ScheduleConfirmationPatch }
  | { decision: "cancel" };

/**
 * Per-request context handed to `createTools`. A superset-compatible slice of `AgentToolContext` in
 * `@riic/agent-core`: the core only has to provide `userId` (+ optionally the members below).
 */
export interface ArknightsToolContext {
  userId: string;
  /** Server conversation/thread id; binds plan artifacts to the conversation (read_schedule isolation). */
  threadId?: string;
  /** Plan artifact ids that the current conversation is allowed to reference (see `agentPlanReferences`). */
  scheduleReferences?: readonly string[];
  /** Pre-built schedule context (takes precedence over threadId/scheduleReferences). */
  scheduleContext?: AgentScheduleContextLike;
  /** Skip the per-call solver charge because token/usage billing is settled by the model gateway. */
  gatewayBilling?: boolean;
  /**
   * Inline confirmation hook (e.g. wraps LangGraph `interrupt()` and returns the resume value).
   * Must be side-effect free before it is called: on resume the tool body re-runs from the start.
   */
  confirm?: (payload: ScheduleConfirmationPayload) => Promise<unknown>;
  /**
   * A decision the user already gave for this tool call (graph-level resume). Takes precedence over `confirm`.
   * Untrusted: it is validated with `scheduleConfirmationDecisionSchema` before use.
   */
  confirmation?: unknown;
  signal?: AbortSignal;
  /** Alias used by `@riic/agent-core`'s `AgentToolContext`. */
  abortSignal?: AbortSignal;
}

// ───────────────────────────── Domain-side ports (pure calculators that still live in the web app) ─────────────────────────────

export type OperatorPoolSource = "skland" | "maa" | "sample";

export type MasteryEnvironmentObservation = {
  environment: Record<string, number>;
  controlBonus: boolean;
} & Record<string, unknown>;

export type MasteryPlanLike = { totalSeconds: number } & Record<string, unknown>;

export interface MasteryPort {
  /** MASTERY_ENVIRONMENTS: key -> { label, max? } — drives the tool input schema. */
  environments: Readonly<Record<string, { label: string; max?: number }>>;
  isSupportedTarget(operatorId: string): boolean;
  normalizeBox(operbox: OperBoxEntry[]): OperBoxEntry[];
  calculate(input: {
    operbox: OperBoxEntry[]; targetId: string; current: 0 | 1 | 2; target: 1 | 2 | 3;
    controlBonus: boolean; bufferMinutes: number; environment: Record<string, number>;
  }): { simple: MasteryPlanLike; fast: MasteryPlanLike };
  /** formatMasteryTime + masteryInstructions(plan, "zh-CN"), after loading the zh-CN catalog. */
  present(plan: MasteryPlanLike): Promise<{ totalTime: string; instructions: unknown }>;
  observeEnvironment(snapshot: Pick<SklandStatusSnapshot, "infrastructure" | "operbox">): MasteryEnvironmentObservation;
}

export interface RecruitmentPort {
  tags: ReadonlyArray<{ id: string; zh: string }>;
  source: unknown;
  calculate(tagIds: string[], minutes: number, personalPool: OperBoxEntry[] | null): Array<{
    tags: string[]; minimumRarity: number; missingCount?: number;
    operators: Array<{ id: string; name: string; rarity: number; ownership?: unknown }>;
  }>;
}

export interface TrainingGoalLike {
  currentElite: number; currentLevel: number; currentSkillLevel: number;
  currentMasteries: Record<string, number>; currentModules: Record<string, number>;
  targetElite: number; targetLevel: number; targetSkillLevel: number;
  targetMasteries: Record<string, number>; targetModules: Record<string, number>;
}

export interface TrainingDataLike {
  operators: Record<string, {
    skills: Array<{ id: string; masteries: unknown[] }>;
    modules: Array<{ id: string; name: string; unlockLevel: number; costs: Record<string, unknown> }>;
    skillLevels: unknown[];
  }>;
  items: Record<string, { name: string } | undefined>;
}

export interface TrainingPlanResultLike {
  lmd: number; lmdStock: number; lmdStockWithGoldBars: number; lmdMissing: number;
  experience: number; experienceStock: number; experienceMissing: number; experienceBooksEquivalent: number;
  requirements: Record<string, number>;
  crafts: Array<{ id: string; count: number }>;
  shortages: Array<{ id: string; missing: number }>;
}

export interface TrainingPort {
  data: TrainingDataLike;
  defaultGoal(
    operator: { id: string; rarity: number },
    entry: { elite: number; level: number; own: boolean },
    status: SklandOperatorStatus | undefined,
    skills: TrainingDataLike["operators"][string]["skills"],
    modules: TrainingDataLike["operators"][string]["modules"],
  ): TrainingGoalLike;
  calculate(input: {
    goals: TrainingGoalLike[]; operators: Array<{ id: string; rarity: number }>;
    data: TrainingDataLike; inventory: Record<string, number>;
  }): TrainingPlanResultLike;
}

export interface CatalogOperator {
  id: string; name: string; rarity: number; buildingSkills: Array<{ id: string }>;
}
export interface CatalogSkill {
  id: string; name: string; description: string; tags: string[]; elite: number; level: number;
}

export interface CatalogPort {
  operators: readonly CatalogOperator[];
  buildingSkillCatalog: Readonly<Record<string, { tags: string[] } | undefined>>;
  operatorBuildingSkillList(operatorName: string): CatalogSkill[];
  operatorMatchesQuery(
    name: string, skillIds: string[], needle: string,
    skillById: (id: string) => { tags: string[] } | undefined,
    englishNames: Record<string, string>, pinyinNames: Record<string, string[]>,
  ): boolean;
}

export type HealthOperatorItem = OperBoxEntry | SklandOperatorStatus | { id: string; [key: string]: unknown };

export interface HealthPort {
  /** extractAccountHealthInput */
  extractInput(input: {
    inventory?: { items: Array<{ id: string; count: number }>; fetchedAt?: string };
    operators?: { items: HealthOperatorItem[]; source: OperatorPoolSource };
    report?: { days: unknown[]; source: "game-report" };
    demand?: Record<string, unknown>;
  }): { inventory: unknown; training: unknown; production: unknown };
  /** buildHealthAdvice(health, holdsDurin, "zh-CN") after registering the zh-CN advice catalog. */
  buildAdvice(health: unknown, holdsDurin: boolean): {
    summary: unknown; stock: unknown; production: unknown; recommendation: unknown; notes: unknown;
  };
  holdsDurinGroup(items: HealthOperatorItem[] | undefined, source: OperatorPoolSource | undefined): boolean;
}

export interface DomainPort {
  mastery: MasteryPort;
  recruitment: RecruitmentPort;
  training: TrainingPort;
  catalog: CatalogPort;
  health: HealthPort;
}

// ───────────────────────────── Host I/O ports ─────────────────────────────

/** Skland. Return `null` when the user has no bound/active Skland session; throw for upstream failures. */
export interface SklandPort {
  loadStatus(userId: string): Promise<{ snapshot: SklandStatusSnapshot; dataOwnerTag: string } | null>;
  loadInventory(userId: string): Promise<{ items: SklandInventoryItem[]; fetchedAt: string | null } | null>;
}

export interface SavedPlanSummary {
  title: string;
  createdAt: string;
  calculationContext?: { presetLabel?: string | null } | null;
}

export interface WorkspacePort {
  getMaaOperbox(userId: string): Promise<OperBoxEntry[] | null | undefined>;
  getSampleOperbox(): Promise<{ operbox: OperBoxEntry[]; sourceName: string }>;
  listSavedPlans(userId: string): Promise<{ plans: SavedPlanSummary[] }>;
  /** Saved three-day game report for account health; `null` when none. */
  latestGameReport(userId: string): Promise<{ days: unknown[]; createdAt: string } | null>;
}

export interface SolverRunInput {
  layout: BaseBlueprint;
  operbox: OperBoxEntry[];
  sourceName: string;
  rotation: string;
  fiammettaEnable: boolean;
  dataOwnerTag: string | null;
}

export interface AgentPlanProjectionLike { diagnosticId: string; [key: string]: unknown }

export interface SolverPort {
  runPlan(input: SolverRunInput): Promise<unknown>;
  /** toPublicPlanData(runResult, { layoutLabel, sourceName, layout }, createRequestId()). */
  toPublicPlan(runResult: unknown, meta: { layoutLabel: string; sourceName: string; layout: BaseBlueprint }): unknown;
  /** projectPlanResult(publicResult, layout) incl. drone daily production presentation. */
  projectPlan(publicResult: unknown, layout: BaseBlueprint): AgentPlanProjectionLike;
}

export interface AgentPlanArtifactLike {
  id: string;
  plan: AgentPlanProjectionLike;
  session: { result?: unknown } | null;
  meta: { layoutPreset: string } & Record<string, unknown>;
  createdAt: Date;
  conversationId: string | null;
}

export interface ArtifactPort {
  save(
    userId: string, plan: AgentPlanProjectionLike,
    meta: { layoutPreset: string; boxSource: string; factoryRecipes: string[]; tradeOrders: string[]; operatorCount: number },
    session: Record<string, unknown>, conversationId?: string,
  ): Promise<string>;
  load(id: string, userId: string): Promise<AgentPlanArtifactLike | null>;
}

export interface SolveBillingPort {
  charge(input: { userId: string; runId: string }): Promise<{ charged: number; usageId: string | null; remainingPoints: number }>;
  refund(usageId: string): Promise<void>;
}

/** One knowledge corpus view (filesystem clone or a published `resources` policy version). */
export interface KnowledgeSource {
  /** Stable id of the corpus version; enables the short-lived catalog cache when set. */
  cacheKey?: string;
  /** `index/标题清单.md` | `index/消歧字典.json`. Must throw a user-safe Error (no absolute paths). */
  readIndex(file: "index/标题清单.md" | "index/消歧字典.json"): Promise<string>;
  /** A `docs/**\/*.md` body. Must throw a user-safe Error. */
  readDoc(relativePath: string): Promise<string>;
  loadSkill(id: string): Promise<{ id: string; title: string; content: string }>;
}

export interface KbCatalogEntry { path: string; label: string }
export interface KbRouteResult { query: string; matched: KbCatalogEntry[]; hint: string; disambiguation: unknown[] }

export interface KnowledgePort {
  forContext(ctx: ArknightsToolContext): KnowledgeSource | Promise<KnowledgeSource>;
  /** Optional hybrid retriever (pgvector + FTS + dictionary) replacing the title-bigram router. */
  search?(source: KnowledgeSource, query: string, ctx: ArknightsToolContext): Promise<KbRouteResult>;
}

export interface ToolCallTelemetry {
  userId: string; tool: string; failed: boolean; durationMs: number; inputKeys: string[];
}

export interface ArknightsToolDependencies {
  domain: DomainPort;
  skland: SklandPort;
  workspace: WorkspacePort;
  solver: SolverPort;
  artifacts: ArtifactPort;
  knowledge: KnowledgePort;
  /** Optional per-call solver charge (legacy flow). Omit when billing is settled by the model gateway. */
  billing?: SolveBillingPort;
  /** Points shown in the confirmation card. Default 1. */
  solvePoints?: number;
  /** Confirmation validity. Default 24h. */
  confirmationTtlMs?: number;
  solveTimeoutMs?: number;
  now?: () => Date;
  /** Default: one JSON line on console (parity with legacy `agent_tool_call`). */
  onToolCall?: (event: ToolCallTelemetry) => void;
  /**
   * Errors that are control flow, not tool failures (e.g. LangGraph `GraphInterrupt`), and must be re-thrown.
   * Default recognises LangGraph bubble-up errors by name.
   */
  isControlFlowError?: (error: unknown) => boolean;
}

// ───────────────────────────── Shared structural helpers ─────────────────────────────

export interface AgentScheduleContextLike {
  readonly userId: string;
  readonly conversationId: string;
  remember(id: string): void;
  read(id?: string): Promise<Record<string, unknown>>;
}

export type OperatorPool = {
  operbox: OperBoxEntry[];
  source: OperatorPoolSource;
  sourceName: string;
  masteryEnvironment?: MasteryEnvironmentObservation;
};

export interface TrainingResources {
  operators: SklandOperatorStatus[];
  inventory: SklandInventoryItem[];
  sourceName: string;
  fetchedAt: string | null;
}
