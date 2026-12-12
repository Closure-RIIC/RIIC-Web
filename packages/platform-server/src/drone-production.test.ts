import assert from "node:assert/strict";
import test from "node:test";

import type { ContractRoomEfficiencyDetail, ContractScheduleModel, ContractScheduleShift } from "@riic/contracts/solver-http";
import {
  applyDroneAllocationsToSchedule,
  chooseDroneAllocations,
  droneProductionForSchedule,
  droneProductionForShift,
  droneTradeOutputForEfficiency,
  droneTradeOutputForShift,
  equivalentGoldForSchedule,
  powerEfficiencyForShift,
  powerStationsFromScheduleShift,
} from "./drone-production.ts";

function makeEfficiency(overrides: Partial<ContractRoomEfficiencyDetail> = {}): ContractRoomEfficiencyDetail {
  return {
    base_efficiency: 1,
    final_efficiency: 1,
    global_efficiency: 0,
    gold_equivalent_efficiency: 0,
    order_multiplier: 1,
    skill_efficiency: 0,
    total_efficiency: 1,
    ...overrides,
  };
}

function makeShift(index: number, durationHours: number, rooms: ContractScheduleShift["rooms"]): ContractScheduleShift {
  return {
    index,
    duration_hours: durationHours,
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
    rooms,
  };
}

function makeSchedule(shifts: ContractScheduleShift[], lmd = 0, pureGold = 0, equivalentGold = 0): ContractScheduleModel {
  return {
    profile_key: "abc_12_6_6",
    rotation_mode: "timed",
    execution_complete: true,
    daily_is_estimate: false,
    daily: {
      trade: 0,
      manufacture: 0,
      power: 0,
      production: {
        lmd,
        pure_gold: pureGold,
        battle_records: 0,
        originium_shards: 0,
        orundum: 0,
        equivalent_gold: equivalentGold,
      },
    },
    drone_accounting: {
      per_shift: [],
      total_battle_records_per_day: 0,
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
    },
    warnings: [],
    shifts,
  };
}

test("automatic allocation selects the highest-value trade room from schedule.shifts", () => {
  const layout = {
    template: "153",
    drone_cap: 0,
    scenario: {},
    rooms: [
      { id: "trade_1", kind: "trade_post" as const, level: 3, product: { trade: { order: "gold" as const } } },
      { id: "trade_2", kind: "trade_post" as const, level: 1, product: { trade: { order: "gold" as const } } },
      { id: "power_1", kind: "power_plant" as const, level: 3 },
    ],
  };
  const shift = makeShift(0, 12, [
    { room_id: "power_1", facility: "power_plant", level: 3, slots: [{ operator: "雷蛇" }], efficiency: makeEfficiency({ total_efficiency: 0.2, final_efficiency: 0.2 }) },
    { room_id: "trade_1", facility: "trade_post", level: 3, slots: [{ operator: "但书" }, { operator: "龙舌兰" }], efficiency: makeEfficiency({ total_efficiency: 1.4, order_multiplier: 1.439 }) },
    { room_id: "trade_2", facility: "trade_post", level: 1, slots: [{ operator: "但书" }], efficiency: makeEfficiency({ total_efficiency: 1.1, order_multiplier: 1.9484 }) },
  ]);
  const [allocation] = chooseDroneAllocations({ layout, schedule: makeSchedule([shift]) });
  assert.equal(allocation?.target.roomId, "trade_2");
});

test("power efficiency includes one shared base, working-operator bonuses, and station efficiency", () => {
  assert.ok(Math.abs(powerEfficiencyForShift({
    powerStations: [
      { equivalentEfficiency: 0.235, working: true },
      { equivalentEfficiency: 0.2, working: true },
      { equivalentEfficiency: 0.15, working: true },
    ],
  }) - 1.735) < 1e-12);
});

test("twelve hours at 1.735 efficiency produces 208.2 drones and 0.43375 equivalent efficiency", () => {
  const result = droneProductionForShift({
    powerStations: [
      { equivalentEfficiency: 0.235, working: true },
      { equivalentEfficiency: 0.2, working: true },
      { equivalentEfficiency: 0.15, working: true },
    ],
    durationHours: 12,
  });
  assert.equal(result.drones, 208.2);
  assert.ok(Math.abs(result.equivalentEfficiency - 0.43375) < 1e-12);
});

test("equivalent gold is weighted by each shift and normalized to one day", () => {
  const schedule = makeSchedule([0, 1, 2].map((index) =>
    makeShift(index, 12, [
      { room_id: `trade_${index + 1}`, facility: "trade_post", level: 3, slots: [{ operator: "龙舌兰" }], efficiency: makeEfficiency({ gold_equivalent_efficiency: 0.5 }) },
    ]),
  ));
  // 3 × (0.5 × 10,000 × 12 / 24), then 24 / 36 = 5,000.
  assert.equal(equivalentGoldForSchedule(schedule), 5_000);
});

test("trade target conversion supports normal, dantshu, tequila, and closure", () => {
  assert.deepEqual(droneTradeOutputForEfficiency({ kind: "normal", level: 3 }, 0.43375), {
    lmd: 0.43375 * 10_265,
    goldValue: 0,
  });
  assert.deepEqual(droneTradeOutputForEfficiency({ kind: "dantshu", level: 2 }, 0.43375), {
    lmd: 0.43375 * 18_591.55,
    goldValue: 0,
  });
  assert.deepEqual(droneTradeOutputForEfficiency({ kind: "tequila" }, 0.43375), {
    lmd: 0.43375 * 12_739.73,
    goldValue: 0.43375 * 2_328.77,
  });
  assert.deepEqual(droneTradeOutputForEfficiency({ kind: "closure" }, 0.43375), {
    lmd: 0.43375 * 12_000,
    goldValue: 0.43375 * 2_000,
  });
});

