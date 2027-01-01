import "@tanstack/react-start/server-only";

import { z } from "zod";
import {
  PRESETS,
  buildBlueprint,
  factoryRecipeFor,
  tradeOrderFor,
  updateFactoryRecipe,
  updateRoomLevel,
  updateTradeOrder,
  type TradeOrder,
} from "@riic/arknights-domain/blueprint";
import type { FactoryRecipe } from "@riic/arknights-domain/factory-recipes";
import { assertOperbox } from "@riic/arknights-domain/operbox";
import type { BaseBlueprint, OperBoxEntry, RotationProfile } from "@riic/arknights-domain/types";
import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type ContractScheduleExportShiftInput,
  type ContractScheduleModel,
  type ScheduleExportRequest,
} from "@riic/contracts/solver-http";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { exportScheduleWithBackend, getSampleOperbox, runPlan } from "@riic/platform-server/infra";
import { toPublicPlanData, toPublicScheduleExportData } from "@riic/platform-server/public-plan";
import { solverTimeoutMs } from "@riic/platform-server/solver-timeout";
import { getMaaOperboxSnapshot, listSavedPlans } from "@riic/platform-server/workspace";

import type { HealthDailyReport, TrainingOperator } from "../../account-health-input.ts";
import { loadMessages } from "../../i18n/messages.ts";
import { DEFAULT_MANUAL_SHIFT_START_TIME } from "../../manual-schedule-config.ts";
import { calculateMastery, formatMasteryTime, MASTERY_ENVIRONMENTS } from "../../mastery.ts";
import { masteryInstructions } from "../../mastery-presentation.ts";
import { MCP_TOOL_CATALOG_BY_NAME, MCP_TOOL_NAMES, type McpApiPolicy, type McpToolName } from "../../mcp-policy.ts";
import { calculateRecruitment, RECRUITMENT_SOURCE, RECRUITMENT_TAGS } from "../../recruitment.ts";
import { agentKnowledgeDir } from "../agent/config.ts";
import type { AgentOperatorPool } from "../agent/calculator-tools.ts";
import { buildHealthBundle, productionPayload, reportDaySchema, type LoadedOperators, type LoadedReport } from "../agent/health-bundle.ts";
import { readKnowledgeDoc, searchKnowledgeBase } from "../agent/knowledge.ts";
import { readAgentSkill } from "../agent/knowledge-policy.ts";
import { inspectAgentOperators, inspectMasteryTarget, queryAgentSkills } from "../agent/operator-tools.ts";
import { projectPlanResult } from "../agent/plan-artifact.ts";
import { resourceSkill, type AgentResourcePolicy } from "../agent/resource-policy.ts";
import { activeAgentResources } from "../agent/resources.ts";
import { POINT_VALUE_RMB } from "../billing/config.ts";
import { latestLocalGameReport } from "../game-report-store.ts";
import { withMcpDbBudget } from "./db-gate.ts";

const FALLBACK_LAYOUT_PRESET = "243";
const DEFAULT_ROTATION: RotationProfile = "abc_12_12_12";
const SOLVE_ROTATION_PROFILES = ["abc_12_6_6", "abc_12_12_12", "main_backup_12_12"] as const;
const OUTER_SOLVE_TIMEOUT_GRACE_MS = 5_000;
const MAX_CUSTOM_OPERBOX_LENGTH = 1000;

function mcpSolveOuterTimeoutMs(): number {
  // Stay slightly above runPlan's internal solverTimeoutMs() so runPlan always kills
  // the infra-cli subprocess cleanly before this outer safety net triggers.
  return solverTimeoutMs() + OUTER_SOLVE_TIMEOUT_GRACE_MS;
}

type SolveScenario = "balanced" | "orundum" | "money";

const ORUNDUM_SCENARIOS: Partial<Record<string, {
  tradeOrders: TradeOrder[];
  manufactureRecipes: FactoryRecipe[];
  roomLevelOverrides?: Record<string, number>;
}>> = {
  "243": {
    tradeOrders: ["gold", "originium"],
    manufactureRecipes: ["gold", "gold", "battle_record", "originium"],
  },
  "333": {
    tradeOrders: ["gold", "gold", "originium"],
    manufactureRecipes: ["gold", "gold", "originium"],
  },
  "342": {
    tradeOrders: ["gold", "gold", "originium"],
    manufactureRecipes: ["gold", "gold", "gold", "originium"],
    roomLevelOverrides: { manu_1: 2, manu_2: 2, manu_4: 3, trade_3: 3 },
  },
};

const operboxEntrySchema = z.object({
  id: z.string().trim().min(1).describe("干员 ID，如 char_172_svrash"),
  name: z.string().trim().min(1).describe("干员官方中文名称"),
  elite: z.number().int().min(0).max(2).describe("精英阶段 0–2"),
  level: z.number().int().min(1).max(90).describe("当前等级 1–90"),
  own: z.boolean().describe("是否拥有该干员"),
  potential: z.number().int().min(1).max(6).describe("潜能 1–6"),
  rarity: z.number().int().min(1).max(6).describe("干员星级 1–6"),
}).strict();

const optionalOperboxSchema = z.array(operboxEntrySchema)
  .min(1)
  .max(MAX_CUSTOM_OPERBOX_LENGTH)
  .optional()
  .describe("可选：显式传入自定义干员池（与 MAA Arknights_OperBox_Export.json 兼容）；省略则按云端 MAA → 全精二示例兜底");

