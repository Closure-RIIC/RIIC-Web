import assert from "node:assert/strict";
import test from "node:test";

import {
  assertCompleteSolverOutput,
  assertValidManualEvaluateResponse,
  assertValidMoodSimulateResponse,
} from "./solver-output-contract.ts";

function makeValidPayload(rotation: Record<string, unknown>, shiftCount = 2, extraTopLevel: Record<string, unknown> = {}) {
  return {
    ...extraTopLevel,
    profile: {
      schema_version: 4,
      domains: [{ id: "trade" }],
      summary: { owned: 10 },
    },
    rotation,
    maa: {
      title: "test",
      description: "desc",
      planTimes: shiftCount,
      plans: Array.from({ length: shiftCount }, (_, index) => ({
        name: `shift-${index + 1}`,
        rooms: {
          control: [{ operators: ["阿米娅"] }],
        },
      })),
    },
  };
}

test("bare 'auto' accepts both new HTTP auto_rotation contract and legacy auto_protocol output, rejecting timed 24/24", () => {
  // 1a. 新 HTTP 契约（rotation_mode: "auto_rotation" + auto_rotation.mode）
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidPayload(
        {
          profile: "auto",
          rotation_mode: "auto_rotation",
          auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
          shifts: [
            { index: 0, duration_hours: 24 },
            { index: 1, duration_hours: 24 },
          ],
        },
        2,
        { rotation_mode: "auto_rotation" },
      ),
      "auto",
    ),
  );

  // 1b. auto 模式下缺失或 null 的 auto_rotation 必须被拒绝
  for (const missingAutoMeta of [null, undefined]) {
    assert.throws(
      () =>
        assertCompleteSolverOutput(
          makeValidPayload({
            profile: "auto",
            rotation_mode: "auto_rotation",
            ...(missingAutoMeta !== undefined ? { auto_rotation: missingAutoMeta } : {}),
            shifts: [
              { index: 0, duration_hours: 24 },
              { index: 1, duration_hours: 24 },
            ],
          }),
          "auto",
        ),
      /incomplete or mismatched rotation/,
    );
  }

  // 1c. 兼容 legacy auto_protocol.rs（profile 仍为 main_backup_24_24，靠 auto_rotation.mode 识别）
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidPayload({
        profile: "main_backup_24_24",
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
        shifts: [
          { index: 0, duration_hours: 24 },
          { index: 1, duration_hours: 24 },
        ],
      }),
      "auto",
    ),
  );

  // 1d. 拒绝 3 班输出（不得回退为 abc 3 班）
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload(
          {
            profile: "auto",
            rotation_mode: "auto_rotation",
            auto_rotation: { mode: "auto_rotation" },
            shifts: [{ index: 0 }, { index: 1 }, { index: 2 }],
          },
          3,
        ),
        "auto",
      ),
    /incomplete or mismatched rotation/,
  );

  // 1e. 拒绝定时 main_backup_24_24 冒充 auto
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "main_backup_24_24",
          rotation_mode: "timed",
          auto_rotation: null,
          shifts: [{ index: 0 }, { index: 1 }],
        }),
        "auto",
      ),
    /incomplete or mismatched rotation/,
  );
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "main_backup_24_24",
          shifts: [{ index: 0 }, { index: 1 }],
        }),
        "auto",
      ),
    /incomplete or mismatched rotation/,
  );

  // 1f. 实时响应校验要求明确合法的字符串 rotation.profile，禁止缺失、未知字符串或仅靠 rotation.rotation 别名放行
  for (const invalidAutoRotation of [
    {
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
    {
      profile: "unknown_profile",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
    {
      profile: null,
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
    {
      rotation: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
      shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }],
    },
  ]) {
    assert.throws(
      () => assertCompleteSolverOutput(makeValidPayload(invalidAutoRotation, 2, { rotation_mode: "auto_rotation" }), "auto"),
      /incomplete or mismatched rotation/,
    );
  }
});

