import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { tool } from "ai";
import { z } from "zod";
import {
  PRESETS, buildBlueprint, factoryRecipeFor, productLabel, roomKindLabel, tradeOrderFor, updateFactoryRecipe, updateRoomLevel, updateTradeOrder,
} from "@riic/arknights-domain/blueprint";
import type { TradeOrder } from "@riic/arknights-domain/blueprint";
import type { FactoryRecipe } from "@riic/arknights-domain/factory-recipes";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";

import { runtimeFor, type ToolRuntime } from "./runtime.ts";
import { scheduleGoldBalance } from "./schedule-context.ts";
import type {
  ArknightsToolContext, ArknightsToolDependencies, ArknightsToolsetDefinition, ScheduleConfirmationDecision,
  ScheduleConfirmationPatch, ScheduleConfirmationPayload, ToolConfirmationSpec,
} from "./types.ts";

// ───────────────────────────── Constants & schemas ─────────────────────────────

export const LAYOUT_PRESETS = ["243", "153", "333", "252", "342"] as const;
export const ROTATION_OPTIONS = ["single_24", "abc_12_6_6", "abc_12_12_12", "main_backup_12_12"] as const;
export const SOLVE_SCENES = ["balanced", "orundum", "money"] as const;
export const BOX_SOURCES = ["skland", "maa", "sample"] as const;

type SolveScenario = (typeof SOLVE_SCENES)[number];
type BoxSource = (typeof BOX_SOURCES)[number];

const FALLBACK_LAYOUT_PRESET = "243";
export const DEFAULT_ROTATION = "abc_12_12_12";
const DEFAULT_SOLVE_TIMEOUT_MS = 180_000;
const DEFAULT_CONFIRMATION_TTL_MS = 24 * 60 * 60 * 1000;

export const scheduleConfirmationPatchSchema = z.object({
  layout: z.enum(LAYOUT_PRESETS).optional(),
  rotation: z.enum(ROTATION_OPTIONS).optional(),
  boxSource: z.enum(BOX_SOURCES).optional(),
  recipe: z.enum(SOLVE_SCENES).optional(),
  fiammettaEnable: z.boolean().optional(),
}).strict();

/** Validates the (untrusted) resume value handed back by the host / LangGraph `Command({ resume })`. */
export const scheduleConfirmationDecisionSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("confirm") }),
  z.object({ decision: z.literal("modify"), patch: scheduleConfirmationPatchSchema }),
  z.object({ decision: z.literal("cancel") }),
]);

export const SCHEDULE_CONFIRMATION_REQUIRED = "confirmation_required" as const;

export interface ScheduleConfirmationRequired {
  solved: false;
  status: typeof SCHEDULE_CONFIRMATION_REQUIRED;
  confirmation: ScheduleConfirmationPayload;
  message: string;
}

/** Lets the graph/host detect the suspend marker in a `solve_schedule` tool output and call `interrupt(payload)`. */
export function isScheduleConfirmationRequired(output: unknown): output is ScheduleConfirmationRequired {
  return !!output && typeof output === "object" && (output as { status?: unknown }).status === SCHEDULE_CONFIRMATION_REQUIRED
    && typeof (output as { confirmation?: unknown }).confirmation === "object";
}

