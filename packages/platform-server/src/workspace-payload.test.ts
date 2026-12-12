import assert from "node:assert/strict";
import test from "node:test";

import {
  assertWorkspaceRevision,
  validateSavedPlanCalculationContext,
  validateWorkspacePutRequest,
  workspaceMatchesSavedPlanContext,
} from "./workspace-payload.ts";

test("workspace writes reject stale, future and missing versions before replacing an existing workspace", () => {
  const first = validateWorkspacePutRequest({ state: state("sample"), operbox: null, result: null });
  assert.equal(first.baseRevision, 0);
  assert.doesNotThrow(() => assertWorkspaceRevision(first.baseRevision, 0));
  for (const baseRevision of [0, 1, 3]) {
    assert.throws(() => assertWorkspaceRevision(baseRevision, 2), { code: "AIC-DATA-8005", status: 409 });
  }
  assert.doesNotThrow(() => assertWorkspaceRevision(2, 2));
  for (const baseRevision of [-1, 0.5, "2", true, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateWorkspacePutRequest({ state: state("sample"), baseRevision }), { code: "AIC-DATA-8003" });
  }
  const restored = validateWorkspacePutRequest({ restoreRevisionId: "b267a2b4-0955-4a27-8539-22b08e3e2419", baseRevision: 2 });
  assert.equal(restored.baseRevision, 2);
});

function state(boxSource: "maa" | "sample" | "skland" = "maa") {
  return {
    presetLabel: "243",
    layout: {
      template: "243",
      drone_cap: 235,
      scenario: { sui_facility_count: 2, injected: { token: "secret" } },
      rooms: [
        { id: "control", kind: "control_center", level: 5, command: "private" },
        { id: "power", kind: "power_plant", level: 3 },
      ],
      stdout: "private",
    },
    sourceName: boxSource === "skland" ? "第三方昵称" : "box.json",
    boxSource,
    layoutDirty: false,
    layoutSource: boxSource === "skland" ? "skland" : "local",
    localLayoutBackup: null,
    rotationProfile: "abc_12_6_6",
    fiammettaEnabled: false,
    activeShift: 0,
    credentials: "private",
  };
}

test("workspace payload reconstructs an exact state and layout whitelist", () => {
  const result = validateWorkspacePutRequest({
    state: state("maa"),
    operbox: [{ id: "char_1", name: "测试干员", elite: 2, level: 80, own: true, potential: 1, rarity: 6, token: "private" }],
    result: null,
    unknown: { box: "private" },
  });
  assert.ok("state" in result);
  assert.deepEqual(Object.keys(result.state).sort(), [
    "activeShift",
    "boxSource",
    "fiammettaEnabled",
    "layout",
    "layoutDirty",
    "layoutSource",
    "localLayoutBackup",
    "presetLabel",
    "rotationProfile",
    "sourceName",
  ]);
  assert.equal(JSON.stringify(result).includes("private"), false);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});

test("Skland-derived identity, Box and plan data cannot enter a cloud payload", () => {
  const sanitized = validateWorkspacePutRequest({ state: state("skland"), operbox: null, result: { token: "private" } });
  assert.ok("state" in sanitized);
  assert.equal(sanitized.state.sourceName, null);
  assert.equal(sanitized.operbox, null);
  assert.equal(sanitized.result, null);
  assert.throws(() => validateWorkspacePutRequest({
    state: state("skland"),
    operbox: [{ id: "char_1" }],
    result: null,
  }));
});

test("saved plans retain only the calculation context needed to render the original result", () => {
  const workspace = validateWorkspacePutRequest({
    state: state("maa"),
    operbox: [{ id: "char_1", name: "测试干员", elite: 2, level: 80, own: true, potential: 1, rarity: 6 }],
    result: null,
  });
  assert.ok("state" in workspace);
  const context = {
    presetLabel: workspace.state.presetLabel,
    layout: workspace.state.layout,
    rotationProfile: workspace.state.rotationProfile,
    fiammettaEnabled: workspace.state.fiammettaEnabled,
  };
  assert.deepEqual(Object.keys(context).sort(), ["fiammettaEnabled", "layout", "presetLabel", "rotationProfile"]);
  assert.equal(JSON.stringify(context).includes("box.json"), false);

  const restored = validateSavedPlanCalculationContext({ ...context, token: "private" });
  assert.deepEqual(restored, context);
  assert.equal(workspaceMatchesSavedPlanContext(workspace.state, context, workspace.operbox), true);
  assert.equal(workspaceMatchesSavedPlanContext(
    { ...workspace.state, layout: { ...workspace.state.layout, template: "333" } },
    context,
    workspace.operbox,
  ), false);
  assert.equal(validateSavedPlanCalculationContext({
    ...context,
    layout: { ...context.layout, scenario: { base_workforce: ["private-operator"] } },
  })?.layout.scenario.base_workforce, undefined);
  assert.equal(validateSavedPlanCalculationContext({ ...context, rotationProfile: "invalid" }), null);
});