test("explicit { topology: 'auto', shift_hours: [24, 24] } requires auto_rotation mode and rejects timed payloads", () => {
  const explicitAuto = { topology: "auto", shift_hours: [24, 24] } as const;

  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidPayload(
        {
          profile: "main_backup_24_24",
          rotation_mode: "auto_rotation",
          auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
          shifts: [
            { index: 0, duration_hours: 24 },
            { index: 1, duration_hours: 24 },
          ],
        },
        2,
        { rotation_mode: "auto_rotation" },
      ),
      explicitAuto,
    ),
  );

  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidPayload({
        profile: "generic_main_backup",
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
        shifts: [
          { index: 0, duration_hours: 16 },
          { index: 1, duration_hours: 8 },
        ],
      }),
      { topology: "auto", shift_hours: [16, 8] },
    ),
  );

  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "main_backup_24_24",
          rotation_mode: "timed",
          shifts: [{ index: 0 }, { index: 1 }],
        }),
        explicitAuto,
      ),
    /incomplete or mismatched rotation/,
  );

  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "generic_main_backup",
          shifts: [{ index: 0 }, { index: 1 }],
        }),
        explicitAuto,
      ),
    /incomplete or mismatched rotation/,
  );
});

test("timed 'main_backup_24_24' rejects legacy or new auto_rotation outputs even when profile is 'main_backup_24_24'", () => {
  // 3a. 合法定时输出（含或不含 rotation_mode: "timed"）
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidPayload({
        profile: "main_backup_24_24",
        shifts: [
          { index: 0, duration_hours: 24 },
          { index: 1, duration_hours: 24 },
        ],
      }),
      "main_backup_24_24",
    ),
  );
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidPayload(
        {
          profile: "main_backup_24_24",
          rotation_mode: "timed",
          auto_rotation: null,
          shifts: [
            { index: 0, duration_hours: 24 },
            { index: 1, duration_hours: 24 },
          ],
        },
        2,
        { rotation_mode: "timed" },
      ),
      "main_backup_24_24",
    ),
  );

  // 3b. 拒绝 legacy auto_protocol.rs（profile 为 main_backup_24_24 但携带 auto_rotation.mode === "auto_rotation"）
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "main_backup_24_24",
          auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] } },
          shifts: [{ index: 0 }, { index: 1 }],
        }),
        "main_backup_24_24",
      ),
    /incomplete or mismatched rotation/,
  );

  // 3c. 拒绝新 HTTP auto_rotation（即使 profile 为 main_backup_24_24）
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload(
          {
            profile: "main_backup_24_24",
            rotation_mode: "auto_rotation",
            auto_rotation: null,
            shifts: [{ index: 0 }, { index: 1 }],
          },
          2,
          { rotation_mode: "auto_rotation" },
        ),
        "main_backup_24_24",
      ),
    /incomplete or mismatched rotation/,
  );
});

test("explicit auto shift_hours (e.g. [16, 8]) rejects silent [24, 24] fallback output", () => {
  // 匹配 [16, 8] 放行
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidPayload(
        {
          profile: "auto",
          rotation_mode: "auto_rotation",
          auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
          shifts: [
            { index: 0, duration_hours: 16 },
            { index: 1, duration_hours: 8 },
          ],
        },
        2,
        { rotation_mode: "auto_rotation" },
      ),
      { topology: "auto", shift_hours: [16, 8] },
    ),
  );

  // 请求显式 auto [16, 8] 但 solver 返回 auto_rotation [24, 24] -> 必须拒绝
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload(
          {
            profile: "auto",
            rotation_mode: "auto_rotation",
            auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
            shifts: [
              { index: 0, duration_hours: 24 },
              { index: 1, duration_hours: 24 },
            ],
          },
          2,
          { rotation_mode: "auto_rotation" },
        ),
        { topology: "auto", shift_hours: [16, 8] },
      ),
    /incomplete or mismatched rotation/,
  );

  // 请求 bare "auto" 但返回 [16, 8] -> 必须拒绝
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload(
          {
            profile: "auto",
            rotation_mode: "auto_rotation",
            auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
            shifts: [
              { index: 0, duration_hours: 16 },
              { index: 1, duration_hours: 8 },
            ],
          },
          2,
          { rotation_mode: "auto_rotation" },
        ),
        "auto",
      ),
    /incomplete or mismatched rotation/,
  );
});