const solveInputSchema = z.object({
  layoutPreset: z.enum(LAYOUT_PRESETS).optional().describe("布局预设：贸易/制造/发电站数量。省略则自动推断（游戏内布局 → 最近排班 → 默认 243）"),
  boxSource: z.enum(BOX_SOURCES).optional().describe("干员数据来源：skland=用户森空岛同步，maa=最近上传的 MAA 文件，sample=全精二示例。省略则按森空岛 → MAA → 示例 Box 三级降级"),
  scene: z.enum(SOLVE_SCENES).optional().describe("场景默认配方：balanced=常规（沿用布局默认配方）、orundum=搓玉（仅 243/333/342 默认配齐碎片线+贸易线两条；153/252 无搓玉默认，沿用布局默认配方且不含碎片线）、money=纯产钱（全贸易站龙门商法+全制造站赤金）。用户提到搓玉/合成玉必选 orundum；提到纯产钱/产龙门币必选 money。省略为 balanced"),
  rotation: z.enum(ROTATION_OPTIONS).optional().describe(
    "换班节奏：single_24=单班不换（单班 24 小时）、abc_12_12_12=一天两换（三班 12/12/12 小时，默认）、abc_12_6_6=一天三换（三班 12/6/6 小时）、main_backup_12_12=主备轮换（两班 12/12 小时）。省略为 abc_12_12_12",
  ),
  manufactureRecipes: z.array(z.enum(["gold", "battle_record", "originium"])).optional().describe(
    "制造站配方，按制造站顺序给定：gold=贵金属（产赤金）、battle_record=作战记录（产经验）、originium=源石碎片（搓玉用）。省略时按场景取默认：balanced 沿用布局默认配方（243 为 2 赤金＋2 作战记录）、money 全部产赤金、orundum 仅 243/333/342 有搓玉默认（依次为 2 赤金＋1 作战记录＋1 源石碎片、2 赤金＋1 源石碎片、3 赤金＋1 源石碎片；153/252 沿用布局默认配方、不含碎片线，需搓玉时必须显式传入）。",
  ),
  tradeOrders: z.array(z.enum(["gold", "originium"])).optional().describe(
    "贸易站订单，按贸易站顺序给定：gold=龙门商法（订单产龙门币）、originium=开采协力（提交源石碎片换合成玉）。搓玉必须至少一座贸易站设为 originium，否则碎片换不成玉。243 布局示例：[\"originium\",\"gold\"]。注意 Lv.3 贸易站才能用开采协力；等级不足 3 的贸易站会保持原订单且不报错，调用后需核对返回的 tradeOrders 确认已生效。省略则按场景或预设。",
  ),
  fiammettaEnable: z.boolean().optional().describe("是否启用菲亚梅塔换班加成，默认 false"),
});

type SolveInput = z.infer<typeof solveInputSchema>;