test("workspace writes and saved plan contexts normalize missing and legacy recycling rooms consistently", () => {
  const workspaceState = state("sample");
  const layout = {
    template: "243",
    drone_cap: 235,
    scenario: { sui_facility_count: 2, initial_global: { monster_cuisine: 1 } },
    rooms: [
      { id: "control", kind: "control_center", level: 5 },
      { id: "power", kind: "power_plant", level: 3 },
      { id: "factory", kind: "factory", level: 3, product: { factory: { recipe: "battle_record" } } },
    ],
  };
  for (const legacy of [false, true]) {
    const level = legacy ? 2 : 3;
    const inputLayout = {
      ...layout,
      rooms: [...layout.rooms, ...(legacy ? [{ id: "recycling_station", kind: "recycle", level }] : [])],
    };
    const expectedRoom = { id: "recycle", kind: "recycle", level };
    const expectedLayout = { ...layout, rooms: [...layout.rooms, expectedRoom] };
    const rawState = { ...workspaceState, layout: inputLayout, localLayoutBackup: inputLayout };
    const workspace = validateWorkspacePutRequest({ state: rawState });
    assert.ok("state" in workspace);
    assert.deepEqual(workspace.state.layout, expectedLayout);
    assert.deepEqual(workspace.state.localLayoutBackup, expectedLayout);
    assert.deepEqual(Object.keys(workspace.state.layout.rooms.at(-1)!), ["id", "kind", "level"]);

    const context = validateSavedPlanCalculationContext(rawState);
    assert.ok(context);
    assert.deepEqual(context.layout, expectedLayout);
    assert.equal(workspaceMatchesSavedPlanContext(workspace.state, context, workspace.operbox), true);
    assert.equal(workspaceMatchesSavedPlanContext(
      { ...workspace.state, layout: { ...workspace.state.layout, rooms: workspace.state.layout.rooms.slice(0, -1) } },
      context,
      workspace.operbox,
    ), !legacy);
  }
});

test("workspace writes and saved plan contexts reject invalid layouts before recycling-room normalization", () => {
  const rawState = state("sample");
  const { layout } = rawState;
  const invalidLayouts = [
    { ...layout, rooms: layout.rooms.filter((room) => room.kind !== "control_center") },
    { ...layout, rooms: [...layout.rooms, { id: "power", kind: "recycle", level: 3 }] },
    { ...layout, rooms: [...layout.rooms, { id: "recycling_station", kind: "recycle", level: 4 }] },
  ];
  for (const invalidLayout of invalidLayouts) {
    const invalidState = { ...rawState, layout: invalidLayout };
    assert.throws(() => validateWorkspacePutRequest({ state: invalidState }), { code: "AIC-DATA-8003" });
    assert.throws(() => validateWorkspacePutRequest({ state: { ...rawState, localLayoutBackup: invalidLayout } }), {
      code: "AIC-DATA-8003",
    });
    assert.equal(validateSavedPlanCalculationContext(invalidState), null);
  }
});

test("a full cloud layout can round trip with the added recycling room within the size limit", () => {
  const rawState = state("sample");
  const layout = {
    ...rawState.layout,
    rooms: [...rawState.layout.rooms, ...Array.from({ length: 62 }, (_, index) => ({
      id: `power_${index}`, kind: "power_plant", level: 3,
    }))],
  };
  const workspace = validateWorkspacePutRequest({ state: { ...rawState, layout } });
  assert.ok("state" in workspace);
  assert.equal(workspace.state.layout.rooms.length, 65);
  assert.deepEqual(workspace.state.layout.rooms.at(-1), { id: "recycle", kind: "recycle", level: 3 });
  assert.deepEqual(validateWorkspacePutRequest(workspace), workspace);
  const context = validateSavedPlanCalculationContext(workspace.state);
  assert.ok(context);
  assert.equal(workspaceMatchesSavedPlanContext(workspace.state, context, workspace.operbox), true);

  layout.rooms.push({ id: "extra_power", kind: "power_plant", level: 3 });
  assert.throws(() => validateWorkspacePutRequest({ state: { ...rawState, layout } }), { code: "AIC-DATA-8003" });
});