export interface McpToolExecutionContext {
  userId: string;
  requestId: string;
  deps: McpToolDependencies;
}

export interface McpToolDependencies {
  getMaaOperbox: (userId: string) => Promise<OperBoxEntry[] | null>;
  getSampleOperbox: () => Promise<{ operbox: OperBoxEntry[]; sourceName: string }>;
  listSavedPlans: (userId: string) => Promise<{ plans: Array<{ title: string; createdAt: string; calculationContext?: { presetLabel?: string | null } | null }> }>;
  latestLocalGameReport: (userId: string) => Promise<{ days: HealthDailyReport[]; createdAt: string } | null>;
  getResources: () => Promise<AgentResourcePolicy | undefined>;
  runPlan: typeof runPlan;
  exportSchedule: typeof exportScheduleWithBackend;
}

export const defaultMcpToolDependencies: McpToolDependencies = {
  getMaaOperbox: (userId) => withMcpDbBudget(() => getMaaOperboxSnapshot(userId)),
  getSampleOperbox: async () => {
    const sample = await getSampleOperbox();
    return { operbox: sample.operbox as OperBoxEntry[], sourceName: sample.sourceName };
  },
  listSavedPlans: (userId) => withMcpDbBudget(() => listSavedPlans(userId)),
  latestLocalGameReport: (userId) => withMcpDbBudget(() => latestLocalGameReport(userId)),
  getResources: () => withMcpDbBudget(async () => (await activeAgentResources())?.policy),
  runPlan,
  exportSchedule: exportScheduleWithBackend,
};

function scheduleModelToMaaExportShifts(
  schedule: Pick<ContractScheduleModel, "shifts">,
): ContractScheduleExportShiftInput[] {
  return schedule.shifts.map((shift) => ({
    ...(shift.name !== undefined ? { name: shift.name } : {}),
    ...(shift.periods?.length ? { periods: structuredClone(shift.periods) } : {}),
    duration_hours: shift.duration_hours,
    drone_target_room_id: shift.events?.drone_target_room_id ?? null,
    fiammetta_target: shift.events?.fiammetta_target ?? null,
    ...(typeof shift.events?.empty_recycle === "boolean" ? { empty_recycle: shift.events.empty_recycle } : {}),
    ...(shift.events?.training_assist ? { training_assist: shift.events.training_assist } : {}),
    ...(shift.maa_groups ? { maa_groups: structuredClone(shift.maa_groups) } : {}),
    rooms: shift.rooms.map((room) => ({
      room_id: room.room_id,
      facility: room.facility,
      level: room.level,
      slots: structuredClone(room.slots),
      ...(room.autofill !== undefined ? { autofill: room.autofill } : {}),
      ...(room.autofill_slots?.length ? { autofill_slots: [...room.autofill_slots] } : {}),
      ...(room.candidates?.length ? { candidates: [...room.candidates] } : {}),
      ...(room.skip !== undefined ? { skip: room.skip } : {}),
      ...(room.use_groups !== undefined ? { use_groups: room.use_groups } : {}),
      ...(room.maa_group_name !== undefined ? { maa_group_name: room.maa_group_name } : {}),
      ...(room.product !== undefined ? { product: structuredClone(room.product) } : {}),
      ...(typeof room.efficiency?.used_manual_skill_override === "number"
        ? { manual_skill_efficiency_pct: room.efficiency.used_manual_skill_override }
        : {}),
    })),
  }));
}

export interface McpToolDefinition<TInput = unknown, TPrepared = TInput> {
  name: McpToolName;
  description: string;
  inputSchema: z.ZodType<TInput>;
  prepare?: (input: TInput, ctx: McpToolExecutionContext) => Promise<TPrepared>;
  execute: (prepared: TPrepared, ctx: McpToolExecutionContext) => Promise<Record<string, unknown>>;
}

function defineMcpTool<TInput, TPrepared = TInput>(
  definition: McpToolDefinition<TInput, TPrepared>,
): McpToolDefinition<unknown, unknown> {
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema as z.ZodType<unknown>,
    prepare: definition.prepare
      ? (input, ctx) => definition.prepare!(input as TInput, ctx) as Promise<unknown>
      : undefined,
    execute: (prepared, ctx) => definition.execute(prepared as TPrepared, ctx),
  };
}

function validateCustomOperbox(raw: unknown): OperBoxEntry[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CUSTOM_OPERBOX_LENGTH) {
    throw new PublicApiError("AIC-BOX-1101", {
      message: `自定义 operbox 需为 1–${MAX_CUSTOM_OPERBOX_LENGTH} 名干员的非空数组。`,
    });
  }
  try {
    const normalized = assertOperbox(raw);
    if (normalized.length > MAX_CUSTOM_OPERBOX_LENGTH) {
      throw new Error(`干员数量不能超过 ${MAX_CUSTOM_OPERBOX_LENGTH}。`);
    }
    return normalized;
  } catch (error) {
    throw new PublicApiError("AIC-BOX-1101", {
      message: error instanceof Error ? error.message : "干员数据无效，请检查 operbox。",
      cause: error,
    });
  }
}