/** 搓玉场景默认配方（按布局预设）。153/252 没有搓玉默认配置。 */
const ORUNDUM_SCENARIOS: Partial<Record<string, { tradeOrders: TradeOrder[]; manufactureRecipes: FactoryRecipe[]; roomLevelOverrides?: Record<string, number> }>> = {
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

interface SolveDefaults {
  layoutPreset: string;
  layoutSource: "skland_layout" | "saved_plan" | "fallback";
  boxSource: BoxSource;
}

const LAYOUT_SOURCE_LABELS: Record<SolveDefaults["layoutSource"], string> = {
  skland_layout: "来自当前游戏内基建布局",
  saved_plan: "来自最近一次保存的排班",
  fallback: "未找到可推断的布局，使用默认值",
};

function boxSourceNote(boxSource: BoxSource): string {
  if (boxSource === "skland") return "干员数据来自森空岛同步";
  if (boxSource === "maa") return "干员数据来自最近一次上传的 MAA 文件（云端工作区）";
  return "森空岛未绑定、MAA 未上传，将自动改用 全精二示例 Box；如需真实干员池请先绑定森空岛或在工作台上传 MAA 文件";
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    signal?.addEventListener("abort", () => reject(signal.reason instanceof Error ? signal.reason : new Error("求解已取消。")), { once: true });
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

// ───────────────────────────── Defaults & scenarios ─────────────────────────────

/**
 * solve_schedule 的默认配置兜底：用户没说布局预设与干员来源时，
 * 依次从「当前游戏内基建布局（森空岛）→ 最近保存的排班 → 243」推断布局；
 * 干员来源按「森空岛 → MAA 上传文件 → 示例 Box」三级降级。
 */
export async function resolveSolveDefaults(runtime: ToolRuntime): Promise<SolveDefaults> {
  let layoutPreset: string | null = null;
  let layoutSource: SolveDefaults["layoutSource"] = "fallback";
  let boxSource: BoxSource = "sample";
  try {
    const skland = await runtime.loadSklandSnapshot();
    // 森空岛登录正常但干员池为空时不能作为求解干员来源，继续按 MAA → 示例降级。
    if (skland.operbox.length > 0) boxSource = "skland";
    const label = skland.infrastructure.layoutLabel;
    if (label && PRESETS.some((preset) => preset.label === label)) {
      layoutPreset = label;
      layoutSource = "skland_layout";
    }
  } catch {
    // 森空岛不可用：干员来源继续探测 MAA 上传。
  }
  if (boxSource === "sample") {
    try {
      const maa = await runtime.deps.workspace.getMaaOperbox(runtime.ctx.userId);
      if (maa && maa.length > 0) boxSource = "maa";
    } catch {
      // MAA 快照不可用：降级为 sample。
    }
  }
  if (!layoutPreset) {
    try {
      const plans = await runtime.deps.workspace.listSavedPlans(runtime.ctx.userId);
      const label = plans.plans[0]?.calculationContext?.presetLabel ?? null;
      if (label && PRESETS.some((preset) => preset.label === label)) {
        layoutPreset = label;
        layoutSource = "saved_plan";
      }
    } catch {
      // 历史排班不可用：走兜底。
    }
  }
  return { layoutPreset: layoutPreset ?? FALLBACK_LAYOUT_PRESET, layoutSource, boxSource };
}

/** 按场景把配方/订单应用到布局；返回应用后的说明。搓玉会做必要的房间等级修正。 */
export function applyScenario(
  layout: BaseBlueprint,
  presetLabel: string,
  scenario: SolveScenario,
): { layout: BaseBlueprint; scenarioNote: string } {
  if (scenario === "orundum") {
    const config = ORUNDUM_SCENARIOS[presetLabel];
    if (!config) {
      return { layout, scenarioNote: `${presetLabel} 布局当前没有标准搓玉默认配置，已沿用布局默认配方；如需使用内置搓玉配置请换 243/333/342 布局。` };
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
    return { layout: next, scenarioNote: "搓玉默认配置已应用（贸易线 + 碎片线两条都配齐）。" };
  }
  if (scenario === "money") {
    let next = layout;
    const factoryRooms = next.rooms.filter((room) => room.kind === "factory");
    for (const room of factoryRooms) next = updateFactoryRecipe(next, room.id, "gold");
    const tradeRooms = next.rooms.filter((room) => room.kind === "trade_post");
    for (const room of tradeRooms) next = updateTradeOrder(next, room.id, "gold");
    return { layout: next, scenarioNote: "产钱配置已应用：全部贸易站交龙门商法、全部制造站产赤金。" };
  }
  return { layout, scenarioNote: "沿用布局默认配方。" };
}

// ───────────────────────────── Confirmation ─────────────────────────────

const BOX_LABELS: Record<BoxSource, string> = {
  skland: "森空岛真实干员池",
  maa: "最近上传的 MAA 干员池",
  sample: "全精二示例干员池（非个人真实数据）",
};
const ROTATION_LABELS: Record<(typeof ROTATION_OPTIONS)[number], string> = {
  single_24: "单班不换（24 小时）",
  abc_12_12_12: "三班 12/12/12 一天两换",
  abc_12_6_6: "三班 12/6/6 一天三换",
  main_backup_12_12: "主备两班 12/12 轮换",
};
const SCENE_LABELS: Record<SolveScenario, string> = { balanced: "常规", orundum: "搓玉", money: "纯产钱" };

type SolveConfig = ScheduleConfirmationPayload["proposedConfig"];
type AssumedField = ScheduleConfirmationPayload["assumedFields"][number];

/** Which user-visible knobs the model/user did NOT specify, i.e. the server would silently assume them. */
export function assumedSolveFields(input: SolveInput): AssumedField[] {
  const assumed: AssumedField[] = [];
  if (!input.layoutPreset) assumed.push("layout");
  if (!input.boxSource) assumed.push("boxSource");
  if (!input.rotation) assumed.push("rotation");
  if (!input.scene) assumed.push("recipe");
  return assumed;
}

/** Only an unambiguous, complete user instruction can bypass a card. Never trust model defaults. */
function explicitSolve(input: SolveInput, request = "") {
  if (!input.layoutPreset || !input.rotation || !input.scene || !input.boxSource || input.boxSource === "sample"
    || input.fiammettaEnable || input.manufactureRecipes?.length || input.tradeOrders?.length || request.length > 160) return false;
  const rotation = {
    single_24: /single_24|单班不换|单班24小时/i,
    abc_12_12_12: /abc_12_12_12|(?:三班)?12\/12\/12|一天两换/i,
    abc_12_6_6: /abc_12_6_6|(?:三班)?12\/6\/6|一天三换/i,
    main_backup_12_12: /main_backup_12_12|主备两班(?:轮换)?|两班主备(?:轮换)?|主备轮换/i,
  }[input.rotation];
  const scene = { balanced: /balanced|常规|均衡/i, orundum: /orundum|搓玉|合成玉/i, money: /money|纯产钱|产钱/i }[input.scene];
  const source = input.boxSource === "skland" ? /森空岛|skland/i : /maa/i;
  let remaining = request.normalize("NFKC").replace(/\s+/g, "");
  if (!/(?:排班|排个班|求解)/.test(remaining)) return false;
  for (const token of [input.layoutPreset, source, rotation, scene]) {
    const next = remaining.replace(token, "");
    if (remaining === next) return false;
    remaining = next;
  }
  return !remaining.replace(/请|帮我|给我|用|按|使用|布局|干员池|换班|排班|排个班|求解|生成|进行|[、,。.!]/g, "");
}

function materializeLayout(preset: (typeof PRESETS)[number], input: SolveInput) {
  const presetLabel = preset.label;
  let layout: BaseBlueprint = buildBlueprint(preset);
  const scenario = input.scene ?? "balanced";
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
  return { layout, scenario, applied };
}

function confirmationLayouts(input: SolveInput, proposed: SolveConfig) {
  const layouts: Record<string, string[]> = {};
  for (const label of LAYOUT_PRESETS) {
    const preset = PRESETS.find(item => item.label === label);
    if (!preset) continue;
    for (const scene of SOLVE_SCENES) {
      const original = proposed.layout === label && proposed.recipe === scene;
      const { layout } = materializeLayout(preset, original ? { ...input, scene } : { scene });
      const counts = new Map<string, number>();
      for (const room of layout.rooms) {
        const product = productLabel(room);
        const line = [roomKindLabel(room.kind), `Lv.${room.level}`, product].filter(Boolean).join(" ");
        counts.set(line, (counts.get(line) ?? 0) + 1);
      }
      layouts[`${label}/${scene}`] = [...counts].map(([line, n]) => n > 1 ? `${line} ×${n}` : line);
    }
  }
  return layouts;
}

export function buildScheduleConfirmation(args: {
  config: SolveConfig;
  assumed: AssumedField[];
  estimatedPoints: number;
  now: Date;
  ttlMs: number;
}): ScheduleConfirmationPayload {
  const { config } = args;
  const rotationLabel = ROTATION_LABELS[config.rotation as keyof typeof ROTATION_LABELS] ?? config.rotation;
  return {
    workflowKind: "schedule_confirm",
    reason: "confirm_solve_defaults",
    estimatedPoints: args.estimatedPoints,
    summary: `将使用${BOX_LABELS[config.boxSource]}，按 ${config.layout} 布局、${rotationLabel}生成${SCENE_LABELS[config.recipe]}排班`,
    proposedConfig: config,
    assumedFields: args.assumed,
    editableFields: ["layout", "rotation", "boxSource", "recipe"],
    expiresAt: new Date(args.now.getTime() + args.ttlMs).toISOString(),
  };
}

/** What the server would run if the user confirms: explicit input first, then inferred defaults. */
function proposeSolveConfig(input: SolveInput, defaults: SolveDefaults): SolveConfig {
  return {
    layout: input.layoutPreset ?? defaults.layoutPreset,
    rotation: input.rotation ?? DEFAULT_ROTATION,
    boxSource: input.boxSource ?? defaults.boxSource,
    recipe: input.scene ?? "balanced",
    fiammettaEnable: input.fiammettaEnable ?? false,
  };
}

/**
 * Confirmation spec for AI SDK 7 native tool approval (consumed by `@riic/agent-core`'s ToolsetRegistry):
 * `when` flags calls that would silently assume defaults; `describe` shows the resolved configuration;
 * `applyPatch` rewrites the pending tool input so every confirmed field is explicit before `solve_schedule` runs.
 */
export function createSolveScheduleConfirmationSpec(deps: ArknightsToolDependencies): ToolConfirmationSpec<SolveInput> {
  return {
    workflowKind: "schedule_confirm",
    reason: "confirm_solve_defaults",
    ttlMs: deps.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS,
    when: (input, ctx) => !explicitSolve(input, ctx?.userRequest),
    describe: async (input, ctx) => {
      if (!ctx) throw new Error("solve_schedule confirmation requires the per-run tool context as the 2nd argument.");
      const runtime = runtimeFor(deps, ctx);
      const payload = buildScheduleConfirmation({
        config: proposeSolveConfig(input, await resolveSolveDefaults(runtime)),
        assumed: assumedSolveFields(input),
        estimatedPoints: deps.solvePoints ?? 1,
        now: (deps.now?.() ?? new Date()),
        ttlMs: deps.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS,
      });
      return {
        summary: payload.summary,
        previews: confirmationLayouts(input, payload.proposedConfig),
        proposedConfig: payload.proposedConfig,
        editableFields: payload.editableFields,
        estimatedPoints: payload.estimatedPoints,
        assumedFields: payload.assumedFields,
      };
    },
    applyPatch: (input, confirmed, proposed) => {
      const config = scheduleConfirmationPatchSchema.parse(confirmed);
      return {
        ...input,
        ...(proposed && (proposed.layout !== config.layout || proposed.recipe !== config.recipe)
          ? { manufactureRecipes: undefined, tradeOrders: undefined } : {}),
        ...(config.layout !== undefined && { layoutPreset: config.layout }),
        ...(config.rotation !== undefined && { rotation: config.rotation }),
        ...(config.boxSource !== undefined && { boxSource: config.boxSource }),
        ...(config.recipe !== undefined && { scene: config.recipe }),
        ...(config.fiammettaEnable !== undefined && { fiammettaEnable: config.fiammettaEnable }),
      };
    },
  };
}

function patchToConfig(config: SolveConfig, patch: ScheduleConfirmationPatch): SolveConfig {
  return {
    layout: patch.layout ?? config.layout,
    rotation: patch.rotation ?? config.rotation,
    boxSource: patch.boxSource ?? config.boxSource,
    recipe: patch.recipe ?? config.recipe,
    fiammettaEnable: patch.fiammettaEnable ?? config.fiammettaEnable,
  };
}

// ───────────────────────────── Tools ─────────────────────────────

export const SCHEDULE_WORKFLOW_RULES = `- preview_solve_defaults：只读预览简化指令下 solve_schedule 将采用的默认配置（布局及来源、干员来源、换班、菲亚梅塔、按场景的配方与订单）。scene：用户提到搓玉/合成玉 → orundum；纯产钱/产龙门币/搞钱 → money；其余 → balanced。
- solve_schedule：占用求解器算力并可能计费，一次对话尽量复用结果，不重复求解同一输入。用户已给全布局/干员来源/换班/场景时直接传参求解；否则运行时会暂停并向博士展示确认卡（布局、换班节奏——默认三班 12/12/12 一天两换、干员来源、场景），博士确认或修改后才会真正求解。收到 status=confirmation_required 时只需告知博士正在等待确认，不要重复调用或自行改参。
- 求解成功后排班表以对话卡片展示（可“在基建计算器打开”，不提供 /plan/ 链接）；你的文字负责解释与取舍。产出优先引用 plan.dailyProduction.products 的 value（预估日均产出，含无人机，已折算 24 小时与单位，不再加无人机或缩放；经验是经验点，赤金单位是枚，net=true 的龙门币已扣碎片制造成本）；efficiencies 只用于解释效率；value=null 或缺少新版产出摘要时明确不可用，不自行推算、不把缺失当 0。
- 示例池求解结果必须说明是示例数据；defaultsApplied 说明实际采用的配置。`;

export function createScheduleWorkflowTools(deps: ArknightsToolDependencies, ctx: ArknightsToolContext) {
  const runtime = runtimeFor(deps, ctx);
  const now = () => deps.now?.() ?? new Date();
  const solveTimeoutMs = deps.solveTimeoutMs ?? DEFAULT_SOLVE_TIMEOUT_MS;

  return {
    preview_solve_defaults: tool({
      description:
        "排班配置预览：返回简化指令下 solve_schedule 将自动采用的默认配置（布局预设及推断来源、干员来源、换班节奏、菲亚梅塔、按场景的制造配方与贸易订单）。用户说「帮我排个班」「帮我搓玉」「纯产钱」这类没说全布局/换班/菲亚梅塔/产物的请求时，先调用本工具，把配置报给博士确认，确认后再调 solve_schedule。scene 选 orundum（搓玉）或 money（产钱）可预览对应场景默认配方。本工具只读配置，不占求解器算力。",
      inputSchema: z.object({
        scene: z.enum(SOLVE_SCENES).optional().describe("场景：balanced=常规（默认配方）、orundum=搓玉（仅 243/333/342 默认配齐碎片线+贸易线；153/252 无搓玉默认）、money=纯产钱（全龙门商法+全赤金）。省略为 balanced"),
      }).strict(),
      execute: async (input) => runtime.guard("preview_solve_defaults", input, async () => {
        const defaults = await resolveSolveDefaults(runtime);
        const presetLabel = defaults.layoutPreset;
        const preset = PRESETS.find((candidate) => candidate.label === presetLabel);
        const scenario = input.scene ?? "balanced";
        let layout = preset ? buildBlueprint(preset) : null;
        let scenarioNote = "沿用布局默认配方。";
        if (layout) {
          const applied = applyScenario(layout, presetLabel, scenario);
          layout = applied.layout;
          scenarioNote = applied.scenarioNote;
        }
        const factoryRecipes = layout ? layout.rooms.filter((room) => room.kind === "factory").map((room) => factoryRecipeFor(room)) : [];
        const tradeOrders = layout ? layout.rooms.filter((room) => room.kind === "trade_post").map((room) => tradeOrderFor(room)) : [];
        return {
          layoutPreset: presetLabel,
          layoutSource: LAYOUT_SOURCE_LABELS[defaults.layoutSource],
          boxSource: defaults.boxSource,
          boxSourceNote: boxSourceNote(defaults.boxSource),
          rotation: DEFAULT_ROTATION,
          rotationNote: "默认换班节奏 abc_12_12_12（三班 12/12/12 小时，一天两换）",
          fiammettaEnable: false,
          scenario,
          factoryRecipes,
          tradeOrders,
          scenarioNote,
          note: "把以上默认配置报给博士确认；博士要调整哪项就改哪项，确认后再调 solve_schedule。",
        };
      }),
    }),

    solve_schedule: tool({
      toModelOutput: ({ output }) => {
        const projection = { ...(output as Record<string, unknown>) };
        delete projection.workbenchSession;
        return { type: "text", value: JSON.stringify(projection) };
      },
      description:
        "排班求解：向站内求解器提交一次真正的排班计算，返回三班（或所选节奏）排班表、日产出与练卡建议。用户已给全配置、或已通过 preview_solve_defaults 报默认配置并经博士确认后调用；布局/来源/换班/场景有省略时，运行时会先暂停并让博士在确认卡上确认或修改（返回 status=confirmation_required 时不要重复调用）。省略的参数服务端自动兜底（布局从游戏内基建/历史排班推断，干员按森空岛→MAA 上传→示例 Box 三级降级）。搓玉请求用 scene=orundum（仅 243/333/342 布局默认配齐碎片线＋贸易线；153/252 无搓玉默认配置，沿用布局默认配方，需搓玉时必须显式传 manufactureRecipes/tradeOrders），纯产钱用 scene=money（全龙门商法+全赤金），其余情况无需手写 manufactureRecipes/tradeOrders。计算耗时通常 2-3 秒。本工具只做计算，不做知识检索；机制解释类问题用 kb_route。",
      inputSchema: solveInputSchema,
      execute: async (rawInput, options) => runtime.guard("solve_schedule", rawInput, async () => {
        const defaults = await resolveSolveDefaults(runtime);
        let input: SolveInput = rawInput;
        let confirmationStatus: "not_required" | "confirmed" | "modified" = "not_required";

        // ── Human-in-the-loop gate: nothing below this block may run (or be charged) before the user agreed. ──
        const assumed = assumedSolveFields(input);
        const approval = ctx.approvedCall;
        if (approval && approval.toolName === "solve_schedule" && approval.toolCallId === options.toolCallId
          && isDeepStrictEqual(solveInputSchema.parse(approval.input), input)) {
          delete ctx.approvedCall;
          confirmationStatus = approval.modified ? "modified" : "confirmed";
        } else if (!explicitSolve(input, ctx.userRequest)) {
          const proposed = proposeSolveConfig(input, defaults);
          const payload = buildScheduleConfirmation({
            config: proposed, assumed, estimatedPoints: deps.solvePoints ?? 1, now: now(), ttlMs: deps.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS,
          });
          const raw = ctx.confirmation !== undefined ? ctx.confirmation : ctx.confirm ? await ctx.confirm(payload) : undefined;
          if (raw === undefined) {
            return {
              solved: false,
              status: SCHEDULE_CONFIRMATION_REQUIRED,
              confirmation: payload,
              message: "排班配置含服务端默认假设，已暂停等待博士确认；确认前不会求解，也不会扣费。请告知博士并等待，不要重复调用。",
            } satisfies ScheduleConfirmationRequired;
          }
          const parsed = scheduleConfirmationDecisionSchema.safeParse(raw);
          if (!parsed.success) return { error: "排班确认结果无效，已取消本次求解。", code: "confirmation_invalid" };
          const decision: ScheduleConfirmationDecision = parsed.data;
          if (decision.decision === "cancel") return { solved: false, cancelled: true, message: "博士已取消本次排班求解，未扣费。" };
          const final = decision.decision === "modify" ? patchToConfig(proposed, decision.patch) : proposed;
          confirmationStatus = decision.decision === "modify" ? "modified" : "confirmed";
          // Solve exactly what the user saw/edited — never re-infer after confirmation.
          input = {
            ...input,
            layoutPreset: final.layout as SolveInput["layoutPreset"],
            rotation: final.rotation as SolveInput["rotation"],
            boxSource: final.boxSource,
            scene: final.recipe,
            fiammettaEnable: final.fiammettaEnable,
          };
        }

        const presetLabel = input.layoutPreset ?? defaults.layoutPreset;
        const preset = PRESETS.find((candidate) => candidate.label === presetLabel);
        if (!preset) return { error: `未知布局预设：${presetLabel}` };
        const { layout, scenario, applied } = materializeLayout(preset, input);
        const recipes = layout.rooms.filter((room) => room.kind === "factory").map((room) => factoryRecipeFor(room));
        const tradeOrders = layout.rooms.filter((room) => room.kind === "trade_post").map((room) => tradeOrderFor(room));
        const boxSource = input.boxSource ?? defaults.boxSource;
        let operbox: OperBoxEntry[];
        let sourceName: string;
        let dataOwnerTag: string | null = null;
        if (boxSource === "skland") {
          const snapshot = await runtime.loadSklandSnapshot();
          operbox = snapshot.operbox;
          sourceName = snapshot.sourceName;
          dataOwnerTag = snapshot.dataOwnerTag;
        } else if (boxSource === "maa") {
          const maa = await deps.workspace.getMaaOperbox(ctx.userId);
          if (!maa || maa.length === 0) {
            return { error: "没有可用的 MAA 上传数据。请先在工作台上传 MAA 干员文件，或改用 skland / sample 来源。" };
          }
          operbox = maa;
          sourceName = "MAA 上传";
        } else {
          const sample = await deps.workspace.getSampleOperbox();
          operbox = sample.operbox;
          sourceName = sample.sourceName;
        }

        // 求解器是首个计费工具：参数已经通过 schema、用户确认与布局/干员来源校验后再扣费，
        // 避免用户因为格式错误或未确认的默认假设消耗积分；后续 token 计量由模型网关在 run 收尾时补写。
        const runId = randomUUID();
        const billing = ctx.gatewayBilling || !deps.billing ? null : await deps.billing.charge({ userId: ctx.userId, runId });
        try {
          const rotation = input.rotation ?? DEFAULT_ROTATION;
          const runResult = await withTimeout(
            deps.solver.runPlan({ layout, operbox, sourceName, rotation, fiammettaEnable: input.fiammettaEnable ?? false, dataOwnerTag }, preset.label),
            solveTimeoutMs,
            `求解超时（${solveTimeoutMs / 1000} 秒），请稍后重试或改用示例 Box。`,
            ctx.signal ?? ctx.abortSignal,
          );
          const { publicResult, projected } = runResult;
          const workbenchSession = {
            presetLabel: preset.label,
            layout,
            operbox,
            sourceName,
            boxSource,
            rotationProfile: rotation,
            fiammettaEnabled: input.fiammettaEnable ?? false,
            result: publicResult,
            activeShift: 0,
          };
          const scheduleContext = runtime.scheduleContext();
          const artifactId = await runResult.save(ctx.userId, {
            layoutPreset: preset.label, boxSource, factoryRecipes: recipes, tradeOrders, operatorCount: operbox.length,
          }, workbenchSession, scheduleContext?.conversationId);
          scheduleContext?.remember(artifactId);
          const layoutExplicit = input !== rawInput || rawInput.layoutPreset !== undefined;
          return {
            solved: true,
            artifactId,
            goldBalance: scheduleGoldBalance(publicResult),
            defaultsApplied: {
              layoutPreset: preset.label,
              layoutSource: layoutExplicit ? "由博士指定" : LAYOUT_SOURCE_LABELS[defaults.layoutSource],
              boxSource,
              boxSourceNote: boxSourceNote(boxSource),
              rotation,
              rotationNote: rotation === DEFAULT_ROTATION ? "abc_12_12_12（三班 12/12/12 小时，一天两换）" : null,
              scenario,
              scenarioNote: applied.scenarioNote,
            },
            confirmation: { status: confirmationStatus, assumedFields: assumed },
            factoryRecipes: recipes,
            tradeOrders,
            boxSource,
            operatorCount: operbox.length,
            billing: billing
              ? { pointsCharged: billing.charged, usageId: billing.usageId, remainingPoints: billing.remainingPoints }
              : { pendingSettlement: true },
            workbenchSession,
            plan: projected,
          };
        } catch (error) {
          if (billing?.usageId) await deps.billing!.refund(billing.usageId);
          throw error;
        }
      }),
    }),
  };
}

export function createScheduleWorkflowToolset(deps: ArknightsToolDependencies): ArknightsToolsetDefinition {
  return {
    id: "schedule-workflow",
    description: "排班配置预览与排班求解（高成本，需博士确认）",
    rulePrompt: SCHEDULE_WORKFLOW_RULES,
    requiresConfirmation: true,
    activation: {
      keywords: ["排班", "排个班", "打灰", "搓玉", "合成玉", "求解", "换班", "轮换", "产钱", "搞钱", "布局", "菲亚梅塔", "赤金", "基建方案"],
      pages: ["calculator", "manual"],
    },
    confirmations: { solve_schedule: createSolveScheduleConfirmationSpec(deps) },
    createTools: (ctx) => createScheduleWorkflowTools(deps, ctx),
  };
}