function validContractResult() {
  return {
    contractVersion: 2,
    profile: {
      schema_version: 5,
      rotation_profile: "abc_12_6_6",
      layout_label: "243",
      operbox_label: "box.json",
      baseline_label: "产品推荐基准",
      summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1 },
      domains: [],
      rotation: {},
      baseline_rotation: {},
      actions: [],
      flags: [],
      narration_hints: [],
    },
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
      shifts: [12, 6, 6].map((duration_hours, index) => ({
        index,
        duration_hours,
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
        rooms: [
          {
            room_id: "control",
            facility: "control_center",
            level: 5,
            slots: [{ operator: "阿米娅" }],
          },
          ...(index === 0
            ? [{
                room_id: "train_1",
                facility: "training_room",
                level: 3,
                slots: [
                  { operator: "能天使", skill_index: 0 },
                  { operator: "德克萨斯", skill_index: 1 },
                ],
              }]
            : []),
        ],
      })),
    },
    durationMs: 42,
    diagnosticId: "diagnostic-1",
  };
}

test("workspace payload preserves schedule training_room slots and rejects legacy maa/rotation writes", () => {
  const workspace = validateWorkspacePutRequest({
    state: state("maa"),
    operbox: [{ id: "char_1", name: "测试干员", elite: 2, level: 80, own: true, potential: 1, rarity: 6 }],
    result: validContractResult(),
  });

  assert.ok("state" in workspace);
  assert.equal(workspace.result?.contractVersion, 2);
  assert.equal(workspace.result?.schedule.shifts[0]?.rooms.find((r) => r.facility === "training_room")?.slots[0]?.operator, "能天使");

  assert.throws(
    () =>
      validateWorkspacePutRequest({
        state: state("maa"),
        operbox: [{ id: "char_1", name: "测试干员", elite: 2, level: 80, own: true, potential: 1, rarity: 6 }],
        result: {
          profile: {},
          maa: { title: "legacy", plans: [{ name: "B1", rooms: {} }] },
          rotation: { profile: "abc_12_6_6", shifts: [{ index: 0, duration_hours: 24 }] },
          durationMs: 12,
          diagnosticId: "legacy-1",
        },
      }),
    { code: "AIC-DATA-8003" },
  );
});

test("saved plan context compares the effective Fiammetta setting", () => {
  const workspace = validateWorkspacePutRequest({
    state: { ...state("maa"), rotationProfile: "fiammetta_8_8_4_4", fiammettaEnabled: false },
    operbox: [{ id: "char_300422_fiamme", name: "菲亚梅塔", elite: 2, level: 80, own: true, potential: 1, rarity: 6 }],
    result: null,
  });
  assert.ok("state" in workspace);
  const context = validateSavedPlanCalculationContext({
    presetLabel: workspace.state.presetLabel,
    layout: workspace.state.layout,
    rotationProfile: workspace.state.rotationProfile,
    fiammettaEnabled: true,
  });
  assert.ok(context);
  assert.equal(workspaceMatchesSavedPlanContext(workspace.state, context, workspace.operbox), true);
});

test("validateWorkspacePutRequest rejects explicit invalid shift duration_hours before normalization", () => {
  const validResult = validContractResult();

  for (const invalidDuration of [0, -5, null, "12"]) {
    const tampered = structuredClone(validResult) as unknown as Record<string, unknown>;
    ((tampered.schedule as Record<string, unknown>).shifts as Array<Record<string, unknown>>)[0]!.duration_hours = invalidDuration;
    assert.throws(
      () =>
        validateWorkspacePutRequest({
          state: state("maa"),
          operbox: [{ id: "char_1", name: "测试干员", elite: 2, level: 80, own: true, potential: 1, rarity: 6 }],
          result: tampered,
        }),
      { code: "AIC-DATA-8003" },
    );
  }
});