async function loadMcpOperatorPool(
  ctx: McpToolExecutionContext,
  customOperbox?: unknown,
): Promise<AgentOperatorPool & { source: "maa" | "sample"; customProvided?: boolean }> {
  if (customOperbox !== undefined) {
    const validated = validateCustomOperbox(customOperbox);
    return { operbox: validated, source: "maa", sourceName: "自定义传入干员池", customProvided: true };
  }
  try {
    const maa = await ctx.deps.getMaaOperbox(ctx.userId);
    if (maa && maa.length > 0) {
      return { operbox: maa, source: "maa", sourceName: "MAA 上传干员池（云端工作区）" };
    }
  } catch {
    // Cloud MAA unavailable: fall back to sample roster.
  }
  const sample = await ctx.deps.getSampleOperbox();
  return { operbox: sample.operbox, source: "sample", sourceName: sample.sourceName || "全精二示例干员池" };
}

function operboxStats(operbox: OperBoxEntry[]) {
  const byRarity = new Map<number, number>();
  let elite2 = 0;
  for (const entry of operbox) {
    if (entry.own) byRarity.set(entry.rarity, (byRarity.get(entry.rarity) ?? 0) + 1);
    if (entry.own && entry.elite === 2) elite2 += 1;
  }
  const elite2SixStarNames = operbox
    .filter((entry) => entry.own && entry.elite === 2 && entry.rarity === 6)
    .map((entry) => entry.name);
  return {
    owned: [...byRarity.values()].reduce((sum, count) => sum + count, 0),
    elite2,
    byRarity: Object.fromEntries(
      [...byRarity.entries()].sort((a, b) => b[0] - a[0]).map(([rarity, count]) => [`star${rarity}`, count]),
    ),
    elite2SixStarNames,
  };
}

function applyScenario(
  layout: BaseBlueprint,
  presetLabel: string,
  scenario: SolveScenario,
): { layout: BaseBlueprint; scenarioNote: string } {
  if (scenario === "orundum") {
    const config = ORUNDUM_SCENARIOS[presetLabel];
    if (!config) {
      return {
        layout,
        scenarioNote: `${presetLabel} 布局当前没有标准搓玉默认配置，已沿用布局默认配方；如需内置搓玉配置请换 243/333/342 布局或显式指定 manufactureRecipes/tradeOrders。`,
      };
    }
    let next = layout;
    for (const [roomId, level] of Object.entries(config.roomLevelOverrides ?? {})) {
      next = updateRoomLevel(next, roomId, level);
    }
    const factoryRooms = next.rooms.filter((room) => room.kind === "factory");
    for (const [index, recipe] of config.manufactureRecipes.entries()) {
      const room = factoryRooms[index];
      if (room) next = updateFactoryRecipe(next, room.id, recipe);
    }
    const tradeRooms = next.rooms.filter((room) => room.kind === "trade_post");
    for (const [index, order] of config.tradeOrders.entries()) {
      const room = tradeRooms[index];
      if (room) next = updateTradeOrder(next, room.id, order);
    }
    return { layout: next, scenarioNote: "搓玉默认配置已应用（贸易线 + 碎片线已配齐）。" };
  }
  if (scenario === "money") {
    let next = layout;
    const factoryRooms = next.rooms.filter((room) => room.kind === "factory");
    for (const room of factoryRooms) next = updateFactoryRecipe(next, room.id, "gold");
    const tradeRooms = next.rooms.filter((room) => room.kind === "trade_post");
    for (const room of tradeRooms) next = updateTradeOrder(next, room.id, "gold");
    return { layout: next, scenarioNote: "产钱配置已应用：全部贸易站龙门商法、全部制造站产赤金。" };
  }
  return { layout, scenarioNote: "沿用布局默认配方。" };
}

async function resolveMcpSolveDefaults(ctx: McpToolExecutionContext): Promise<{
  layoutPreset: string;
  layoutSource: "saved_plan" | "fallback";
  boxSource: "maa" | "sample";
}> {
  let layoutPreset: string | null = null;
  let layoutSource: "saved_plan" | "fallback" = "fallback";
  let boxSource: "maa" | "sample" = "sample";
  try {
    const maa = await ctx.deps.getMaaOperbox(ctx.userId);
    if (maa && maa.length > 0) boxSource = "maa";
  } catch {
    // Cloud MAA unavailable -> sample.
  }
  try {
    const plans = await ctx.deps.listSavedPlans(ctx.userId);
    const label = plans.plans[0]?.calculationContext?.presetLabel ?? null;
    if (label && PRESETS.some((preset) => preset.label === label)) {
      layoutPreset = label;
      layoutSource = "saved_plan";
    }
  } catch {
    // Saved plans unavailable -> fallback 243.
  }
  return { layoutPreset: layoutPreset ?? FALLBACK_LAYOUT_PRESET, layoutSource, boxSource };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  // Attach a no-op rejection handler so a late rejection after timeout never triggers unhandledRejection.
  void promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new PublicApiError("AIC-PLAN-3003")), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function assertValidKnowledgeReadPath(relativePath: string): void {
  if (
    !relativePath.startsWith("docs/")
    || relativePath.includes("\\")
    || relativePath.split("/").includes("..")
    || !relativePath.toLowerCase().endsWith(".md")
  ) {
    throw new PublicApiError("AIC-REQ-1001", {
      message: "知识库路径无效：必须以 docs/ 开头、以 .md 结尾且不包含路径穿越片段（.. 或 \\）。",
    });
  }
}

