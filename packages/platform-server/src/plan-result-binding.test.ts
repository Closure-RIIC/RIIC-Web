import assert from "node:assert/strict";
import test from "node:test";

import type { PublicPlanData } from "@riic/arknights-domain/types";
import { publicPlanSha256, resolveSavedPlanCalculationContext } from "./plan-result-binding.ts";

function result(durationMs = 100): PublicPlanData {
  return {
    contractVersion: 2,
    profile: { name: "test" },
    schedule: {
      profile_key: "abc_12_6_6",
      rotation_mode: "timed",
      execution_complete: true,
      daily_is_estimate: false,
      daily: {
        manufacture: 0,
        power: 0,
        trade: 0,
        production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 },
      },
      drone_accounting: {
        per_shift: [],
        total_battle_records_per_day: 0,
        total_lmd_per_day: 0,
        total_pure_gold_per_day: 0,
      },
      warnings: [],
      shifts: [],
    },
    durationMs,
    diagnosticId: "diagnostic-1",
  } as unknown as PublicPlanData;
}

test("public plan binding is stable across object key order", () => {
  const original = result();
  const reordered = {
    diagnosticId: original.diagnosticId,
    durationMs: original.durationMs,
    schedule: original.schedule,
    profile: original.profile,
    contractVersion: original.contractVersion,
  } as PublicPlanData;
  assert.equal(publicPlanSha256(original), publicPlanSha256(reordered));
});

test("public plan binding changes when persisted result data changes", () => {
  assert.notEqual(publicPlanSha256(result(100)), publicPlanSha256(result(101)));
});

test("saved plan context resolves automatic factory recipes from the computed plan", () => {
  const publicResult = result();
  publicResult.schedule.shifts = [{
    index: 0,
    duration_hours: 12,
    efficiencies: {
      manufacture_efficiency: 0,
      power_efficiency: 0,
      trade_efficiency: 0,
      weighted_manufacture: 0,
      weighted_power: 0,
      weighted_trade: 0,
    },
    events: {},
    warnings: [],
    rooms: [{
      room_id: "manu_1",
      facility: "factory",
      level: 3,
      product: { factory: { recipe: "gold" } },
      slots: [],
    }],
  }];
  const context = resolveSavedPlanCalculationContext({
    presetLabel: "243",
    layout: {
      template: "243",
      drone_cap: 235,
      scenario: {},
      rooms: [{ id: "manu_1", kind: "factory", level: 3, product: { factory: { recipe: "all" } } }],
    },
    rotationProfile: "abc_12_6_6",
    fiammettaEnabled: false,
  }, publicResult);
  assert.deepEqual(context.layout.rooms[0]?.product, { factory: { recipe: "gold" } });
});
