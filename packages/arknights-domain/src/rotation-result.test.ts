import assert from "node:assert/strict";
import test from "node:test";

import {
  hasExplicitInvalidShiftDuration,
  isValidAutoRotationShape,
  isValidRotationAutoContract,
  isValidRotationTimingOutput,
  normalizeRotationResult,
} from "./rotation-result.ts";

test("plan.compute rotation keeps the worker profile and daily summary while whitelisting shifts", () => {
  const rotation = normalizeRotationResult({
    source: {
      profile: "fiammetta_8_8_4_4",
      daily: {
        trade: 5.288,
        manufacture: 9.175,
        power: 3.552,
        production: { lmd: 34_254.5, pure_gold: 52_999, battle_records: 22_400, originium_shards: 48, orundum: 360 },
      },
      future_internal: "must not pass",
    },
    shifts: [{
      index: 3,
      duration_hours: 4,
      active_teams: ["alpha", "gamma", 7],
      resting_team: "beta",
      assignment: { rooms: ["private solver detail"] },
      notes: ["private solver note"],
      efficiencies: {
        trade_efficiency: 2.4,
        manufacture_efficiency: 5.5,
        power_efficiency: 1.2,
        room_lines: [{
          room_id: "manu_1",
          manufacture_efficiency: 1.55,
          manufacture_skill_efficiency: 0.95,
          manufacture_display_efficiency: 1.05,
          future_internal: 12,
        }],
      },
      weighted_trade: 0.4,
      weighted_manufacture: 0.917,
      weighted_power: 0.2,
    }],
    profile: {},
    fallbackProfile: "abc_12_6_6",
  });

  assert.equal(rotation.profile, "fiammetta_8_8_4_4");
  assert.deepEqual(rotation.daily, {
    trade: 5.288,
    manufacture: 9.175,
    power: 3.552,
    production: { lmd: 34_254.5, pure_gold: 52_999, battle_records: 22_400, originium_shards: 48, orundum: 360 },
  });
  assert.deepEqual(rotation.shifts[0], {
    index: 3,
    duration_hours: 4,
    active_teams: ["alpha", "gamma"],
    resting_team: "beta",
    scores: {
      trade_score: 2.4,
      manu_prod_sum: 550,
      power_charge_sum: 120,
      room_lines: [{
        room_id: "manu_1",
        final_efficiency: 1.55,
        manu_score: 155,
        manu_prod_skill: 95,
        manu_display_pct: 105,
      }],
    },
    weighted_trade: 0.4,
    weighted_manu: 0.917,
    weighted_power: 0.2,
  });
  assert.equal("efficiencies" in rotation.shifts[0], false);
  assert.equal("assignment" in rotation.shifts[0], false);
  assert.equal("notes" in rotation.shifts[0], false);
  assert.equal("future_internal" in rotation, false);
});

test("legacy rotation falls back through result and profile fields", () => {
  const rotation = normalizeRotationResult({
    source: {
      rotation: "main_backup_12_12",
      daily_trade_efficiency: 4.2,
      daily_manufacture_efficiency: 8.4,
      daily_power_efficiency: 3.1,
      shifts: [{
        scores: {
          trade_score: 1.8,
          manu_prod_sum: 420,
          power_charge_sum: 110,
          room_lines: [{ room_id: "trade_1", final_efficiency: 1.8, trade_score: 1.8, trade_skill_pct: 80 }],
        },
      }, { scores: {} }],
    },
    profile: { rotation_profile: "abc_12_6_6", rotation: {} },
    fallbackProfile: "abyssal_7_5_7_5",
  });

  assert.equal(rotation.profile, "main_backup_12_12");
  assert.deepEqual(rotation.daily, { trade: 4.2, manufacture: 8.4, power: 3.1 });
  assert.equal(rotation.shifts[0].duration_hours, 12);
  assert.equal(rotation.shifts[1].duration_hours, 12);
  assert.deepEqual(rotation.shifts[0].scores.room_lines[0], {
    room_id: "trade_1",
    final_efficiency: 1.8,
    trade_score: 1.8,
    trade_skill_pct: 80,
  });
});