function mapKnowledgeToolError(error: unknown, kind: "kb_read" | "load_agent_skill"): PublicApiError {
  if (error instanceof PublicApiError) return error;
  const raw = error instanceof Error ? error.message : "";
  if (kind === "kb_read") {
    if (raw.includes("仅可读取") || raw.includes("路径越界") || raw.includes("只能读取") || raw.includes("无效正文偏移")) {
      return new PublicApiError("AIC-REQ-1001", { message: raw, cause: error });
    }
    if (raw.includes("不存在") || raw.includes("无法读取")) {
      return new PublicApiError("AIC-DATA-8004", { message: raw, cause: error });
    }
  } else if (kind === "load_agent_skill") {
    if (raw.includes("尚未启用") || raw.includes("不存在") || raw.includes("未找到")) {
      return new PublicApiError("AIC-DATA-8004", { message: raw || "该任务指引不存在或尚未启用。", cause: error });
    }
  }
  return new PublicApiError("AIC-DATA-8002", {
    message: raw || "知识服务暂不可用，请稍后重试。",
    cause: error,
  });
}

const resolveOperatorInputSchema = z.object({
  query: z.string().trim().min(1).max(80).describe("干员名称、简称、英文名、拼音或干员 ID"),
  operbox: optionalOperboxSchema,
}).strict();

const querySkillsInputSchema = z.object({
  query: z.string().trim().min(1).max(120).describe("干员名或 ID、技能名或效果关键词，如 孑、订单效率、赤金、生产力"),
  tag: z.string().trim().min(1).max(60).optional().describe("可选标签过滤，如 生产力、订单效率、心情消耗"),
  limit: z.number().int().min(1).max(30).optional().describe("返回条数上限，默认 12，最大 30"),
}).strict();

const kbRouteInputSchema = z.object({
  question: z.string().trim().min(1).max(300).describe("问题或主题关键词，如 搓玉、源石碎片、无人机折算"),
}).strict();

const kbReadInputSchema = z.object({
  path: z.string().trim().min(1).max(300).describe("知识库内相对路径（来自 kb_route），如 docs/1-基础设定/资源体系/产出常数表.md"),
  offset: z.number().int().min(0).max(2_000_000).optional().describe("分页续读偏移量，使用上次返回的 nextOffset"),
}).strict();

const loadAgentSkillInputSchema = z.object({
  id: z.string().trim().min(1).max(80).describe("已启用的任务指引 ID"),
}).strict();

const previewSolveDefaultsInputSchema = z.object({
  scene: z.enum(["balanced", "orundum", "money"]).optional().describe("场景：balanced=常规、orundum=搓玉、money=纯产钱；默认 balanced"),
}).strict();

const diagnoseAccountInputSchema = z.object({
  operators: z.array(z.string().trim().min(1).max(80)).max(30).optional().describe("需要核对持有与练度的干员规范名或 ID（最多 30 个）"),
}).strict();

const recruitmentTagNames = RECRUITMENT_TAGS.map((tag) => tag.zh) as [string, ...string[]];
const calculateRecruitmentInputSchema = z.object({
  tags: z.array(z.enum(recruitmentTagNames)).min(1).max(5).describe("公招界面 1–5 个词条名称"),
  minutes: z.number().int().min(60).max(540).multipleOf(10).optional().describe("招聘分钟数（60–540，步长 10），默认 540"),
  fourStarOnly: z.boolean().optional().describe("是否仅返回最低四星及以上的组合"),
  missingOnly: z.boolean().optional().describe("是否仅返回包含未拥有干员的组合（示例池时不启用）"),
  operbox: optionalOperboxSchema,
}).strict();

const calculateMasteryInputSchema = z.object({
  targetOperator: z.string().trim().min(1).max(80).describe("目标干员名称、简称或 ID"),
  current: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional().describe("当前专精等级，默认 0"),
  target: z.union([z.literal(1), z.literal(2), z.literal(3)]).describe("目标专精等级，必须高于当前等级"),
  controlBonus: z.boolean().optional().describe("中枢 +5% 专精提速加成，默认 true"),
  bufferMinutes: z.number().min(0).max(1440).optional().describe("减半教官换人余量（分钟），默认 1"),
  environment: z.object(
    Object.fromEntries(
      Object.entries(MASTERY_ENVIRONMENTS).map(([key, config]) => [
        key,
        z.number().int().min(0).max(config.max ?? 10_000).optional().describe(config.label),
      ]),
    ),
  ).strict().optional().describe("可选环境加成人数或点数，未指定项按 0 计算"),
  operbox: optionalOperboxSchema,
}).strict().refine((value) => value.target > (value.current ?? 0), {
  message: "目标专精等级必须高于当前专精等级。",
  path: ["target"],
});

const analyzeDailyProductionInputSchema = z.object({
  reportDays: z.array(reportDaySchema).length(3).optional().describe("三日报表数值（最旧在前）；省略则读取本地保存报表"),
}).strict();

