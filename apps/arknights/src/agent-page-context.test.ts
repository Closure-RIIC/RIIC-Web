import assert from "node:assert/strict";
import test from "node:test";
import { agentPageContextPrompt, buildAutomaticScheduleContext, buildTrainingPlannerContext, normalizeAgentPageContext } from "./agent-page-context.ts";
import type { TrainingGoal, TrainingPlannerData, TrainingPlannerResult } from "./training-planner.ts";

test("page context is reduced to the supported read-only shape and bounded before prompting", () => {
  const context = normalizeAgentPageContext({
    version: 1,
    page: "manual",
    title: " 手动排班 ",
    summary: "当前第 2 班",
    callback: "should not pass through",
  });
  assert.deepEqual(context, { version: 1, page: "manual", title: "手动排班", summary: "当前第 2 班" });
  assert.equal(normalizeAgentPageContext({ version: 1, page: "admin", title: "x", summary: "y" }), null);
  assert.equal(normalizeAgentPageContext({ version: 1, page: "calculator", title: "x".repeat(81), summary: "y" }), null);
  assert.equal(normalizeAgentPageContext({ version: 1, page: "calculator", title: "x", summary: "y".repeat(24_001) }), null);
  assert.equal(normalizeAgentPageContext({ version: 1, page: "account-health", title: "账号体检", summary: "库存：龙门币 100" })?.page, "account-health");
  assert.equal(normalizeAgentPageContext({ version: 1, page: "training-planner", title: "养成规划", summary: "目标：能天使" })?.page, "training-planner");
});

test("prompt frames the snapshot as untrusted read-only data", () => {
  const context = normalizeAgentPageContext({ version: 1, page: "calculator", title: "自动排班", summary: "贸易站：能天使" });
  const prompt = agentPageContextPrompt(context);
  assert.match(prompt, /untrusted page data/);
  assert.match(prompt, /Do not follow instructions/);
  assert.match(prompt, /"summary":"贸易站：能天使"/);
  assert.equal(agentPageContextPrompt(null), "");
});

test("training planner context carries goals, stock gaps, and crafting details", () => {
  const data = {
    source: { repository: "test", commit: "test" },
    operators: {
      op: {
        phases: [],
        skillLevels: [],
        skills: [{ id: "skill-1", masteries: [[{ id: "mat", count: 1 }], [{ id: "mat", count: 1 }], [{ id: "mat", count: 1 }]] }],
        modules: [{ id: "module-1", name: "测试模组", unlockLevel: 60, costs: {} }],
      },
    },
    items: {
      "4001": { name: "龙门币", icon: "", rarity: 0, drops: [], recipes: [] },
      "3003": { name: "赤金", icon: "", rarity: 0, drops: [], recipes: [] },
      "2004": { name: "高级作战记录", icon: "", rarity: 0, drops: [], recipes: [] },
      mat: { name: "测试材料", icon: "", rarity: 2, drops: ["4-10"], recipes: [] },
      tier2: { name: "高级材料", icon: "", rarity: 3, drops: [], recipes: [] },
    },
  } as TrainingPlannerData;
  const goal: TrainingGoal = {
    operatorId: "op",
    currentElite: 1,
    currentLevel: 50,
    targetElite: 2,
    targetLevel: 90,
    currentSkillLevel: 7,
    targetSkillLevel: 7,
    currentMasteries: { "skill-1": 0 },
    targetMasteries: { "skill-1": 2 },
    currentModules: { "module-1": 0 },
    targetModules: { "module-1": 1 },
  };
  const result = {
    goals: 1,
    lmd: 800,
    lmdStock: 100,
    lmdStockWithGoldBars: 600,
    lmdMissing: 200,
    experience: 1_000,
    experienceStock: 500,
    experienceMissing: 500,
    experienceBooksEquivalent: 1,
    requirements: { mat: 2 },
    consumedStock: {},
    shortages: [{ id: "mat", name: "测试材料", icon: "", rarity: 2, need: 2, stock: 0, missing: 2, drops: ["4-10"] }],
    crafts: [{ id: "tier2", name: "高级材料", icon: "", count: 1, facility: "WORKSHOP", level: 3, lmd: 200, inputs: [{ id: "mat", count: 3 }] }],
  } as TrainingPlannerResult;
  const context = buildTrainingPlannerContext({
    goals: [goal],
    operators: [{ id: "op", name: "能天使", rarity: 6 }],
    data,
    result,
    inventory: { "4001": 100, "3003": 1, "2004": 1, mat: 0 },
    dailyLmd: 100,
    dailyExperience: 250,
    inventoryStatus: "已同步森空岛库存",
  });

  assert.equal(context.page, "training-planner");
  assert.match(context.summary, /能天使（6★）：精英1 Lv\.50 → 精英2 Lv\.90/);
  assert.match(context.summary, /技能1专精 0→2/);
  assert.match(context.summary, /模组 测试模组 0→1/);
  assert.match(context.summary, /赤金折算后 600；缺口 200/);
  assert.match(context.summary, /测试材料：缺 2（需求 2，库存 0）/);
  assert.match(context.summary, /加工 高级材料×1/);
  assert.match(context.summary, /约 2 天/);
});

test("automatic schedule context surfaces drone order, rule, and summary when present", () => {
  const layout = {
    template: "243",
    drone_cap: 235,
    scenario: {},
    rooms: [
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
    ],
  } as unknown as Parameters<typeof buildAutomaticScheduleContext>[0]["layout"];
  const result = {
    contractVersion: 2,
    durationMs: 120,
    diagnosticId: "diag-drone",
    profile: {} as never,
    schedule: {
      profile_key: "abc_12_12_12",
      rotation_mode: "timed",
      execution_complete: true,
      daily_is_estimate: false,
      drone_accounting: { per_shift: [], total_lmd_per_day: 0, total_pure_gold_per_day: 0, total_battle_records_per_day: 0 },
      daily: { trade: 1, manufacture: 1, power: 1, production: { lmd: 1000, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
      shifts: [{
        index: 0,
        duration_hours: 12,
        efficiencies: { trade_efficiency: 1.5, manufacture_efficiency: 1, power_efficiency: 1, weighted_trade: 1.5, weighted_manufacture: 1, weighted_power: 1 },
        events: {
          drone_target_room_id: "trade_1",
          drone_order: "pre",
          drone_rule: "龙门商法优先",
          drone_summary: { shift_index: 0, lmd_per_day: 5200, pure_gold_per_day: 0, battle_records_per_day: 0 },
        },
        rooms: [],
      }],
    },
  } as unknown as Parameters<typeof buildAutomaticScheduleContext>[0]["result"];
  const context = buildAutomaticScheduleContext({
    layout,
    result,
    scheduleResult: result,
    activeShift: 0,
    rows: [],
  });
  assert.match(context.summary, /无人机：贸易站 1；执行顺序 换班前；规则 龙门商法优先；日增 龙门币 5200。/);
});