test("a complete shift conversion reproduces the stated tequila example", () => {
  const result = droneTradeOutputForShift({
    powerStations: [
      { equivalentEfficiency: 0.235, working: true },
      { equivalentEfficiency: 0.2, working: true },
      { equivalentEfficiency: 0.15, working: true },
    ],
    durationHours: 12,
    target: { kind: "tequila" },
  });
  assert.equal(result.drones, 208.2);
  assert.ok(Math.abs(result.equivalentEfficiency - 0.43375) < 1e-12);
  assert.ok(Math.abs(result.lmd - 5525.86) < 0.1);
  assert.ok(Math.abs(result.goldValue - 1010.1) < 0.1);
});

test("zero or missing equivalent efficiency does not receive the working-station bonus", () => {
  const layout = {
    template: "243",
    drone_cap: 0,
    scenario: {},
    rooms: [
      { id: "power_1", kind: "power_plant" as const, level: 3 },
      { id: "power_2", kind: "power_plant" as const, level: 3 },
    ],
  };
  const shift = makeShift(0, 12, [
    { room_id: "power_1", facility: "power_plant", level: 3, slots: [{ operator: "Lancet-2" }], efficiency: makeEfficiency({ total_efficiency: 0, final_efficiency: 0 }) },
    { room_id: "power_2", facility: "power_plant", level: 3, slots: [{ operator: "Lancet-2" }] },
  ]);
  const stations = powerStationsFromScheduleShift(layout, shift);
  assert.deepEqual(stations.map(({ working }) => working), [false, false]);
  assert.equal(powerEfficiencyForShift({ powerStations: stations }), 1);
});

test("allocation enumerates shifts, counts special-trade gold, and prefers the closest balance", () => {
  const layout = {
    template: "243",
    drone_cap: 0,
    scenario: {},
    rooms: [
      { id: "trade_1", kind: "trade_post" as const, level: 3, product: { trade: { order: "gold" as const } } },
      { id: "factory_1", kind: "factory" as const, level: 3, product: { factory: { recipe: "gold" as const } } },
      { id: "power_1", kind: "power_plant" as const, level: 3 },
    ],
  };
  const schedule = makeSchedule(
    [0, 1].map((index) =>
      makeShift(index, 12, [
        { room_id: "trade_1", facility: "trade_post", level: 3, slots: [{ operator: "龙舌兰" }] },
        { room_id: "factory_1", facility: "factory", level: 3, product: { factory: { recipe: "gold" } }, slots: [{ operator: "砾" }] },
        { room_id: "power_1", facility: "power_plant", level: 3, slots: [{ operator: "雷蛇" }], efficiency: makeEfficiency({ total_efficiency: 0.2, final_efficiency: 0.2 }) },
      ]),
    ),
    25_000,
    20_000,
  );
  const allocations = chooseDroneAllocations({ layout, schedule });
  assert.equal(allocations.length, 2);
  assert.ok(allocations.some(({ target }) => target.product === "gold"));
  assert.ok(allocations.some(({ target }) => target.product === "lmd"));
});

test("153 always accelerates experience and falls back to trade when no experience factory exists", () => {
  const layout = {
    template: "153",
    drone_cap: 0,
    scenario: {},
    rooms: [
      { id: "trade_1", kind: "trade_post" as const, level: 3, product: { trade: { order: "gold" as const } } },
      { id: "power_1", kind: "power_plant" as const, level: 3 },
    ],
  };
  const shift = makeShift(0, 12, [
    { room_id: "trade_1", facility: "trade_post", level: 3, slots: [] },
    { room_id: "power_1", facility: "power_plant", level: 3, slots: [{ operator: "雷蛇" }], efficiency: makeEfficiency({ total_efficiency: 0.2, final_efficiency: 0.2 }) },
  ]);
  const [fallback] = chooseDroneAllocations({ layout, schedule: makeSchedule([shift]) });
  assert.equal(fallback?.target.product, "lmd");
});

test("automatic drone allocations store targets in schedule shift events without mutating input", () => {
  const layout = {
    template: "153",
    drone_cap: 0,
    scenario: {},
    rooms: [
      { id: "trade_1", kind: "trade_post" as const, level: 3, product: { trade: { order: "gold" as const } } },
      { id: "power_1", kind: "power_plant" as const, level: 3 },
    ],
  };
  const schedule = makeSchedule([0, 1].map((index) =>
    makeShift(index, 12, [
      { room_id: "trade_1", facility: "trade_post", level: 3, slots: [] },
      { room_id: "power_1", facility: "power_plant", level: 3, slots: [{ operator: "雷蛇" }], efficiency: makeEfficiency({ total_efficiency: 0.2, final_efficiency: 0.2 }) },
    ]),
  ));
  const updated = applyDroneAllocationsToSchedule({ layout, schedule });
  assert.equal(schedule.shifts[0]?.events.drone_target_room_id, undefined);
  assert.equal(updated.shifts[0]?.events.drone_target_room_id, "trade_1");
  assert.equal(updated.shifts[1]?.events.drone_target_room_id, "trade_1");
  const daily = droneProductionForSchedule({ layout, schedule });
  assert.ok(daily.lmd > 0);
});