test("assertCompleteSolverOutput strictly checks positive numeric shift durations, auto_rotation.timing, and training slots", () => {
  // 缺失 duration_hours -> 必须拒绝
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "main_backup_24_24",
          shifts: [{ index: 0 }, { index: 1 }],
        }),
        "main_backup_24_24",
      ),
    /incomplete or mismatched rotation/,
  );

  // 字符串 duration_hours -> 必须拒绝
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "main_backup_24_24",
          shifts: [
            { index: 0, duration_hours: "24" },
            { index: 1, duration_hours: "24" },
          ],
        }),
        "main_backup_24_24",
      ),
    /incomplete or mismatched rotation/,
  );

  // auto [16, 8] 携带不一致的 auto_rotation.timing -> 必须拒绝
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "auto",
          rotation_mode: "auto_rotation",
          auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
          shifts: [
            { index: 0, duration_hours: 16 },
            { index: 1, duration_hours: 8 },
          ],
        }),
        { topology: "auto", shift_hours: [16, 8] },
      ),
    /incomplete or mismatched rotation/,
  );

  // training 房间使用 operatorsA / operatorsB / skip（无 operators）-> 允许通过
  const trainingPayload = makeValidPayload(
    {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      shifts: [
        { index: 0, duration_hours: 16 },
        { index: 1, duration_hours: 8 },
      ],
    },
    2,
    { rotation_mode: "auto_rotation" },
  );
  trainingPayload.maa.plans = trainingPayload.maa.plans.map((plan) => ({
    ...plan,
    rooms: {
      ...plan.rooms,
      training: [{ operatorsA: ["艾丽妮"], operatorsB: ["史尔特尔"], skip: false }],
    },
  }));
  assert.doesNotThrow(() => assertCompleteSolverOutput(trainingPayload, { topology: "auto", shift_hours: [16, 8] }));

  // 手排评估和心情模拟结构化校验
  assert.throws(() => assertValidManualEvaluateResponse({}), /mode/);
  const validManual = {
    mode: "efficiency",
    daily: {
      trade: 1,
      manufacture: 2,
      power: 1,
      production: { lmd: 100, pure_gold: 10, battle_records: 5, originium_shards: 0, orundum: 0 },
    },
    shifts: [{
      index: 0,
      duration_hours: 12,
      manufacture_efficiency: 2,
      power_efficiency: 1,
      trade_efficiency: 1,
      weighted_manufacture: 2,
      weighted_power: 1,
      weighted_trade: 1,
    }],
    rooms_by_shift: [[]],
    maa_plan: { title: "manual", plans: [{ name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } }] },
    maa_lossy_notes: [],
    warnings: [],
    effective_dorm_locks: [],
    drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
    elapsed_ms: 1,
  };
  assert.doesNotThrow(() => assertValidManualEvaluateResponse(validManual, "efficiency"));
  assert.throws(
    () =>
      assertValidManualEvaluateResponse({
        ...validManual,
        daily: {
          ...validManual.daily,
          drone_production: { lmd: { leaked: "secret" }, pure_gold: 0, battle_records: 0 },
        },
      }),
    /daily summary is invalid/,
  );
  assert.throws(
    () =>
      assertValidManualEvaluateResponse({
        ...validManual,
        daily: {
          ...validManual.daily,
          production: { ...validManual.daily.production, equivalent_gold: "bad" },
        },
      }),
    /daily summary is invalid/,
  );
  assert.throws(() => assertValidManualEvaluateResponse(validManual, "schedule"), /does not match requested mode/);
  assert.throws(
    () =>
      assertValidManualEvaluateResponse({
        ...validManual,
        maa_plan: { title: "manual", plans: [] },
      }),
    /maa_plan/,
  );
  assert.throws(() => assertValidMoodSimulateResponse({}), /input_version/);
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
        events: [],
        idle_candidates: [{ cycle: 0, shift: 0, mood: { leak: 1 }, operator: "阿米娅", options: [] }],
      }),
    /idle_candidates/,
  );
});

