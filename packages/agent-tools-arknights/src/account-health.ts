import { tool } from "ai";
import { z } from "zod";

import {
  buildHealthBundle, healthDemandSchema, healthDiagnosisPayload, productionPayload, reportDaySchema, stockProfilePayload,
  type LoadedInventory, type LoadedOperators, type LoadedReport,
} from "./health-bundle.ts";
import { inspectAgentOperators } from "./operators.ts";
import { operboxStats, runtimeFor, type ToolRuntime } from "./runtime.ts";
import { sklandUnavailableMessage } from "./messages.ts";
import type { ArknightsToolContext, ArknightsToolDependencies, ArknightsToolsetDefinition } from "./types.ts";

export const ACCOUNT_HEALTH_RULES = `- 干员持有和练度统一称为“干员池”，身份称为“账号”；“库存”留给仓库、抽卡资源、养成素材和设施存量。干员池自动按森空岛 → MAA → 全精二示例兜底，来源由工具返回；使用示例时必须明确说明，不能称为博士真实拥有的干员。
- diagnose_account：只问干员持有、当前布局或森空岛绑定状态时使用；可传 operators 查询指定干员的 own/elite/level。回答“我的干员池怎么样”“适合搓玉吗”之前必调。
- analyze_stock_and_training：询问库存、培养缺口、钱书需求比、赤金盈余时使用。
- analyze_daily_production：询问三日报表和日产出时使用；默认读取已保存报表，用户口述数字时传 reportDays 覆盖。
- diagnose_account_health：询问账号整体状态、资源趋势或布局/产线/换班推荐时使用。demand（基建使用偏好）只存在用户浏览器本地，服务端读不到，需向用户询问后传入，未提供的项按未设置处理。
- 工具数据缺口会在结果中明确列出，不编造数值；库存读不到时说明原因，不按零库存计算。`;

async function loadHealthInventory(runtime: ToolRuntime): Promise<LoadedInventory> {
  try {
    const loaded = await runtime.deps.skland.loadInventory(runtime.ctx.userId);
    if (!loaded) return { ok: false, reason: sklandUnavailableMessage };
    return { ok: true, items: loaded.items, fetchedAt: loaded.fetchedAt };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "森空岛库存读取失败。" };
  }
}

async function loadHealthOperators(runtime: ToolRuntime): Promise<LoadedOperators | null> {
  const { userId } = runtime.ctx;
  try {
    const status = await runtime.deps.skland.loadStatus(userId);
    if (status && status.snapshot.operators.length) {
      return { items: status.snapshot.operators, source: "skland", sourceName: `森空岛·${status.snapshot.player.nickname}` };
    }
  } catch {
    // Skland unavailable: fall through to the cloud pool.
  }
  try {
    const operbox = await runtime.deps.workspace.getMaaOperbox(userId);
    if (operbox?.length) return { items: operbox, source: "maa", sourceName: "MAA 上传干员池" };
  } catch {
    // Cloud unavailable: fall through to the sample pool.
  }
  const sample = await runtime.deps.workspace.getSampleOperbox();
  if (!sample.operbox.length) return null;
  return { items: sample.operbox, source: "sample", sourceName: "全精二示例干员池" };
}

async function loadHealthReport(runtime: ToolRuntime, overrideDays?: Array<z.infer<typeof reportDaySchema>>): Promise<LoadedReport> {
  if (overrideDays?.length) return { days: overrideDays, source: "conversation" };
  try {
    const record = await runtime.deps.workspace.latestGameReport(runtime.ctx.userId);
    return record ? { days: record.days, source: "saved", createdAt: record.createdAt } : null;
  } catch {
    return null;
  }
}

