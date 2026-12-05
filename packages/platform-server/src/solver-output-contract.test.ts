import assert from "node:assert/strict";
import test from "node:test";

import { assertUniqueOperboxIdentities } from "./plan-solver-input.ts";
import {
  assertCompleteSolverOutput,
  assertValidManualEvaluateResponse,
  assertValidMoodSimulateResponse,
  assertValidScheduleExportResponse,
  assertValidScheduleImportResponse,
  assertValidScheduleModel,
  solverObservationFromPlanRecord,
} from "./solver-output-contract.ts";

function makeDaily() {
  return {
    manufacture: 2,
    power: 1,
    trade: 1,
    production: {
      lmd: 100,
      pure_gold: 10,
      battle_records: 5,
      originium_shards: 0,
      orundum: 0,
    },
  };
}

function makeDroneAccounting() {
  return {
    per_shift: [],
    total_battle_records_per_day: 0,
    total_lmd_per_day: 0,
    total_pure_gold_per_day: 0,
  };
}

function makeShift(index: number, duration_hours: number, extraRooms: Array<Record<string, unknown>> = []) {
  return {
    index,
    duration_hours,
    efficiencies: {
      manufacture_efficiency: 2,
      power_efficiency: 1,
      trade_efficiency: 1,
      weighted_manufacture: 2,
      weighted_power: 1,
      weighted_trade: 1,
    },
    events: {},
    warnings: [],
    rooms: [
      {
        room_id: "control",
        facility: "control_center",
        level: 5,
        slots: [{ operator: "阿米娅" }],
      },
      {
        room_id: "factory_1",
        facility: "factory",
        level: 3,
        product: { factory: { recipe: "originium" } },
        slots: [{ operator: "迷迭香" }],
        efficiency: {
          base_efficiency: 1,
          skill_efficiency: 0.4,
          global_efficiency: 0.05,
          total_efficiency: 1.45,
          order_multiplier: 1,
          final_efficiency: 1.45,
          gold_equivalent_efficiency: 0,
          daily_output: 20,
          output_kind: "orundum",
          rule_id: "rosmontis_rule",
        },
      },
      ...extraRooms,
    ],
    periods: [["08:00", "20:00"]],
  };
}

function makeAutoMeta(shift_hours: [number, number]) {
  return {
    mode: "auto_rotation",
    complete: true,
    fiammetta: { enabled: false, exchanges: [] },
    timing: { shift_hours },
    constant_dorm_support: [],
  };
}

function makeValidSolveResponse(
  scheduleOverrides: Record<string, unknown> = {},
  extraTopLevel: Record<string, unknown> = {},
) {
  return {
    contract_version: 2,
    profile: {
      schema_version: 5,
      domains: [{ id: "trade" }],
      summary: { owned: 10 },
    },
    schedule: {
      profile_key: "auto",
      rotation_mode: "auto_rotation",
      execution_complete: true,
      daily_is_estimate: true,
      daily: makeDaily(),
      drone_accounting: makeDroneAccounting(),
      warnings: [],
      auto_metadata: makeAutoMeta([24, 24]),
      shifts: [makeShift(0, 24), makeShift(1, 24)],
      ...scheduleOverrides,
    },
    training_advice: {
      schema_version: 2,
      context: {},
      newbie_section_status: "complete",
      incomplete_newbie: [],
      combinations: [],
      recommendations: [],
    },
    ...extraTopLevel,
  };
}