test("named timed presets strictly validate per-shift duration_hours against preset table", () => {
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "main_backup_24_24",
          shifts: [
            { index: 0, duration_hours: 16 },
            { index: 1, duration_hours: 8 },
          ],
        }),
        "main_backup_24_24",
      ),
    /incomplete or mismatched rotation/,
  );
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload(
          {
            profile: "abc_12_6_6",
            shifts: [
              { index: 0, duration_hours: 12 },
              { index: 1, duration_hours: 12 },
              { index: 2, duration_hours: 12 },
            ],
          },
          3,
        ),
        "abc_12_6_6",
      ),
    /incomplete or mismatched rotation/,
  );

  // [12.0000005, 12] 不得误判为命名预设 main_backup_12_12，仅可返回 generic_main_backup
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "main_backup_12_12",
          shifts: [
            { index: 0, duration_hours: 12.0000005 },
            { index: 1, duration_hours: 12 },
          ],
        }),
        { topology: "main_backup", shift_hours: [12.0000005, 12] },
      ),
    /incomplete or mismatched rotation/,
  );
  assert.doesNotThrow(() =>
    assertCompleteSolverOutput(
      makeValidPayload({
        profile: "generic_main_backup",
        shifts: [
          { index: 0, duration_hours: 12.0000005 },
          { index: 1, duration_hours: 12 },
        ],
      }),
      { topology: "main_backup", shift_hours: [12.0000005, 12] },
    ),
  );

  // 精确请求命名预设 main_backup_12_12 时，响应即使保留 profile: "main_backup_12_12"，实际班时 [12.0000005, 12] 也必须被拒收
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload({
          profile: "main_backup_12_12",
          shifts: [
            { index: 0, duration_hours: 12.0000005 },
            { index: 1, duration_hours: 12 },
          ],
        }),
        "main_backup_12_12",
      ),
    /incomplete or mismatched rotation/,
  );

  // 响应声明 main_backup_24_24 时，auto_rotation.timing.shift_hours 存在 1e-6 偏差同样必须被拒收
  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload(
          {
            profile: "main_backup_24_24",
            rotation_mode: "auto_rotation",
            auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24.0000005, 24] }, rooms: [] },
            shifts: [
              { index: 0, duration_hours: 24 },
              { index: 1, duration_hours: 24 },
            ],
          },
          2,
          { rotation_mode: "auto_rotation" },
        ),
        "auto",
      ),
    /incomplete or mismatched rotation/,
  );

  // 裸字符串请求 "auto" 配合 profile: "auto" 或 "generic_main_backup" 时，
  // 仅改 auto_rotation.timing.shift_hours 或仅改一班 shifts[].duration_hours（1e-6 偏差）均必须拒收
  const validBareAutoPayload = makeValidPayload(
    {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
      shifts: [
        { index: 0, duration_hours: 24 },
        { index: 1, duration_hours: 24 },
      ],
    },
    2,
    { rotation_mode: "auto_rotation" },
  );
  assert.doesNotThrow(() => assertCompleteSolverOutput(structuredClone(validBareAutoPayload), "auto"));

  for (const responseProfile of ["auto", "generic_main_backup"] as const) {
    const onlyMetaDrifted = structuredClone(validBareAutoPayload);
    onlyMetaDrifted.rotation.profile = responseProfile;
    (onlyMetaDrifted.rotation.auto_rotation as { timing: { shift_hours: [number, number] } }).timing.shift_hours = [24.0000005, 24];
    assert.throws(
      () => assertCompleteSolverOutput(onlyMetaDrifted, "auto"),
      /incomplete or mismatched rotation/,
    );

    const onlyShiftDrifted = structuredClone(validBareAutoPayload);
    onlyShiftDrifted.rotation.profile = responseProfile;
    (onlyShiftDrifted.rotation.shifts as Array<{ duration_hours: number }>)[0]!.duration_hours = 24.0000005;
    assert.throws(
      () => assertCompleteSolverOutput(onlyShiftDrifted, "auto"),
      /incomplete or mismatched rotation/,
    );
  }
});

