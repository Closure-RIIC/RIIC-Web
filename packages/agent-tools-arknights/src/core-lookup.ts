import { tool } from "ai";
import { z } from "zod";

import { inspectMasteryTarget, queryAgentSkills } from "./operators.ts";
import { runtimeFor } from "./runtime.ts";
import { buildReadScheduleTool } from "./schedule-context.ts";
import type { ArknightsToolContext, ArknightsToolDependencies, ArknightsToolsetDefinition } from "./types.ts";

export const CORE_LOOKUP_RULES = `- 干员身份和专精资格必须先查站内数据（resolve_operator），禁止凭跨作品印象或自身记忆否认干员存在（包括联动干员）。名称歧义按工具候选请用户选择，不擅自替用户选择；身份未知、歧义、计算不支持按工具错误解释，不重复相同失败调用。示例池只代表示例计算，不得说成用户真实持有。
- query_skills：基建技能查询。按干员名或技能名/关键词/标签查技能效果原文及解锁条件；所有技能问题固定先 query_skills，再用 kb_route 定位隐性释义并 kb_read 阅读相关正文。
- read_schedule：复核当前对话的服务端排班引用，返回对应排班、日产出及赤金净收支。追问“剩多少赤金”或贸易出售后余量时先调用；netGoldBars 是24小时净收支，不能称为仓库库存。缺少引用、过期或缺少产出数据时明确说明并请重新生成，不能拿历史回答或其他对话的排班补数。`;

export function createCoreLookupTools(deps: ArknightsToolDependencies, ctx: ArknightsToolContext) {
  const runtime = runtimeFor(deps, ctx);
  return {
    ...buildReadScheduleTool(runtime.scheduleContext()),
    resolve_operator: tool({
      description: "轻量查询站内干员身份和专精资格，复用目录、干员别名及当前干员池，不查询技能机制。目标等级尚不明确时先用它核实身份；等级已明确可直接 calculate_mastery。歧义返回候选供用户选择，示例池不代表个人持有。",
      inputSchema: z.object({ query: z.string().trim().min(1) }).strict(),
      execute: async (input) => runtime.guard("resolve_operator", input, async () => inspectMasteryTarget(runtime, await runtime.loadOperatorPool(), input.query)),
    }),
    query_skills: tool({
      description: "基建技能查询：按干员名或 id、技能名、关键词或标签查询技能所属干员、游戏基建技能原文、标签与解锁练度；不判断用户个人是否持有。返回后固定用 kb_route 定位隐性释义并 kb_read 阅读相关正文；组合用法按需继续读取。",
      inputSchema: z.object({
        query: z.string().min(1).describe("干员名或 id、技能名或效果关键词，如 孑 订单效率 赤金 生产力"),
        tag: z.string().optional().describe("可选标签过滤，如 生产力 订单效率 心情消耗"),
        limit: z.number().int().min(1).max(30).optional().describe("返回条数上限，默认 12"),
      }),
      execute: async (input) => runtime.guard("query_skills", input, async () => queryAgentSkills(runtime, input)),
    }),
  };
}

export function createCoreLookupToolset(deps: ArknightsToolDependencies): ArknightsToolsetDefinition {
  return {
    id: "core-lookup",
    description: "干员身份解析、基建技能查询、读取当前对话排班",
    rulePrompt: CORE_LOOKUP_RULES,
    alwaysActive: true,
    createTools: (ctx) => createCoreLookupTools(deps, ctx),
  };
}