test("assertCompleteSolverOutput validates contract_version 2 auto_rotation, timed presets, and single topology", () => {
  assert.doesNotThrow(() => assertCompleteSolverOutput(makeValidSolveResponse(), "auto"));

  // Reject missing/invalid contract_version or legacy maa/rotation without schedule
  assert.throws(
    () => assertCompleteSolverOutput({ ...makeValidSolveResponse(), contract_version: 1 }, "auto"),
    /unsupported contract_version/,
  );
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidSolveResponse({
          profile_key: "main_backup_24_24",
          rotation_mode: "timed",
          auto_metadata: null,
        }),
        "auto",
      ),
    /incomplete or mismatched schedule rotation/,
  );

  // Explicit { topology: 'auto', shift_hours: [16, 8] } rejects silent [24, 24] fallback
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidSolveResponse({
        profile_key: "generic_main_backup",
        auto_metadata: makeAutoMeta([16, 8]),
        shifts: [makeShift(0, 16), makeShift(1, 8)],
      }),
      { topology: "auto", shift_hours: [16, 8] },
    ),
  );
  assert.throws(
    () => assertCompleteSolverOutput(makeValidSolveResponse(), { topology: "auto", shift_hours: [16, 8] }),
    /incomplete or mismatched schedule rotation/,
  );

  // Named timed preset rejects 1e-6 shift duration drift, while custom generic_main_backup accepts exact match
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidSolveResponse({
          profile_key: "main_backup_12_12",
          rotation_mode: "timed",
          auto_metadata: undefined,
          shifts: [makeShift(0, 12.0000005), makeShift(1, 12)],
        }),
        "main_backup_12_12",
      ),
    /incomplete or mismatched schedule rotation/,
  );
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidSolveResponse({
        profile_key: "generic_main_backup",
        rotation_mode: "timed",
        auto_metadata: undefined,
        shifts: [makeShift(0, 12.0000005), makeShift(1, 12)],
      }),
      { topology: "main_backup", shift_hours: [12.0000005, 12] },
    ),
  );

  // Single-shift 24h preset and custom single topology
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidSolveResponse({
        profile_key: "single_24",
        rotation_mode: "timed",
        auto_metadata: undefined,
        shifts: [makeShift(0, 24)],
      }),
      "single_24",
    ),
  );
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidSolveResponse({
        profile_key: "generic_single",
        rotation_mode: "timed",
        auto_metadata: undefined,
        shifts: [makeShift(0, 18)],
      }),
      { topology: "single", shift_hours: [18] },
    ),
  );

  // Auto-rotation 1e-6 drift on auto_metadata.timing or shifts[].duration_hours is rejected
  const driftedTiming = makeValidSolveResponse();
  driftedTiming.schedule.auto_metadata = makeAutoMeta([24.0000005, 24]);
  assert.throws(
    () => assertCompleteSolverOutput(driftedTiming, "auto"),
    /incomplete or mismatched schedule rotation/,
  );
  const driftedShift = makeValidSolveResponse();
  driftedShift.schedule.shifts[0]!.duration_hours = 24.0000005;
  assert.throws(
    () => assertCompleteSolverOutput(driftedShift, "auto"),
    /incomplete or mismatched schedule rotation/,
  );
});

test("assertValidScheduleModel validates training_room slots, rejects duplicates/empty/overlong/cross-room conflicts", () => {
  const validSchedule = makeValidSolveResponse({
    profile_key: "abc_12_6_6",
    rotation_mode: "timed",
    auto_metadata: undefined,
    shifts: [
      makeShift(0, 12, [{
        room_id: "train_1",
        facility: "training_room",
        level: 3,
        slots: [{ operator: " 能天使 ", skill_index: 0 }, { operator: "德克萨斯", skill_index: 1 }],
      }]),
      makeShift(1, 6),
      makeShift(2, 6),
    ],
  }).schedule;
  assert.doesNotThrow(() => assertValidScheduleModel(validSchedule, { expectedMode: "timed" }));

  const scenarios = [
    {
      label: "duplicate within training_room",
      slots: [{ operator: "能天使" }, { operator: "能天使" }],
      pattern: /cannot assign duplicate operator/,
    },
    {
      label: "empty operator name",
      slots: [{ operator: "   " }],
      pattern: /cannot be empty/,
    },
    {
      label: "long operator name",
      slots: [{ operator: "干".repeat(81) }],
      pattern: /exceeds 80 characters/,
    },
    {
      label: "conflict with non-training room in same shift",
      slots: [{ operator: "阿米娅" }],
      pattern: /conflicts with other rooms/,
    },
  ];
  // Reject conflict with non-training room in same shift (`rooms[2]` because `rooms[1]` is factory_1)
  for (const scenario of scenarios) {
    const invalid = structuredClone(validSchedule);
    invalid.shifts[0]!.rooms[2]!.slots = scenario.slots;
    assert.throws(() => assertValidScheduleModel(invalid), scenario.pattern, scenario.label);
  }
  const badPeriods = structuredClone(validSchedule);
  (badPeriods.shifts[0]! as { periods?: unknown }).periods = [["08:00"]];
  assert.throws(() => assertValidScheduleModel(badPeriods), /periods are invalid/);
});

