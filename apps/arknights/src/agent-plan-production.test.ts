import assert from "node:assert/strict";
import test from "node:test";
import type { ContractScheduleModel } from "@riic/contracts/solver-http";
import { schedulePreview } from "@riic/agent-tools-arknights/schedule";
import { createAgentDailyProduction, readAgentDailyProduction } from "./agent-plan-production.ts";
import { scheduleGoldBalance } from "./server/agent/schedule-context.ts";

const { layout } = schedulePreview({ layoutPreset: "243" });
const schedule: ContractScheduleModel = {
  rotation_mode: "timed", profile_key: "single_24", shifts: [], daily_is_estimate: false, execution_complete: true,
  drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
  daily: {
    trade: 1, manufacture: 1, power: 1,
    production: { pure_gold: 48025, equivalent_gold: 1500, lmd: 52000, battle_records: 0, originium_shards: 0, orundum: 0 },
    drone_production: { pure_gold: 500, lmd: 1000, battle_records: 0 },
  },
};

test("schedule and card keep fractions, compensation and external gold separate", () => {
  const daily = createAgentDailyProduction({ layout, schedule });
  const balance = scheduleGoldBalance({ schedule });
  assert.equal(balance.available, true);
  assert.equal(balance.netGoldBars, -5.95);
  assert.equal(balance.dailyGiftGoldBars, 10);
  assert.equal(balance.netGoldBarsWithDaily, 4.05);
  assert.equal(daily.products.find(item => item.id === "gold")?.value, 110);
  assert.deepEqual(daily.goldBalance, { netGoldBars: -5.95, dailyGiftGoldBars: 10, netGoldBarsWithDaily: 4.05 });
  assert.deepEqual(readAgentDailyProduction(JSON.parse(JSON.stringify(daily))), daily);
});

test("incomplete, historical or invalid gold details never display a fabricated balance", () => {
  const missing = { ...schedule, daily: { ...schedule.daily, drone_production: undefined } };
  assert.equal(scheduleGoldBalance({ schedule: missing }).available, false);
  const old = createAgentDailyProduction({ layout, schedule: missing });
  assert.equal(old.goldBalance, undefined);
  assert.deepEqual(readAgentDailyProduction(old), old);
  for (const goldBalance of [null, { netGoldBars: 42 }, { netGoldBars: 0, dailyGiftGoldBars: 10, netGoldBarsWithDaily: Infinity }]) {
    const restored = readAgentDailyProduction({ ...old, goldBalance });
    assert.deepEqual(restored, old);
  }
});