test("legacy room totals migrate to final_efficiency at the protocol boundary", () => {
  const rotation = normalizeRotationResult({
    source: {
      rotation: "main_backup_12_12",
      shifts: [{
        scores: {
          room_lines: [
            { room_id: "trade_1", trade_pct: 120 },
            { room_id: "manu_1", manu_prod_total: 145 },
            { room_id: "power_1", power_charge_speed_pct: 20 },
          ],
        },
      }],
    },
    profile: {},
    fallbackProfile: "abc_12_6_6",
  });

  assert.deepEqual(
    rotation.shifts[0].scores.room_lines.map((line) => line.final_efficiency),
    [2.2, 2.45, 1.2]
  );
});

test("worker gold-equivalent efficiency is retained in the public room-line allowlist", () => {
  const rotation = normalizeRotationResult({
    source: {
      shifts: [{
        scores: {
          room_lines: [{
            room_id: "trade_1",
            total_efficiency: 1.9,
            order_multiplier: 1.5,
            gold_equivalent_efficiency: 0.368,
          }],
        },
      }],
    },
    fallbackProfile: "abc_12_6_6",
  });
  assert.equal(rotation.shifts[0]?.scores.room_lines[0]?.gold_equivalent_efficiency, 0.368);
});

test("missing summaries use the profile snapshot and requested profile", () => {
  const rotation = normalizeRotationResult({
    source: {},
    shifts: [],
    profile: {
      rotation: {
        daily_trade_efficiency: 3,
        daily_manufacture_efficiency: 6,
        daily_power_efficiency: 2,
      },
    },
    fallbackProfile: "abyssal_7_5_7_5",
  });

  assert.equal(rotation.profile, "abyssal_7_5_7_5");
  assert.deepEqual(rotation.daily, { trade: 3, manufacture: 6, power: 2 });
});

test("partial, negative, or non-finite solver production is omitted instead of becoming zero", () => {
  for (const production of [
    { lmd: 1, pure_gold: 2, battle_records: 3, originium_shards: 4 },
    { lmd: -1, pure_gold: 2, battle_records: 3, originium_shards: 4, orundum: 5 },
    { lmd: 1, pure_gold: 2, battle_records: Number.NaN, originium_shards: 4, orundum: 5 },
  ]) {
    const rotation = normalizeRotationResult({
      source: { daily: { trade: 1, manufacture: 2, power: 3, production } },
      fallbackProfile: "abc_12_6_6",
    });
    assert.equal(rotation.daily.production, undefined);
  }
});

test("auto_rotation 24/24 never collapses to main_backup_24_24 and preserves warnings + solve flags", () => {
  const rotation = normalizeRotationResult({
    source: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: {
        mode: "auto_rotation",
        timing: { shift_hours: [24, 24] },
        rooms: [],
      },
      daily_is_estimate: true,
      maa_execution_complete: false,
      warnings: ["自动轮换估算告警", "基建无人机未分配完"],
      shifts: [
        { index: 0, duration_hours: 24 },
        { index: 1, duration_hours: 24 },
      ],
      daily: { trade: 1.5, manufacture: 4.5, power: 2 },
    },
    fallbackProfile: "auto",
    fallbackDurations: [24, 24],
  });

  assert.equal(rotation.profile, "auto");
  assert.notEqual(rotation.profile, "main_backup_24_24");
  assert.equal(rotation.rotation_mode, "auto_rotation");
  assert.equal(rotation.auto_rotation?.mode, "auto_rotation");
  assert.equal(rotation.daily_is_estimate, true);
  assert.equal(rotation.maa_execution_complete, false);
  assert.deepEqual(rotation.warnings, ["自动轮换估算告警", "基建无人机未分配完"]);
});