test("assertUniqueOperboxIdentities rejects duplicate ids, duplicate names, and leading/trailing spaces without mutating", () => {
  const duplicateNames = [
    { id: "char_1", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 },
    { id: "char_2", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 },
  ];
  assert.throws(() => assertUniqueOperboxIdentities(duplicateNames), /干员名称重复：阿米娅/);
  assert.equal(duplicateNames[1]?.name, "阿米娅");

  assert.throws(
    () =>
      assertUniqueOperboxIdentities([
        { id: "char_1", name: "阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 },
        { id: "char_1", name: "能天使", elite: 2, level: 90, own: true, potential: 6, rarity: 6 },
      ]),
    /干员 ID 重复：char_1/,
  );

  assert.throws(
    () =>
      assertUniqueOperboxIdentities([
        { id: "char_1", name: " 阿米娅", elite: 2, level: 80, own: true, potential: 6, rarity: 5 },
      ]),
    /不能包含首尾空格/,
  );
});

test("solverObservationFromPlanRecord extracts normalized v2/HTTP observations and ignores legacy records", () => {
  const raw = {
    solver: {
      contract_version: 2,
      protocol_version: 2,
      plan_schema_version: 100,
      plan_contract_sha256: "D".repeat(64),
      solver_executable_sha256: "E".repeat(64),
      data_fingerprint: "fp-2026",
      observed_at: "2026-12-01T01:02:03.000Z",
    },
  };
  assert.deepEqual(solverObservationFromPlanRecord(raw), {
    contract_version: 2,
    protocol_version: 2,
    plan_schema_version: 100,
    plan_contract_sha256: "d".repeat(64),
    solver_executable_sha256: "e".repeat(64),
    data_fingerprint: "fp-2026",
    observed_at: "2026-12-01T01:02:03.000Z",
  });
  assert.equal(solverObservationFromPlanRecord({ success: true }), null);
  assert.equal(solverObservationFromPlanRecord(null), null);
});

test("assertValidManualEvaluateResponse, assertValidMoodSimulateResponse, and schedule import/export enforce strict v2 enums", () => {
  const validManual = {
    contract_version: 2,
    mode: "efficiency",
    schedule: makeValidSolveResponse({
      profile_key: "manual",
      rotation_mode: "manual",
      auto_rotation: undefined,
      daily_is_estimate: false,
      shifts: [makeShift(0, 12)],
    }).schedule,
    warnings: [],
    effective_dorm_locks: [],
    elapsed_ms: 1,
  };
  assert.doesNotThrow(() => assertValidManualEvaluateResponse(validManual, "efficiency"));

  const badEfficiency = structuredClone(validManual);
  (badEfficiency.schedule.shifts[0]!.rooms[1]!.efficiency as unknown as Record<string, unknown>).base_efficiency = "bad";
  assert.throws(() => assertValidManualEvaluateResponse(badEfficiency), /room entry is invalid/);

  const badFacility = structuredClone(validManual);
  (badFacility.schedule.shifts[0]!.rooms[0]! as { facility: string }).facility = "invalid_facility";
  assert.throws(() => assertValidManualEvaluateResponse(badFacility), /room entry is invalid/);

  const badDroneFacility = structuredClone(validManual);
  badDroneFacility.schedule.drone_accounting = {
    per_shift: [{
      shift_index: 0,
      battle_records_per_day: 0,
      lmd_per_day: 0,
      pure_gold_per_day: 0,
      target_facility: "bad_facility",
    }],
    total_battle_records_per_day: 0,
    total_lmd_per_day: 0,
    total_pure_gold_per_day: 0,
  };
  assert.throws(() => assertValidManualEvaluateResponse(badDroneFacility), /drone_accounting is invalid/);

  assert.throws(
    () =>
      assertValidMoodSimulateResponse({
        input_version: "1",
        total_hours: 24,
        elapsed_ms: 1,
        names: ["阿米娅"],
        breakpoints: [0, 24],
        cycle_ends: [{ 阿米娅: 24 }],
        effective_dorm_locks: [],
        warnings: [],
        points: [],
        segments: [],
        events: [{
          cycle: 0,
          shift: 0,
          seq: 0,
          time: 12,
          kind: "unknown_kind",
          operator: "阿米娅",
          moods_before: {},
          moods_after: {},
          rooms_before: {},
          rooms_after: {},
        }],
        idle_candidates: [],
      }),
    /events are invalid/,
  );

  assert.doesNotThrow(() =>
    assertValidScheduleImportResponse({
      detected_format: "maa",
      layout: { template: "243", drone_cap: 235, scenario: {}, rooms: [] },
      schedule: { schedule_mode: "period", shifts: [{ duration_hours: 12, periods: [["08:00", "20:00"]], rooms: [] }] },
      lossy_notes: [],
    }),
  );
  assert.throws(
    () =>
      assertValidScheduleImportResponse({
        detected_format: "maa",
        layout: { template: "243", drone_cap: 235, scenario: {}, rooms: [] },
        schedule: { schedule_mode: "period", shifts: [{ duration_hours: 12, periods: [["08:00"]], rooms: [] }] },
      }),
    /schedule draft is invalid/,
  );
  assert.throws(
    () =>
      assertValidScheduleImportResponse({
        detected_format: "unknown",
        layout: { rooms: [] },
        schedule: { schedule_mode: "sequential", shifts: [] },
      }),
    /detected_format/,
  );

  assert.doesNotThrow(() =>
    assertValidScheduleExportResponse({
      target_format: "maa",
      maa_document: {
        title: "test",
        description: "desc",
        plans: [{ name: "B1", period: [["00:00", "23:59"]], rooms: {} }],
      },
      lossy_notes: [],
    }, "maa"),
  );
  assert.throws(
    () =>
      assertValidScheduleExportResponse({
        target_format: "maa",
        maa_document: { plans: [] },
      }, "maa"),
    /missing MAA document/,
  );
  assert.doesNotThrow(() =>
    assertValidScheduleExportResponse({
      target_format: "mower",
      mower_document: {
        conf: {
          exhaust_require: "",
          ling_xi: 1,
          ope_resting_priority: "",
          refresh_drained: "",
          refresh_trading: "",
          rest_in_full: "",
          resting_priority: "",
          workaholic: "",
        },
        plan1: {
          room_1: { name: "control", plans: [{ agent: "阿米娅" }] },
        },
      },
    }, "mower"),
  );
  assert.throws(
    () =>
      assertValidScheduleExportResponse({
        target_format: "mower",
        mower_document: {
          conf: {
            exhaust_require: "",
            ling_xi: 1,
            ope_resting_priority: "",
            refresh_drained: "",
            refresh_trading: "",
            rest_in_full: "",
            resting_priority: "",
            workaholic: "",
          },
          plans: [],
        },
      }, "mower"),
    /missing Mower document/,
  );
});