const solveScheduleInputSchema = z.object({
  layoutPreset: z.enum(["243", "153", "333", "252", "342"]).optional().describe("基建布局预设；省略按最近保存排班 → 243 兜底"),
  boxSource: z.enum(["maa", "sample", "custom"]).optional().describe("干员来源：maa=云端 MAA、sample=全精二示例、custom=使用传入的 operbox；传入 operbox 时自动为 custom"),
  operbox: optionalOperboxSchema,
  scene: z.enum(["balanced", "orundum", "money"]).optional().describe("场景默认配方：balanced=常规、orundum=搓玉、money=纯产钱；默认 balanced"),
  rotation: z.enum(SOLVE_ROTATION_PROFILES).optional().describe("换班节奏：abc_12_12_12（默认）、abc_12_6_6、main_backup_12_12"),
  manufactureRecipes: z.array(z.enum(["gold", "battle_record", "originium"])).max(6).optional().describe("制造站配方顺序覆盖：gold / battle_record / originium"),
  tradeOrders: z.array(z.enum(["gold", "originium"])).max(6).optional().describe("贸易站订单顺序覆盖：gold / originium"),
  fiammettaEnable: z.boolean().optional().describe("是否启用菲亚梅塔换班，默认 false"),
  includeMaa: z.boolean().optional().describe("是否在返回中附带经过白名单清洗的 MAA 排班 JSON，默认 false"),
}).strict();

type PreparedSolveInput = {
  presetLabel: string;
  layout: BaseBlueprint;
  layoutSource: "explicit" | "saved_plan" | "fallback";
  scenario: SolveScenario;
  scenarioNote: string;
  factoryRecipes: FactoryRecipe[];
  tradeOrders: TradeOrder[];
  boxSource: "custom" | "maa" | "sample";
  operbox: OperBoxEntry[];
  sourceName: string;
  rotation: RotationProfile;
  fiammettaEnable: boolean;
  includeMaa: boolean;
};

