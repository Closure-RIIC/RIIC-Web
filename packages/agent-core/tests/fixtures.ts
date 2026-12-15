import { tool } from "ai";
import { z } from "zod";
import type { AgentToolContext, ToolsetDefinition } from "../src/toolsets/registry.ts";

export interface TestToolContext extends AgentToolContext {
  executed: Array<{ name: string; input: unknown }>;
  describeCalls: number;
}

const record = (ctx: TestToolContext, name: string) => async (input: unknown) => {
  ctx.executed.push({ name, input });
  return { ok: true, name, input };
};

const ROUTE_RULES = "干员身份、技能原文与当前排班先查站内数据：技能问题先 query_skills 取原文；身份或名称歧义先 resolve_operator，按候选请用户选择；追问剩余赤金或贸易余量时先 read_schedule，netGoldBars 是24小时净收支，不能称为仓库库存。";

/** Five toolsets shaped like `@riic/agent-tools-arknights` (descriptions and rules of realistic size). */
export function testToolsets(): ToolsetDefinition<TestToolContext>[] {
  return [
    {
      id: "core-lookup", alwaysActive: true,
      description: "干员/技能查询与当前对话排班复核",
      rulePrompt: ROUTE_RULES,
      createTools: ctx => ({
        query_skills: tool({ description: "按干员名或技能关键词查询基建技能原文与解锁条件。", inputSchema: z.object({ query: z.string() }), execute: record(ctx, "query_skills") }),
        resolve_operator: tool({ description: "核实干员身份、持有与练度，返回候选。", inputSchema: z.object({ name: z.string() }), execute: record(ctx, "resolve_operator") }),
        read_schedule: tool({ description: "复核当前对话的服务端排班引用、日产出与赤金净收支。", inputSchema: z.object({}), execute: record(ctx, "read_schedule") }),
      }),
    },
    {
      id: "knowledge-rag",
      description: "机制、数值出处与攻略知识库检索",
      activation: { keywords: ["机制", "攻略", "原理", "为什么"] },
      rulePrompt: "知识性问题先检索再阅读正文；正文与原文矛盾时换关键词核实，无法核实时指出不确定之处。",
      createTools: ctx => ({
        kb_route: tool({ description: "知识库导诊。", inputSchema: z.object({ query: z.string() }), execute: record(ctx, "kb_route") }),
        kb_read: tool({ description: "读取知识库正文。", inputSchema: z.object({ path: z.string() }), execute: record(ctx, "kb_read") }),
        load_agent_skill: tool({ description: "按 id 加载任务指引。", inputSchema: z.object({ id: z.string() }), execute: record(ctx, "load_agent_skill") }),
      }),
    },
    {
      id: "calculators",
      description: "专精、养成、公招计算",
      activation: { keywords: ["专精", "专三", "养成", "公招", "精二"], pages: ["training-planner"] },
      rulePrompt: "目标干员与等级明确时直接调用对应计算工具，不先确认默认参数；公招有几个词条算几个；默认参数是计算假设，不能说成实际基建状态。",
      createTools: ctx => ({
        calculate_mastery: tool({ description: "专精训练计算。", inputSchema: z.object({ operator: z.string(), target: z.number() }), execute: record(ctx, "calculate_mastery") }),
        calculate_training: tool({ description: "干员养成资源计算。", inputSchema: z.object({ operator: z.string() }), execute: record(ctx, "calculate_training") }),
        calculate_recruitment: tool({ description: "公招词条计算。", inputSchema: z.object({ tags: z.array(z.string()) }), execute: record(ctx, "calculate_recruitment") }),
      }),
    },
    {
      id: "account-health",
      description: "账号概况、库存、三日报表与体检建议",
      activation: { keywords: ["库存", "体检", "报表", "干员池"], pages: ["account-health"] },
      rulePrompt: "只问持有/布局用 diagnose_account；库存与钱书比用 analyze_stock_and_training；三日报表用 analyze_daily_production；整体建议用 diagnose_account_health。",
      createTools: ctx => ({
        diagnose_account: tool({ description: "账号诊断。", inputSchema: z.object({}), execute: record(ctx, "diagnose_account") }),
        analyze_stock_and_training: tool({ description: "库存与培养分析。", inputSchema: z.object({}), execute: record(ctx, "analyze_stock_and_training") }),
        analyze_daily_production: tool({ description: "日产出分析。", inputSchema: z.object({}), execute: record(ctx, "analyze_daily_production") }),
        diagnose_account_health: tool({ description: "账号体检。", inputSchema: z.object({}), execute: record(ctx, "diagnose_account_health") }),
      }),
    },
    {
      id: "schedule-workflow", requiresConfirmation: true,
      description: "排班求解（搓玉/产钱），高成本动作需确认",
      activation: { keywords: ["排班", "搓玉", "换班"], pages: ["calculator"] },
      rulePrompt: "排班求解占用求解器算力：同一输入不重复求解；配置不全时由系统确认卡片确认，不要在文字里自行追问默认配置。",
      createTools: ctx => ({
        preview_solve_defaults: tool({ description: "排班默认配置预览（只读）。", inputSchema: z.object({ scene: z.string().optional() }), execute: record(ctx, "preview_solve_defaults") }),
        solve_schedule: tool({
          description: "排班求解。",
          inputSchema: z.object({ scene: z.string().optional(), layoutPreset: z.string().optional(), rotation: z.string().optional(), boxSource: z.string().optional() }),
          execute: record(ctx, "solve_schedule"),
        }),
      }),
      confirmations: {
        solve_schedule: {
          workflowKind: "schedule_confirm",
          reason: "confirm_solve_defaults",
          ttlMs: 60_000,
          when: (input: { layoutPreset?: string; rotation?: string; boxSource?: string }) => !input.layoutPreset || !input.rotation || !input.boxSource,
          describe: async (input: { scene?: string }, ctx) => {
            ctx.describeCalls++;
            return {
              summary: "将使用森空岛真实干员池，按 243 布局、两班轮换生成搓玉排班",
              proposedConfig: { layoutPreset: "243", rotation: "two_shift", boxSource: "skland", scene: input.scene ?? "balanced" },
              editableFields: ["layoutPreset", "rotation", "scene"],
              assumedFields: ["layoutPreset", "rotation", "boxSource"],
              estimatedPoints: 1,
            };
          },
        },
      },
    },
  ];
}

export function testContext(threadId: string): TestToolContext {
  return { userId: "user-1", threadId, executed: [], describeCalls: 0 };
}