test("auto_rotation 16/8 keeps profile='auto' even when upstream reports generic_main_backup", () => {
  const rotation = normalizeRotationResult({
    source: {
      profile: "generic_main_backup",
      rotation_mode: "auto_rotation",
      auto_rotation: {
        mode: "auto_rotation",
        timing: { shift_hours: [16, 8] },
        internal_debug: "must-be-stripped",
        rooms: [],
      },
      shifts: [
        { index: 0, duration_hours: 16 },
        { index: 1, duration_hours: 8 },
      ],
      daily: { trade: 2, manufacture: 4, power: 2 },
    },
    fallbackProfile: "generic_main_backup",
    fallbackDurations: [16, 8],
  });

  assert.equal(rotation.profile, "auto");
  assert.equal(rotation.rotation_mode, "auto_rotation");
  assert.equal((rotation.auto_rotation as Record<string, unknown> | null)?.internal_debug, undefined);
});

test("normalizeRotationResult preserves HTTP manufacture/power/zero room efficiencies via layout and keeps PickOne/ControlCandidateRequirement candidates only", () => {
  const rotation = normalizeRotationResult({
    source: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: {
        mode: "auto_rotation",
        timing: { shift_hours: [24, 24] },
        rooms: [],
        candidates: ["/secret/global"],
        assignment_plans: [{
          mode: "peak",
          candidates: ["/secret/plan"],
          activated: [{
            system_id: "control_pick",
            priority: 100,
            tier: "core",
            slots: [
              { kind: "fixed", operator: "阿米娅", elite: 2, facility: "control_center", room_id: "control_1", candidates: ["/secret/fixed"] },
              { kind: "pick_one", candidates: ["迷迭香", "清流"], elite: 2, facility: "control_center", room_id: "control_1" },
            ],
          }],
          control_candidate_requirements: [
            { candidates: ["令", "夕"], min_count: 1, backend_note: "keep-only-candidates-and-min-count" },
          ],
        }],
      },
      shifts: [
        {
          index: 0,
          duration_hours: 24,
          efficiencies: {
            trade_efficiency: 0,
            manufacture_efficiency: 1.8,
            power_efficiency: 1.35,
            room_lines: [
              {
                room_id: "trade_empty",
                trade_efficiency: 0,
                manufacture_efficiency: 0,
                power_efficiency: 0,
                total_efficiency: 0,
                order_multiplier: 1,
              },
              {
                room_id: "manu_1",
                trade_efficiency: 0,
                manufacture_efficiency: 1.8,
                manufacture_skill_efficiency: 0.72,
                power_efficiency: 0,
                total_efficiency: 1.8,
                order_multiplier: 1,
              },
              {
                room_id: "power_1",
                trade_efficiency: 0,
                manufacture_efficiency: 0,
                power_efficiency: 1.35,
                power_skill_efficiency: 0.3,
                total_efficiency: 1.35,
                order_multiplier: 1,
              },
            ],
          },
        },
        {
          index: 1,
          duration_hours: 24,
          efficiencies: {
            trade_efficiency: 0,
            manufacture_efficiency: 0,
            power_efficiency: 0,
            room_lines: [],
          },
        },
      ],
      daily: { trade: 0, manufacture: 1.8, power: 1.35 },
    },
    layout: {
      template: "243",
      drone_cap: 135,
      scenario: {},
      rooms: [
        { id: "trade_empty", kind: "trade_post", level: 3 },
        { id: "manu_1", kind: "factory", level: 3 },
        { id: "power_1", kind: "power_plant", level: 3 },
      ],
    },
    fallbackProfile: "auto",
    fallbackDurations: [24, 24],
  });

  const lines = rotation.shifts[0]?.scores.room_lines ?? [];
  assert.equal(lines[0]?.final_efficiency, 0);
  assert.equal(lines[1]?.final_efficiency, 1.8);
  assert.equal(lines[1]?.manu_score, 180);
  assert.equal(lines[2]?.final_efficiency, 1.35);
  assert.equal(lines[2]?.power_score, 135);

  const auto = rotation.auto_rotation as unknown as Record<string, unknown>;
  assert.equal("candidates" in auto, false);
  const plan = (auto.assignment_plans as Array<Record<string, unknown>>)[0]!;
  assert.equal("candidates" in plan, false);
  const slots = ((plan.activated as Array<Record<string, unknown>>)[0]!.slots as Array<Record<string, unknown>>);
  assert.equal("candidates" in slots[0]!, false);
  assert.deepEqual(slots[1]!.candidates, ["迷迭香", "清流"]);
  assert.deepEqual(plan.control_candidate_requirements, [{ candidates: ["令", "夕"], min_count: 1, backend_note: "keep-only-candidates-and-min-count" }]);

  const serveOmittedZeroRotation = normalizeRotationResult({
    source: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
      shifts: [
        {
          index: 0,
          duration_hours: 24,
          efficiencies: {
            trade_efficiency: 0,
            manufacture_efficiency: 0,
            power_efficiency: 0,
            room_lines: [
              { room_id: "trade_empty", operator_count: 0, order_multiplier: 1 },
              { room_id: "manu_empty", operator_count: 0, order_multiplier: 1 },
              { room_id: "power_empty", operator_count: 0, order_multiplier: 1 },
            ],
          },
        },
        {
          index: 1,
          duration_hours: 24,
          efficiencies: {
            trade_efficiency: 0,
            manufacture_efficiency: 0,
            power_efficiency: 0,
            room_lines: [],
          },
        },
      ],
      daily: { trade: 0, manufacture: 0, power: 0 },
    },
    layout: {
      template: "243",
      drone_cap: 135,
      scenario: {},
      rooms: [
        { id: "trade_empty", kind: "trade_post", level: 3 },
        { id: "manu_empty", kind: "factory", level: 3 },
        { id: "power_empty", kind: "power_plant", level: 3 },
      ],
    },
    fallbackProfile: "auto",
    fallbackDurations: [24, 24],
  });
  const serveLines = serveOmittedZeroRotation.shifts[0]?.scores.room_lines ?? [];
  assert.equal(serveLines[0]?.final_efficiency, 0);
  assert.equal(serveLines[1]?.final_efficiency, 0);
  assert.equal(serveLines[2]?.final_efficiency, 0);
});