const TOOL_DEFINITIONS: Record<McpToolName, McpToolDefinition<unknown, unknown>> = {
  resolve_operator: defineMcpTool({
    name: "resolve_operator",
    description: "查询站内干员规范身份、别名消歧与专精资格；不查技能机制。",
    inputSchema: resolveOperatorInputSchema,
    prepare: async (input) => {
      if (input.operbox !== undefined) validateCustomOperbox(input.operbox);
      return input;
    },
    execute: async (input, ctx) => {
      const pool = await loadMcpOperatorPool(ctx, input.operbox);
      return await inspectMasteryTarget(pool, input.query) as unknown as Record<string, unknown>;
    },
  }),

  query_skills: defineMcpTool({
    name: "query_skills",
    description: "按干员名/ID、技能名、效果关键词或标签查询《明日方舟》基建技能原文、标签与解锁练度。",
    inputSchema: querySkillsInputSchema,
    execute: async (input) => {
      return queryAgentSkills(input) as unknown as Record<string, unknown>;
    },
  }),

  kb_route: defineMcpTool({
    name: "kb_route",
    description: "基建公开知识库导诊：按关键词检索最相关的文档路径与别名消歧条目。",
    inputSchema: kbRouteInputSchema,
    execute: async (input, ctx) => {
      const resources = await ctx.deps.getResources();
      return await searchKnowledgeBase(input.question, resources) as unknown as Record<string, unknown>;
    },
  }),

  kb_read: defineMcpTool({
    name: "kb_read",
    description: "分页读取公开基建知识库 Markdown 文档正文（每页 16K 字符，可用 offset 续读）。",
    inputSchema: kbReadInputSchema,
    prepare: async (input) => {
      assertValidKnowledgeReadPath(input.path);
      return input;
    },
    execute: async (input, ctx) => {
      assertValidKnowledgeReadPath(input.path);
      const resources = await ctx.deps.getResources();
      try {
        return await readKnowledgeDoc(input.path, input.offset, resources) as unknown as Record<string, unknown>;
      } catch (error) {
        throw mapKnowledgeToolError(error, "kb_read");
      }
    },
  }),

  load_agent_skill: defineMcpTool({
    name: "load_agent_skill",
    description: "按 ID 加载已启用的基建分析任务指引（仅白名单文档）。",
    inputSchema: loadAgentSkillInputSchema,
    execute: async (input, ctx) => {
      const resources = await ctx.deps.getResources();
      try {
        return (resources ? resourceSkill(resources, input.id) : await readAgentSkill(agentKnowledgeDir(), input.id)) as unknown as Record<string, unknown>;
      } catch (error) {
        throw mapKnowledgeToolError(error, "load_agent_skill");
      }
    },
  }),

  preview_solve_defaults: defineMcpTool({
    name: "preview_solve_defaults",
    description: "只读预览排班求解的默认配置（布局预设、干员来源、换班节奏、菲亚梅塔与场景配方），不占求解器算力。",
    inputSchema: previewSolveDefaultsInputSchema,
    execute: async (input, ctx) => {
      const defaults = await resolveMcpSolveDefaults(ctx);
      const presetLabel = defaults.layoutPreset;
      const preset = PRESETS.find((candidate) => candidate.label === presetLabel);
      const scenario: SolveScenario = input.scene ?? "balanced";
      let layout = preset ? buildBlueprint(preset) : null;
      let scenarioNote = "沿用布局默认配方。";
      if (layout) {
        const applied = applyScenario(layout, presetLabel, scenario);
        layout = applied.layout;
        scenarioNote = applied.scenarioNote;
      }
      return {
        layoutPreset: presetLabel,
        layoutSource: defaults.layoutSource === "saved_plan" ? "来自最近一次保存的排班" : "未找到历史排班，使用默认值 243",
        boxSource: defaults.boxSource,
        boxSourceNote: defaults.boxSource === "maa"
          ? "干员数据来自云端工作区 MAA 文件"
          : "云端未找到 MAA 文件，默认将改用全精二示例 Box；也可通过 operbox 参数显式传入个人干员池",
        rotation: DEFAULT_ROTATION,
        rotationNote: "默认换班节奏 abc_12_12_12（三班 12/12/12 小时，一天两换）",
        fiammettaEnable: false,
        scenario,
        factoryRecipes: layout ? layout.rooms.filter((room) => room.kind === "factory").map((room) => factoryRecipeFor(room)) : [],
        tradeOrders: layout ? layout.rooms.filter((room) => room.kind === "trade_post").map((room) => tradeOrderFor(room)) : [],
        scenarioNote,
      };
    },
  }),

  diagnose_account: defineMcpTool({
    name: "diagnose_account",
    description: "查看当前账号在云端工作区的 MAA 干员池概览、指定干员持有/练度与最近保存的排班（不读取浏览器森空岛 Cookie）。",
    inputSchema: diagnoseAccountInputSchema,
    execute: async (input, ctx) => {
      const pool = await loadMcpOperatorPool(ctx);
      let savedPlans: Array<{ title: string; createdAt: string; layoutLabel: string | null }> = [];
      try {
        const plans = await ctx.deps.listSavedPlans(ctx.userId);
        savedPlans = plans.plans.slice(0, 3).map((plan) => ({
          title: plan.title,
          createdAt: plan.createdAt,
          layoutLabel: plan.calculationContext?.presetLabel ?? null,
        }));
      } catch {
        savedPlans = [];
      }
      return {
        operators: inspectAgentOperators(pool, input.operators ?? []),
        operatorPool: {
          source: pool.source,
          sourceName: pool.sourceName,
          isSample: pool.source === "sample",
          ...operboxStats(pool.operbox),
        },
        skland: {
          connected: false,
          reason: "外部 API 通道暂不读取浏览器森空岛会话，已自动按云端 MAA → 示例干员池兜底。",
        },
        savedPlans,
      };
    },
  }),

  calculate_recruitment: defineMcpTool({
    name: "calculate_recruitment",
    description: "公招词条计算：枚举 1–5 个词条的组合、最低保底星级与候选干员，支持传入自定义 operbox。",
    inputSchema: calculateRecruitmentInputSchema,
    prepare: async (input) => {
      if (input.operbox !== undefined) validateCustomOperbox(input.operbox);
      return input;
    },
    execute: async (input, ctx) => {
      const pool = await loadMcpOperatorPool(ctx, input.operbox);
      const minutes = input.minutes ?? 540;
      const tags = [...new Set(input.tags)].map((name) => RECRUITMENT_TAGS.find((tag) => tag.zh === name)!.id);
      const personalPool = pool.source === "sample" ? null : pool.operbox;
      const results = calculateRecruitment(tags, minutes, personalPool).filter((result) =>
        (!input.fourStarOnly || result.minimumRarity >= 4)
        && (!input.missingOnly || personalPool === null || (result.missingCount ?? 0) > 0),
      );
      return {
        source: pool.customProvided ? "custom" : pool.source,
        sourceName: pool.sourceName,
        isSample: pool.source === "sample",
        minutes,
        ownershipKnown: personalPool !== null,
        missingFilterApplied: Boolean(input.missingOnly) && personalPool !== null,
        dataSource: RECRUITMENT_SOURCE,
        assumptions: "最低星级以有效词条全部保留为前提，不代表抽取概率；示例干员池不用于判断个人拥有状态。",
        results: results.map((result) => ({
          tags: result.tags.map((id) => RECRUITMENT_TAGS.find((tag) => tag.id === id)!.zh),
          minimumRarity: result.minimumRarity,
          missingCount: result.missingCount,
          operators: result.operators.map(({ id, name, rarity, ownership }) => ({ id, name, rarity, ownership })),
        })),
      };
    },
  }),

  calculate_mastery: defineMcpTool({
    name: "calculate_mastery",
    description: "单技能专精训练计算：返回省操作与极速两套教官方案及换人时间线，支持传入自定义 operbox 与环境参数。",
    inputSchema: calculateMasteryInputSchema,
    prepare: async (input) => {
      if (input.operbox !== undefined) validateCustomOperbox(input.operbox);
      return input;
    },
    execute: async (input, ctx) => {
      const pool = await loadMcpOperatorPool(ctx, input.operbox);
      const identity = await inspectMasteryTarget(pool, input.targetOperator);
      if ("error" in identity) return identity as unknown as Record<string, unknown>;
      const target = identity.operator;
      const settings = {
        current: input.current ?? 0,
        target: input.target,
        controlBonus: input.controlBonus ?? true,
        bufferMinutes: input.bufferMinutes ?? 1,
        environment: Object.fromEntries(
          Object.keys(MASTERY_ENVIRONMENTS).map((key) => [key, input.environment?.[key] ?? 0]),
        ),
      };
      const result = calculateMastery({ operbox: pool.operbox, targetId: target.id, ...settings });
      await loadMessages("zh-CN", ["mastery_presentation"]);
      const project = (plan: typeof result.simple) => ({
        ...plan,
        totalTime: formatMasteryTime(plan.totalSeconds),
        instructions: masteryInstructions(plan, "zh-CN"),
      });
      return {
        source: pool.customProvided ? "custom" : pool.source,
        sourceName: pool.sourceName,
        isSample: pool.source === "sample",
        targetOperator: { id: target.id, name: target.name },
        settings,
        targetStatus: { ownershipKnown: identity.ownershipKnown, own: identity.own, elite: identity.elite },
        warnings: identity.warnings,
        targetAssumptions: identity.targetAssumptions,
        settingsSources: {
          controlBonus: input.controlBonus !== undefined ? "手动指定" : "默认值",
          environment: Object.fromEntries(
            Object.keys(MASTERY_ENVIRONMENTS).map((key) => [key, input.environment?.[key] !== undefined ? "手动指定" : "默认值"]),
          ),
        },
        simple: project(result.simple),
        fast: project(result.fast),
        savedSeconds: Math.max(0, result.simple.totalSeconds - result.fast.totalSeconds),
        assumptions: "按目标干员已获得且精二、教官心情充足、材料与训练室等级齐备计算；环境加成需全程保持。",
      };
    },
  }),

  analyze_daily_production: defineMcpTool({
    name: "analyze_daily_production",
    description: "基建三日报表日产出分析：评估产能档位、钱书比与赤金每日净盈亏；支持传入 3 天 reportDays 或读取本地已保存报表。",
    inputSchema: analyzeDailyProductionInputSchema,
    execute: async (input, ctx) => {
      let report: LoadedReport = null;
      if (input.reportDays?.length) {
        report = { days: input.reportDays as HealthDailyReport[], source: "conversation" };
      } else {
        try {
          const saved = await ctx.deps.latestLocalGameReport(ctx.userId);
          if (saved) report = { days: saved.days, source: "saved", createdAt: saved.createdAt };
        } catch {
          report = null;
        }
      }
      const pool = await loadMcpOperatorPool(ctx);
      const operators: LoadedOperators = {
        items: pool.operbox as TrainingOperator[],
        source: pool.source,
        sourceName: pool.sourceName,
      };
      const bundle = buildHealthBundle({
        inventory: { ok: false, reason: "外部 API 通道未读取森空岛仓库库存，仅输出基于三日报表与干员池的产出分析。" },
        operators,
        report,
      });
      return productionPayload(bundle) as unknown as Record<string, unknown>;
    },
  }),

  solve_schedule: defineMcpTool({
    name: "solve_schedule",
    description: "调用站内排班求解器计算基建轮班方案、预估日均产出与练卡建议；支持传入自定义 operbox 与可选返回白名单 MAA JSON。",
    inputSchema: solveScheduleInputSchema,
    prepare: async (input, ctx): Promise<PreparedSolveInput> => {
      const defaults = await resolveMcpSolveDefaults(ctx);
      const presetLabel = input.layoutPreset ?? defaults.layoutPreset;
      const preset = PRESETS.find((candidate) => candidate.label === presetLabel);
      if (!preset) {
        throw new PublicApiError("AIC-LAYOUT-1201", { message: `未知基建布局预设：${presetLabel}。` });
      }
      let layout: BaseBlueprint = buildBlueprint(preset);
      const scenario: SolveScenario = input.scene ?? "balanced";
      const applied = applyScenario(layout, presetLabel, scenario);
      layout = applied.layout;

      if (input.manufactureRecipes?.length) {
        const factoryRooms = layout.rooms.filter((room) => room.kind === "factory");
        for (const [index, recipe] of input.manufactureRecipes.entries()) {
          const room = factoryRooms[index];
          if (room) layout = updateFactoryRecipe(layout, room.id, recipe as FactoryRecipe);
        }
      }
      if (input.tradeOrders?.length) {
        const tradeRooms = layout.rooms.filter((room) => room.kind === "trade_post");
        for (const [index, order] of input.tradeOrders.entries()) {
          const room = tradeRooms[index];
          if (room) layout = updateTradeOrder(layout, room.id, order as TradeOrder);
        }
      }

      const resolvedBoxSource: "custom" | "maa" | "sample" = input.operbox !== undefined
        ? "custom"
        : (input.boxSource ?? defaults.boxSource);

      let operbox: OperBoxEntry[];
      let sourceName: string;
      if (resolvedBoxSource === "custom") {
        if (input.operbox === undefined) {
          throw new PublicApiError("AIC-BOX-1101", { message: "boxSource 为 custom 时必须提供 operbox 数组。" });
        }
        operbox = validateCustomOperbox(input.operbox);
        sourceName = "自定义传入干员池";
      } else if (resolvedBoxSource === "maa") {
        let maa: OperBoxEntry[] | null = null;
        try {
          maa = await ctx.deps.getMaaOperbox(ctx.userId);
        } catch (error) {
          throw new PublicApiError("AIC-BOX-1101", {
            message: "云端工作区 MAA 干员池当前不可用，请传入 operbox 参数或改用 sample 来源。",
            cause: error,
          });
        }
        if (!maa || maa.length === 0) {
          throw new PublicApiError("AIC-BOX-1101", {
            message: "云端工作区没有可用的 MAA 干员池，请先在网站上传 MAA 文件、传入 operbox 参数或改用 sample 来源。",
          });
        }
        operbox = maa;
        sourceName = "MAA 上传（云端工作区）";
      } else {
        const sample = await ctx.deps.getSampleOperbox();
        operbox = sample.operbox;
        sourceName = sample.sourceName || "全精二示例干员池";
      }

      const factoryRecipes = layout.rooms.filter((room) => room.kind === "factory").map((room) => factoryRecipeFor(room));
      const tradeOrders = layout.rooms.filter((room) => room.kind === "trade_post").map((room) => tradeOrderFor(room));
      return {
        presetLabel: preset.label,
        layout,
        layoutSource: input.layoutPreset ? "explicit" : defaults.layoutSource,
        scenario,
        scenarioNote: applied.scenarioNote,
        factoryRecipes,
        tradeOrders,
        boxSource: resolvedBoxSource,
        operbox,
        sourceName,
        rotation: input.rotation ?? DEFAULT_ROTATION,
        fiammettaEnable: input.fiammettaEnable ?? false,
        includeMaa: input.includeMaa === true,
      };
    },
    execute: async (prepared, ctx) => {
      const runResult = await withTimeout(
        ctx.deps.runPlan({
          layout: prepared.layout,
          operbox: prepared.operbox,
          sourceName: prepared.sourceName,
          rotation: prepared.rotation,
          fiammettaEnable: prepared.fiammettaEnable,
          dataOwnerTag: null,
        }),
        mcpSolveOuterTimeoutMs(),
      );
      const publicResult = toPublicPlanData(
        runResult,
        { layoutLabel: prepared.presetLabel, sourceName: prepared.sourceName, layout: prepared.layout },
        ctx.requestId,
      );
      const projected = projectPlanResult(publicResult, prepared.layout);
      let maaExport: ReturnType<typeof toPublicScheduleExportData> | null = null;
      if (prepared.includeMaa) {
        const schedule = publicResult.schedule;
        const exportPayload: ScheduleExportRequest = {
          contract_version: SOLVER_HTTP_CONTRACT_VERSION,
          target_format: "maa",
          source_kind: "calculator",
          layout: prepared.layout as unknown as ScheduleExportRequest["layout"],
          shifts: scheduleModelToMaaExportShifts(schedule),
          rotation_mode: schedule.rotation_mode,
          execution_complete: schedule.execution_complete,
          ...(schedule.profile_key ? { profile_key: schedule.profile_key } : {}),
          preserve_fresh_candidates: true,
          ...(schedule.schedule_mode ? { schedule_mode: schedule.schedule_mode } : {}),
          start_time: typeof schedule.start_time === "string" && schedule.start_time.trim().length > 0
            ? schedule.start_time.trim()
            : DEFAULT_MANUAL_SHIFT_START_TIME,
          fiammetta_enabled: schedule.shifts.some((shift) => Boolean(shift.events?.fiammetta_applied || shift.events?.fiammetta_target)),
          ...(schedule.dorm_locks?.length ? { dorm_locks: schedule.dorm_locks } : {}),
          options: {
            strict_operator_order: false,
            allow_replacement_sort: false,
          },
        };
        const rawExport = await withTimeout(
          ctx.deps.exportSchedule(exportPayload),
          mcpSolveOuterTimeoutMs(),
        );
        const sanitizedExport = toPublicScheduleExportData(rawExport);
        if (!sanitizedExport.maa_document) {
          throw new PublicApiError("AIC-PLAN-3004");
        }
        maaExport = sanitizedExport;
      }
      return {
        solved: true,
        defaultsApplied: {
          layoutPreset: prepared.presetLabel,
          layoutSource: prepared.layoutSource,
          boxSource: prepared.boxSource,
          rotation: prepared.rotation,
          scenario: prepared.scenario,
          scenarioNote: prepared.scenarioNote,
        },
        factoryRecipes: prepared.factoryRecipes,
        tradeOrders: prepared.tradeOrders,
        boxSource: prepared.boxSource,
        operatorCount: prepared.operbox.length,
        plan: projected,
        ...(publicResult.schedule.warnings?.length ? { warnings: publicResult.schedule.warnings } : {}),
        ...(maaExport
          ? {
              maa: maaExport.maa_document,
              ...(maaExport.lossy_notes?.length ? { maaLossyNotes: maaExport.lossy_notes } : {}),
            }
          : {}),
      };
    },
  }),
};