export function createAccountHealthTools(deps: ArknightsToolDependencies, ctx: ArknightsToolContext) {
  const runtime = runtimeFor(deps, ctx);
  const health = deps.domain.health;
  return {
    diagnose_account: tool({
      description:
        "账号诊断：查看当前用户的森空岛绑定状态、干员池概览（总数、精二数、稀有度分布、精二六星名单）、当前游戏内基建布局、最近保存的排班。可通过 operators 精确查询指定干员的 own/elite/level；示例池个人状态为未知。判断个人持有与练度时使用。",
      inputSchema: z.object({ operators: z.array(z.string().min(1)).max(30).optional().describe("需要核对的干员规范名或 id") }).strict(),
      execute: async (input) => runtime.guard("diagnose_account", input, async () => {
        let skland: Awaited<ReturnType<ToolRuntime["loadSklandSnapshot"]>> | null = null;
        let sklandError: string | null = null;
        try {
          skland = await runtime.loadSklandSnapshot();
        } catch (error) {
          sklandError = error instanceof Error ? error.message : "森空岛数据不可用。";
        }
        let savedPlans: Array<{ title: string; createdAt: string; layoutLabel: string | null }> = [];
        try {
          const plans = await deps.workspace.listSavedPlans(ctx.userId);
          savedPlans = plans.plans.slice(0, 3).map((plan) => ({
            title: plan.title,
            createdAt: plan.createdAt,
            layoutLabel: plan.calculationContext?.presetLabel ?? null,
          }));
        } catch {
          savedPlans = [];
        }
        const pool = await runtime.loadOperatorPool();
        return {
          operators: inspectAgentOperators(runtime, pool, input.operators ?? []),
          operatorPool: { source: pool.source, sourceName: pool.sourceName, isSample: pool.source === "sample", ...operboxStats(pool.operbox) },
          skland: skland
            ? {
              connected: true,
              player: skland.player,
              operbox: operboxStats(skland.operbox),
              currentInfrastructure: skland.infrastructure,
              warnings: skland.warnings,
            }
            : { connected: false, reason: sklandError },
          savedPlans,
        };
      }),
    }),
    analyze_stock_and_training: tool({
      description:
        "资源库存与培养画像：读取森空岛库存（龙门币、四档作战记录折算经验、赤金枚数、含黄票阶梯兑换与源石折算的可用常规抽数、库存钱书比），并按干员池全部精二干员的实际消耗推测钱书需求比（纯等级与含模组两种），给出库存缺口与赤金盈余判断；培养画像含分星级持有/精二/模组统计。干员池按森空岛→MAA→示例兜底，示例池不用于个人需求比；库存读不到时返回原因，不按零库存计算。查绑定状态、干员持有或当前布局用 diagnose_account；查日产出用 analyze_daily_production；要布局推荐用 diagnose_account_health。",
      inputSchema: z.object({}).strict(),
      execute: async (input) => runtime.guard("analyze_stock_and_training", input, async () => {
        const [inventory, operators] = await Promise.all([loadHealthInventory(runtime), loadHealthOperators(runtime)]);
        return stockProfilePayload(buildHealthBundle(health, { inventory, operators }));
      }),
    }),
    analyze_daily_production: tool({
      description:
        "基建三日报表与日产出计算：未提供 reportDays 时读取账号体检页已保存的三日报表；用户在对话中口述数字时传入 reportDays 覆盖已保存数据（贵金属按价值口径，只有赤金枚数时先乘 500；未采集合成玉按 0 计入可省略）。输出产能指数与档位（低于 9 万不及格 / 9~10 万合格 / 10~11 万良好 / 11 万以上优秀，缺贵金属数据时降级为钱书和判读）、基建生产与含基建外获取的综合钱书比、赤金每日净盈亏与库存耗尽预测、钱书按需求比的每日净流（净流方向需库存与培养画像数据）。查库存与培养画像用 analyze_stock_and_training；要布局推荐用 diagnose_account_health。",
      inputSchema: z.object({
        reportDays: z.array(reportDaySchema).length(3).optional().describe("用户口述的三日报表数值（最旧在前），提供时覆盖已保存报表；省略则读取已保存报表"),
      }).strict(),
      execute: async (input) => runtime.guard("analyze_daily_production", input, async () => {
        const report = await loadHealthReport(runtime, input.reportDays);
        // 净流方向依赖库存缺口与需求比，一并拉取；任一来源失败不阻断产出计算。
        const [inventory, operators] = await Promise.all([loadHealthInventory(runtime), loadHealthOperators(runtime)]);
        return productionPayload(buildHealthBundle(health, { inventory, operators, report }));
      }),
    }),
    diagnose_account_health: tool({
      description:
        "账号体检综合诊断：联合库存、培养画像与三日报表，输出概述结论、钱书缺口补平或扩大的预测、赤金盈余与耗尽预测，并按决策树推荐基建布局、产线配比与换班方式（例如严重缺龙门币且持有鸿雪杜林组时推荐 342 纯钱表；搓玉、保持布局、上线节奏等偏好会改变推荐）。demand 为基建使用偏好，只存在用户浏览器本地、服务端读不到，请从对话询问用户后传入，未提供的项按未设置处理并给默认推荐；reportDays 可在用户口述报表数字时覆盖已保存报表。数据缺口会在 notes 中明确列出，不编造数值。只查绑定状态、干员持有或当前布局用 diagnose_account。",
      inputSchema: z.object({
        demand: healthDemandSchema.describe("基建使用偏好（搓玉计划、产出取向、资源侧重、布局调整、两发电、上线节奏），仅传用户明确回答的项"),
        reportDays: z.array(reportDaySchema).length(3).optional().describe("用户口述的三日报表数值（最旧在前），提供时覆盖已保存报表"),
      }).strict(),
      execute: async (input) => runtime.guard("diagnose_account_health", input, async () => {
        const [inventory, operators, report] = await Promise.all([
          loadHealthInventory(runtime), loadHealthOperators(runtime), loadHealthReport(runtime, input.reportDays),
        ]);
        const bundle = buildHealthBundle(health, { inventory, operators, report, demand: input.demand });
        const payload = healthDiagnosisPayload(bundle);
        return Object.keys(input.demand).length ? payload
          : { ...payload, demandNote: "未提供基建使用偏好，布局与换班按默认口径推荐；询问用户后带 demand 重调可得个性化结果。" };
      }),
    }),
  };
}

export function createAccountHealthToolset(deps: ArknightsToolDependencies): ArknightsToolsetDefinition {
  return {
    id: "account-health",
    description: "账号诊断、库存培养分析、日产出与账号体检推荐",
    rulePrompt: ACCOUNT_HEALTH_RULES,
    activation: {
      keywords: ["账号", "体检", "库存", "钱书", "日产出", "报表", "干员池", "培养", "诊断", "盈余", "我的干员", "我有没有"],
      pages: ["account-health"],
    },
    createTools: (ctx) => createAccountHealthTools(deps, ctx),
  };
}