test("auto_rotation strict contract rejects missing/null metadata, mode conflicts, and empty timing while allowing timed to omit auto_rotation", () => {
  assert.equal(isValidAutoRotationShape({ mode: "timed", timing: { shift_hours: [24, 24] }, rooms: [] }), false);
  assert.equal(isValidAutoRotationShape({ mode: "auto_rotation", timing: {}, rooms: [] }), false);
  assert.equal(isValidAutoRotationShape({ mode: "auto_rotation", rooms: [] }), false);

  // auto_rotation mode requires non-null auto_rotation
  assert.equal(isValidRotationAutoContract({
    rotation: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: null,
      shifts: [{ index: 0, duration_hours: 16 }, { index: 1, duration_hours: 8 }],
    },
    expectedMode: "auto_rotation",
  }), false);
  assert.equal(isValidRotationAutoContract({
    rotation: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      shifts: [{ index: 0, duration_hours: 16 }, { index: 1, duration_hours: 8 }],
    },
  }), false);

  // conflicting mode inside auto_rotation or empty timing must throw in normalizeRotationResult
  assert.throws(() => normalizeRotationResult({
    source: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "timed", timing: { shift_hours: [16, 8] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 16 }, { index: 1, duration_hours: 8 }],
    },
    fallbackProfile: "auto",
  }));
  assert.throws(() => normalizeRotationResult({
    source: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: {}, rooms: [] },
      shifts: [{ index: 0, duration_hours: 16 }, { index: 1, duration_hours: 8 }],
    },
    fallbackProfile: "auto",
  }));

  // timed mode allows omitting auto_rotation
  assert.equal(isValidRotationAutoContract({
    rotation: {
      profile: "main_backup_24_24",
      rotation_mode: "timed",
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
    expectedMode: "timed",
  }), true);
  assert.equal(isValidRotationAutoContract({
    rotation: {
      profile: "main_backup_24_24",
      rotation_mode: "timed",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
    expectedMode: "timed",
  }), false);

  // 历史别名 rotation.rotation="auto" / profile.rotation_profile="auto" 缺 auto_rotation 时首轮即拒收
  assert.equal(isValidRotationAutoContract({
    rotation: {
      rotation: "auto",
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
  }), false);
  assert.equal(isValidRotationAutoContract({
    rotation: {
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
    profile: { rotation_profile: "auto" },
  }), false);
  assert.throws(() => normalizeRotationResult({
    source: {
      rotation: "auto",
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
    fallbackProfile: "abc_12_6_6",
  }));

  // isValidRotationTimingOutput: auto_16_8 拒绝 [24,24] 和 shifts:[]，abc_12_6_6 拒绝缺班
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "auto", shift_hours: [16, 8] },
    rotation: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "auto", shift_hours: [16, 8] },
    rotation: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      shifts: [],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "auto", shift_hours: [16, 8] },
    rotation: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 16 }, { index: 1, duration_hours: 8 }],
    },
  }), true);
  assert.equal(isValidRotationTimingOutput({
    requested: "abc_12_6_6",
    rotation: {
      profile: "abc_12_6_6",
      shifts: [],
    },
  }), false);

  // 无请求键时，auto_rotation 必须内部一致：shifts:[]、缺班、非正数时长或与 shift_hours 不符均拒收
  assert.equal(isValidRotationAutoContract({
    rotation: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      shifts: [],
    },
  }), false);
  assert.equal(isValidRotationAutoContract({
    rotation: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 16 }],
    },
  }), false);
  assert.equal(isValidRotationAutoContract({
    rotation: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      shifts: [{ index: 0 }, { index: 1, duration_hours: 8 }],
    },
  }), false);
  assert.equal(isValidRotationAutoContract({
    rotation: {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
  }), false);

  // 自定义定时请求（custom_zb_* / custom_abc_*）须校验 rotation.profile 拓扑及命名预设时长一致性
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [16, 8] },
    rotation: {
      profile: "generic_main_backup",
      shifts: [{ index: 0, duration_hours: 16 }, { index: 1, duration_hours: 8 }],
    },
  }), true);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [16, 8] },
    rotation: {
      profile: "abc_12_6_6",
      shifts: [{ index: 0, duration_hours: 16 }, { index: 1, duration_hours: 8 }],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [16, 8] },
    rotation: {
      profile: "main_backup_24_24",
      shifts: [{ index: 0, duration_hours: 16 }, { index: 1, duration_hours: 8 }],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [24, 24] },
    rotation: {
      profile: "main_backup_24_24",
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
  }), true);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [24, 24] },
    rotation: {
      profile: "generic_main_backup",
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
  }), true);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "abc", shift_hours: [10, 7, 7] },
    rotation: {
      profile: "generic_abc",
      shifts: [{ index: 0, duration_hours: 10 }, { index: 1, duration_hours: 7 }, { index: 2, duration_hours: 7 }],
    },
  }), true);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "abc", shift_hours: [10, 7, 7] },
    rotation: {
      profile: "abc_12_6_6",
      shifts: [{ index: 0, duration_hours: 10 }, { index: 1, duration_hours: 7 }, { index: 2, duration_hours: 7 }],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "abc", shift_hours: [12, 6, 6] },
    rotation: {
      profile: "abc_12_6_6",
      shifts: [{ index: 0, duration_hours: 12 }, { index: 1, duration_hours: 6 }, { index: 2, duration_hours: 6 }],
    },
  }), true);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "abc", shift_hours: [12, 6, 6] },
    rotation: {
      profile: "generic_main_backup",
      shifts: [{ index: 0, duration_hours: 12 }, { index: 1, duration_hours: 6 }, { index: 2, duration_hours: 6 }],
    },
  }), false);
});

