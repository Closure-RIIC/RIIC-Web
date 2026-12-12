import assert from "node:assert/strict";
import test from "node:test";

import { createCalculatorProductionPresentation, createManualProductionPresentation } from "./production-summary-adapters.ts";
import type { ContractScheduleModel } from "@riic/contracts/solver-http";
import type { BaseBlueprint } from "@riic/arknights-domain/types";

const layout: BaseBlueprint = {
  template: "243",
  drone_cap: 0,
  scenario: {},
  rooms: [{ id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } }],
};
const schedule: ContractScheduleModel = {
  profile_key: "abc_12_12_12",
  rotation_mode: "timed",
  execution_complete: true,
  daily_is_estimate: false,
    drone_accounting: {
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
      total_battle_records_per_day: 0,
      per_shift: [],
    },
    shifts: [{
      index: 0,
      duration_hours: 24,
      efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      events: {},
      rooms: [{
        room_id: "trade_1",
        facility: "trade_post",
        level: 3,
        slots: [],
        product: { trade: { order: "gold" } },
        efficiency: {
          base_efficiency: 1,
          skill_efficiency: 0,
          global_efficiency: 0,
          total_efficiency: 1,
          order_multiplier: 1,
          final_efficiency: 1,
          gold_equivalent_efficiency: 1,
        },
      }],
    }],
  daily: { trade: 1, manufacture: 0, power: 0, production: { lmd: 12_345, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
};

test("calculator presentation keeps solver totals authoritative", () => {
  const model = createCalculatorProductionPresentation({ layout, schedule });
  assert.equal(model.source, "solver");
  assert.equal(model.groups.find((group) => group.id === "lmd")?.primary.amount.value, 12_345);
});

test("manual presentation stays pending until evaluated", () => {
  const model = createManualProductionPresentation({ computed: false, layout, evaluation: null });
  assert.equal(model.source, "pending");
  assert.equal(model.detailsAvailable, false);
});

test("manual presentation never treats non-ManualPlanResult schedule production as solver output", () => {
  const model = createManualProductionPresentation({ computed: true, layout, evaluation: { schedule, warnings: [], elapsedMs: 1 } });
  assert.equal(model.source, "estimate");
  assert.equal(model.solverProduction, null);
});