export function getMcpToolDefinition(name: McpToolName): McpToolDefinition {
  return TOOL_DEFINITIONS[name];
}

export function listPublicMcpToolDescriptors(policy: McpApiPolicy) {
  return {
    version: "v1" as const,
    pointValueRmb: POINT_VALUE_RMB,
    tools: MCP_TOOL_NAMES
      .filter((name) => policy.tools[name].enabled)
      .map((name) => {
        const meta = MCP_TOOL_CATALOG_BY_NAME[name];
        const def = TOOL_DEFINITIONS[name];
        const entry = policy.tools[name];
        const rawJsonSchema = z.toJSONSchema(def.inputSchema, { target: "draft-7" }) as Record<string, unknown>;
        delete rawJsonSchema.$schema;
        return {
          name,
          title: meta.titleZh,
          titleEn: meta.titleEn,
          description: def.description,
          category: meta.category,
          inputSchema: rawJsonSchema,
          pricing: {
            points: entry.points,
            currency: "points" as const,
          },
          limits: {
            maxConcurrentPerUser: entry.maxConcurrentPerUser,
            rateLimitCount: entry.rateLimitCount,
            rateLimitWindowSeconds: entry.rateLimitWindowSeconds,
          },
          annotations: {
            readOnlyHint: meta.readOnlyHint,
            idempotentHint: meta.idempotentHint,
            supportsCustomOperbox: meta.supportsCustomOperbox,
          },
        };
      }),
  };
}