test("assertValidManualEvaluateResponse, assertValidMoodSimulateResponse, and assertCompleteSolverOutput fail closed on unknown facility or mood event enum", () => {
  const validManualBase = {
    mode: "efficiency",
    daily: {
      trade: 1,
      manufacture: 2,
      power: 1,
      production: { lmd: 100, pure_gold: 10, battle_records: 5, originium_shards: 0, orundum: 0 },
    },
    shifts: [{
      index: 0,
      duration_hours: 12,
      manufacture_efficiency: 2,
      power_efficiency: 1,
      trade_efficiency: 1,
      weighted_manufacture: 2,
      weighted_power: 1,
      weighted_trade: 1,
    }],
    rooms_by_shift: [[{
      room_id: "trade_1",
      facility: "invalid_facility",
      members: ["龙舌兰"],
      base_efficiency: 1,
      final_efficiency: 1,
      global_efficiency: 0,
      gold_equivalent_efficiency: 0,
      order_multiplier: 1,
      skill_efficiency: 0,
      total_efficiency: 1,
    }]],
    maa_plan: { title: "manual", plans: [{ name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } }] },
    maa_lossy_notes: [],
    warnings: [],
    effective_dorm_locks: [],
    drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
    elapsed_ms: 1,
  };
  assert.throws(() => assertValidManualEvaluateResponse(validManualBase), /room evaluation is invalid/);

  assert.throws(
    () =>
      assertValidManualEvaluateResponse({
        ...validManualBase,
        rooms_by_shift: [[{ ...validManualBase.rooms_by_shift[0]![0]!, facility: "trade_post" }]],
        drone_accounting: {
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
        },
      }),
    /drone_accounting is invalid/,
  );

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

  assert.throws(
    () =>
      assertCompleteSolverOutput(
        makeValidPayload(
          {
            profile: "auto",
            rotation_mode: "auto_rotation",
            auto_rotation: {
              mode: "auto_rotation",
              timing: { shift_hours: [24, 24] },
              rooms: [{ room_id: "trade_1", facility: "bad_facility" }],
            },
            shifts: [
              { index: 0, duration_hours: 24 },
              { index: 1, duration_hours: 24 },
            ],
          },
          2,
          { rotation_mode: "auto_rotation" },
        ),
        "auto",
      ),
    /incomplete or mismatched rotation/,
  );

  for (const badRooms of [undefined, null, {}, "not-an-array", 123]) {
    assert.throws(
      () =>
        assertCompleteSolverOutput(
          makeValidPayload(
            {
              profile: "auto",
              rotation_mode: "auto_rotation",
              auto_rotation: {
                mode: "auto_rotation",
                timing: { shift_hours: [24, 24] },
                ...(badRooms !== undefined ? { rooms: badRooms } : {}),
              },
              shifts: [
                { index: 0, duration_hours: 24 },
                { index: 1, duration_hours: 24 },
              ],
            },
            2,
            { rotation_mode: "auto_rotation" },
          ),
          "auto",
        ),
      /incomplete or mismatched rotation/,
    );
  }

  for (const badAutoRotation of [
    { mode: "timed", timing: { shift_hours: [24, 24] }, rooms: [] },
    { mode: "auto_rotation", timing: {}, rooms: [] },
    { mode: "auto_rotation", rooms: [] },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: "false", rooms: [] },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: true, rooms: [{ room_id: "manu_1", facility: ["factory"] }] },
  ]) {
    assert.throws(
      () =>
        assertCompleteSolverOutput(
          makeValidPayload(
            {
              profile: "auto",
              rotation_mode: "auto_rotation",
              auto_rotation: badAutoRotation,
              shifts: [
                { index: 0, duration_hours: 24 },
                { index: 1, duration_hours: 24 },
              ],
            },
            2,
            { rotation_mode: "auto_rotation" },
          ),
          "auto",
        ),
      /incomplete or mismatched rotation/,
    );
  }

  for (const badRooms of [
    { control: [{ operators: "阿米娅" }] },
    { recycle: [{ operators: "阿米娅" }] },
    { control: [{ operators: [123] }] },
    { control: [{ operators: [{ skill: 1 }] }] },
    { control: [{ operators: [{ name: "  ", skill: 1 }] }] },
    { control: [{ operators: [{ name: "泡普卡", skill: -1 }] }] },
    { control: [{ operators: [{ name: "泡普卡", skill: 1.5 }] }] },
    { control: [{ operators: [{ name: "泡普卡", skill: 256 }] }] },
    { training: [{ operatorsA: "阿米娅" }] },
    { training: [{ operators: "阿米娅" }] },
  ]) {
    assert.throws(
      () =>
        assertCompleteSolverOutput(
          {
            ...makeValidPayload({
              profile: "main_backup_24_24",
              rotation_mode: "timed",
              shifts: [
                { index: 0, duration_hours: 24 },
                { index: 1, duration_hours: 24 },
              ],
            }),
            maa: {
              title: "test",
              description: "desc",
              planTimes: 2,
              plans: [
                { name: "shift-1", rooms: badRooms },
                { name: "shift-2", rooms: { control: [{ operators: ["阿米娅"] }] } },
              ],
            },
          },
          "main_backup_24_24",
        ),
      /invalid MAA rooms/,
    );
  }

  for (const badSlot of [
    { skill: 1 },
    { name: "" },
    { name: "泡普卡", skill: -1 },
    { name: "泡普卡", skill: 1.5 },
    { name: "泡普卡", skill: 256 },
  ]) {
    assert.throws(
      () =>
        assertValidManualEvaluateResponse({
          ...validManualBase,
          rooms_by_shift: [[{ ...validManualBase.rooms_by_shift[0]![0]!, facility: "trade_post" }]],
          maa_plan: {
            title: "manual",
            plans: [{ name: "B1", rooms: { trading: [{ operators: [badSlot] }] } }],
          },
        }),
      /maa_plan is incomplete/,
    );
  }
});