test("isValidRotationTimingOutput enforces live rotation.profile contract, separates legacy aliases, and uses exact named preset durations", () => {
  // 1. 实时校验 (allowLegacyProfileAlias=false) 在 auto / auto_* 下不得放行缺失、未知或仅靠 rotation.rotation 别名的结果
  for (const requested of ["auto", { topology: "auto", shift_hours: [16, 8] }] as const) {
    const validHours = requested === "auto" ? [24, 24] : [16, 8];
    const baseAutoRotation = {
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: validHours }, rooms: [] },
      shifts: [
        { index: 0, duration_hours: validHours[0] },
        { index: 1, duration_hours: validHours[1] },
      ],
    };
    assert.equal(isValidRotationTimingOutput({ requested, rotation: { ...baseAutoRotation } }), false);
    assert.equal(isValidRotationTimingOutput({ requested, rotation: { ...baseAutoRotation, profile: "unknown_profile" } }), false);
    assert.equal(isValidRotationTimingOutput({ requested, rotation: { ...baseAutoRotation, profile: null } }), false);
    assert.equal(isValidRotationTimingOutput({ requested, rotation: { ...baseAutoRotation, profile: 123 } }), false);
    assert.equal(isValidRotationTimingOutput({ requested, rotation: { ...baseAutoRotation, rotation: "auto" } }), false);
    assert.equal(isValidRotationTimingOutput({ requested, rotation: { ...baseAutoRotation, profile: "auto" } }), true);
    assert.equal(isValidRotationTimingOutput({ requested, rotation: { ...baseAutoRotation, profile: "generic_main_backup" } }), true);

    // 历史别名仅在 allowLegacyProfileAlias=true 时接受无 profile + rotation.rotation="auto"，但仍拒收显式未知字符串
    assert.equal(isValidRotationTimingOutput({
      requested,
      rotation: { ...baseAutoRotation, rotation: "auto" },
      allowLegacyProfileAlias: true,
    }), true);
    assert.equal(isValidRotationTimingOutput({
      requested,
      rotation: { ...baseAutoRotation, profile: "unknown_profile" },
      allowLegacyProfileAlias: true,
    }), false);
  }

  // 2. 命名预设精确相等（去除 1e-6 容差，与 Rust rotation_types.rs:446 对齐）
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [12, 12] },
    rotation: {
      profile: "main_backup_12_12",
      shifts: [{ index: 0, duration_hours: 12 }, { index: 1, duration_hours: 12 }],
    },
  }), true);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [12.0000005, 12] },
    rotation: {
      profile: "main_backup_12_12",
      shifts: [{ index: 0, duration_hours: 12.0000005 }, { index: 1, duration_hours: 12 }],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [12.0000005, 12] },
    rotation: {
      profile: "generic_main_backup",
      shifts: [{ index: 0, duration_hours: 12.0000005 }, { index: 1, duration_hours: 12 }],
    },
  }), true);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [24.0000005, 24] },
    rotation: {
      profile: "main_backup_24_24",
      shifts: [{ index: 0, duration_hours: 24.0000005 }, { index: 1, duration_hours: 24 }],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "auto", shift_hours: [24.0000005, 24] },
    rotation: {
      profile: "main_backup_24_24",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24.0000005, 24] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24.0000005 }, { index: 1, duration_hours: 24 }],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "abc", shift_hours: [12.0000005, 6, 6] },
    rotation: {
      profile: "abc_12_6_6",
      shifts: [
        { index: 0, duration_hours: 12.0000005 },
        { index: 1, duration_hours: 6 },
        { index: 2, duration_hours: 6 },
      ],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "abc", shift_hours: [12.0000005, 12, 12] },
    rotation: {
      profile: "abc_12_12_12",
      shifts: [
        { index: 0, duration_hours: 12.0000005 },
        { index: 1, duration_hours: 12 },
        { index: 2, duration_hours: 12 },
      ],
    },
  }), false);

  // 2b. 精确请求命名预设或响应声明命名预设时，实际 shifts 与 auto_rotation.timing 同样禁止 1e-6 偏移
  assert.equal(isValidRotationTimingOutput({
    requested: "main_backup_12_12",
    rotation: {
      profile: "main_backup_12_12",
      shifts: [{ index: 0, duration_hours: 12.0000005 }, { index: 1, duration_hours: 12 }],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [12, 12] },
    rotation: {
      profile: "main_backup_12_12",
      shifts: [{ index: 0, duration_hours: 12.0000005 }, { index: 1, duration_hours: 12 }],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "main_backup", shift_hours: [12, 12] },
    rotation: {
      profile: "generic_main_backup",
      shifts: [{ index: 0, duration_hours: 12.0000005 }, { index: 1, duration_hours: 12 }],
    },
  }), true);
  assert.equal(isValidRotationTimingOutput({
    requested: "abc_12_6_6",
    rotation: {
      profile: "abc_12_6_6",
      shifts: [
        { index: 0, duration_hours: 12.0000005 },
        { index: 1, duration_hours: 6 },
        { index: 2, duration_hours: 6 },
      ],
    },
  }), false);
  assert.equal(isValidRotationTimingOutput({
    requested: "auto",
    rotation: {
      profile: "main_backup_24_24",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24.0000005, 24] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
  }), false);
  for (const responseProfile of ["auto", "generic_main_backup"] as const) {
    assert.equal(isValidRotationTimingOutput({
      requested: "auto",
      rotation: {
        profile: responseProfile,
        rotation_mode: "auto_rotation",
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
        shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
      },
    }), true);
    assert.equal(isValidRotationTimingOutput({
      requested: "auto",
      rotation: {
        profile: responseProfile,
        rotation_mode: "auto_rotation",
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24.0000005, 24] }, rooms: [] },
        shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
      },
    }), false);
    assert.equal(isValidRotationTimingOutput({
      requested: "auto",
      rotation: {
        profile: responseProfile,
        rotation_mode: "auto_rotation",
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
        shifts: [{ index: 0, duration_hours: 24.0000005 }, { index: 1, duration_hours: 24 }],
      },
    }), false);
    assert.equal(isValidRotationTimingOutput({
      requested: "auto",
      rotation: {
        profile: responseProfile,
        rotation_mode: "auto_rotation",
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
        shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24.0000005 }],
      },
    }), false);
    // 显式拓扑请求 auto_16_8 仍按 [16, 8] 校验，不被固定为 [24, 24]
    assert.equal(isValidRotationTimingOutput({
      requested: { topology: "auto", shift_hours: [16, 8] },
      rotation: {
        profile: responseProfile,
        rotation_mode: "auto_rotation",
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
        shifts: [{ index: 0, duration_hours: 16 }, { index: 1, duration_hours: 8 }],
      },
    }), true);
  }
  assert.equal(isValidRotationTimingOutput({
    requested: { topology: "auto", shift_hours: [24, 24] },
    rotation: {
      profile: "main_backup_24_24",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24.0000005, 24] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24.0000005 }, { index: 1, duration_hours: 24 }],
    },
  }), false);

  // 3. 显式非法 duration_hours（0 / null / -1 / "12" / NaN）不得被静默修复
  for (const invalidDuration of [0, -1, null, "12", Number.NaN]) {
    const invalidShifts = [
      { index: 0, duration_hours: invalidDuration },
      { index: 1, duration_hours: 6 },
      { index: 2, duration_hours: 6 },
    ];
    assert.equal(hasExplicitInvalidShiftDuration(invalidShifts), true);
    assert.equal(isValidRotationAutoContract({
      rotation: { profile: "abc_12_6_6", shifts: invalidShifts },
    }), false);
    assert.throws(() => normalizeRotationResult({
      source: { profile: "abc_12_6_6", shifts: invalidShifts },
      fallbackProfile: "abc_12_6_6",
    }));
  }
});
