import assert from "node:assert/strict";
import test from "node:test";

import type { BaseBlueprint, PlanApiResponse, UserProfile } from "@riic/arknights-domain/types";
import { normalizePersistedPlanData } from "@riic/arknights-domain/persistence";
import { PublicApiError } from "./api-contract.ts";
import { publicPlanSha256 } from "./plan-result-binding.ts";
import {
  safeDisplayName,
  sanitizePublicPlanOutput,
  sanitizeStoredSavedPlanOutput,
  toPublicManualEvaluateData,
  toPublicMoodSimulateData,
  toPublicPlanData,
} from "./public-plan.ts";

function internalResult(): PlanApiResponse {
  return {
    success: true,
    durationMs: 42,
    runId: "diagnostic-1",
    cliPath: "C:\\secret\\infra-cli.exe",
    command: "infra-cli serve",
    stdout: "secret stdout",
    stderr: "secret stderr",
    profileJson: {
      schema_version: 4,
      rotation_profile: "abc_12_6_6",
      layout_label: "C:\\private\\243",
      operbox_label: "/private/box.json",
      baseline_label: "internal baseline",
      summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, backend_note: "strip-me" },
      domains: [{
        id: "trade",
        label: "贸易站",
        current: { operators: ["龙舌兰"], final_efficiency: 1.5, secret_combo: true },
        baseline: { operators: ["德克萨斯"], final_efficiency: 1.2 },
        gap_ratio: 0.25,
        severity: "ok",
        backend_note: "strip-domain",
      }],
      rotation: {},
      baseline_rotation: {},
      actions: [],
      flags: [],
      narration_hints: [],
      backend_note: "strip-profile",
      nestedInternal: {
        cliPath: "C:\\secret\\future-cli.exe",
        debugBundle: { future: true },
        solver: { future: true },
        plan_contract_sha256: "a".repeat(64),
        solver_executable_sha256: "b".repeat(64),
      },
    } as UserProfile & { nestedInternal: Record<string, unknown> },
    maaJson: {
      title: "C:\\private\\title",
      planTimes: 2,
      plans: [{
        name: "班次 1",
        description_post: "换班后说明",
        period: [["08:00", "20:00"]],
        duration: 720,
        groups: [{ name: "贸易组", operators: ["龙舌兰", "但书"] }],
        Fiammetta: { enable: true, target: "但书", order: "pre" },
        drones: { enable: true, room: "manufacture", index: 1, rule: "all", order: "pre" },
        rooms: {
          trading: [{
            operators: ["龙舌兰"],
            sort: true,
            autofill: false,
            candidates: ["但书", "巫恋"],
            use_operator_groups: true,
            backend_note: "strip-room",
          }],
          training: [{ operators: ["不应进入 MAA"] }],
        },
        backend_note: "strip-plan",
      }],
      scheduleType: { planTimes: 2, trading: 2, manufacture: 4, power: 3, dormitory: 4 },
      nestedInternal: {
        candidates: ["C:\\secret\\infra-cli.exe"],
        solver: { future: true },
        plan_contract_sha256: "a".repeat(64),
        solver_executable_sha256: "b".repeat(64),
      },
    } as unknown as PlanApiResponse["maaJson"] & { nestedInternal: Record<string, unknown> },
    trainingRoomJson: {
      schema_version: 1,
      shifts: [{ trainee: "能天使", trainer: "德克萨斯" }],
    },
    trainingAdviceJson: {
      schema_version: 2,
      context: { engineering_robot_count: 12, stdout: "secret" },
      newbie_section_status: "complete",
      incomplete_newbie: [],
      combinations: [],
      recommendations: [{
        operator: "泡泡",
        action: "acquire",
        target: { kind: "needs_review", command: "secret" },
        priority: "high_efficiency_standalone",
        priority_rank: 100,
        reason: "standalone",
        product: "originium_shards",
        conditions: [
          {
            condition: {
              kind: "layout",
              key: "has_originium_shard_factory",
              value: true,
              description: "当前布局存在源石碎片制造站",
              backend_note: "strip-cond-note",
            },
            status: "satisfied",
          },
          {
            condition: {
              kind: "custom",
              key: "safe",
              value: {
                visible: true,
                backend_note: "secret-note",
                access_token: "secret-token",
                stdout: "secret",
                nested: { solver: "secret", access_token: "nested-token" },
              },
              description: "待核对条件",
            },
            status: "unknown",
            stderr: "secret",
          },
        ],
        solver: { private: true },
      }],
      command: "secret",
      future_internal: "secret",
    } as unknown as PlanApiResponse["trainingAdviceJson"],
    rotationJson: {
      profile: "abc_12_6_6",
      shifts: [{
        index: 0,
        duration_hours: 12,
        active_teams: ["alpha", "beta"],
        resting_team: "gamma",
        scores: {
          trade_score: 2.1,
          manu_prod_sum: 420,
          power_charge_sum: 110,
          room_lines: [{ room_id: "trade_1", trade_score: 2.1, future_internal: "secret" }],
        },
        weighted_trade: 1.05,
        weighted_manu: 2.1,
        weighted_power: 0.55,
        assignment: { private: true },
        notes: ["private solver note"],
        efficiencies: { raw: true },
      }],
      daily: {
        trade: 4.2,
        manu: 8.4,
        power: 2.2,
        production: { lmd: 34_254, pure_gold: 53_000, battle_records: 22_400, originium_shards: 48, orundum: 360 },
      },
      future_internal: "secret",
    } as unknown as PlanApiResponse["rotationJson"],
    solver: {
      protocol_version: 1,
      plan_schema_version: 1,
      plan_contract_sha256: "a".repeat(64),
      solver_executable_sha256: "b".repeat(64),
      observed_at: "2026-08-13T00:00:00.000Z",
    },
    debugBundle: {
      version: "test",
      startedAt: "2026-07-28T00:00:00.000Z",
      durationMs: 42,
      cliPath: "C:\\secret\\infra-cli.exe",
      command: "infra-cli serve",
      exitCode: 0,
      signal: null,
      inputSummary: { layoutRooms: 1, operboxCount: 1, sourceName: "secret" },
      layout: { template: "243", drone_cap: 0, scenario: {}, rooms: [] },
      operbox: [],
      stdout: "secret",
      stderr: "",
      serveRequest: { method: "plan.compute" },
      serveResponse: { ok: true },
      solver: {
        protocol_version: 1,
        plan_schema_version: 1,
        plan_contract_sha256: "a".repeat(64),
        solver_executable_sha256: "b".repeat(64),
        observed_at: "2026-08-13T00:00:00.000Z",
      },
    },
  };
}

function keysDeep(value: unknown, result = new Set<string>()): Set<string> {
  if (!value || typeof value !== "object") return result;
  for (const [key, child] of Object.entries(value)) {
    result.add(key);
    keysDeep(child, result);
  }
  return result;
}

test("production public plan data recursively excludes internal fields", () => {
  const previous = process.env.BETA_DEBUG_TOOLS_ENABLED;
  delete process.env.BETA_DEBUG_TOOLS_ENABLED;
  try {
    const publicData = toPublicPlanData(
      internalResult(),
      { layoutLabel: "C:\\private\\243", sourceName: "/private/box.json" },
      "request"
    );
    const keys = keysDeep(publicData);
    for (const forbidden of [
      "cliPath",
      "command",
      "stdout",
      "stderr",
      "debugBundle",
      "serveRequest",
      "serveResponse",
      "runPath",
      "resultPath",
      "future_internal",
      "assignment",
      "notes",
      "efficiencies",
      "solver",
      "plan_contract_sha256",
      "solver_executable_sha256",
    ]) {
      assert.equal(keys.has(forbidden), false, `must not expose ${forbidden}`);
    }
    assert.equal(publicData.diagnosticId, "diagnostic-1");
    assert.equal(publicData.rotation.profile, "abc_12_6_6");
    assert.deepEqual(publicData.rotation.daily, {
      trade: 4.2,
      manufacture: 8.4,
      power: 2.2,
      production: { lmd: 34_254, pure_gold: 53_000, battle_records: 22_400, originium_shards: 48, orundum: 360 },
    });
    assert.equal(publicData.rotation.shifts[0].scores.room_lines[0].final_efficiency, 2.1);
    assert.equal(publicData.rotation.shifts[0].scores.room_lines[0].trade_score, 2.1);
    assert.equal(publicData.maa.planTimes, 2);
    assert.deepEqual(publicData.maa.plans[0].Fiammetta, { enable: true, target: "但书", order: "pre" });
    assert.equal(publicData.maa.plans[0].drones?.enable, true);
    assert.equal(publicData.maa.plans[0].drones?.rule, "all");
    assert.deepEqual(publicData.maa.plans[0].period, [["08:00", "20:00"]]);
    assert.equal(publicData.maa.plans[0].duration, 720);
    assert.equal(publicData.maa.plans[0].description_post, "换班后说明");
    assert.deepEqual(publicData.maa.plans[0].groups, [{ name: "贸易组", operators: ["龙舌兰", "但书"] }]);
    assert.equal(publicData.maa.plans[0].rooms.trading?.[0].sort, true);
    assert.deepEqual(publicData.maa.plans[0].rooms.trading?.[0].candidates, ["但书", "巫恋"]);
    assert.equal(publicData.maa.plans[0].rooms.trading?.[0].use_operator_groups, true);
    assert.equal("training" in publicData.maa.plans[0].rooms, false);
    assert.deepEqual(publicData.trainingRoom, {
      schema_version: 1,
      shifts: [{ trainee: "能天使", trainer: "德克萨斯" }],
    });
    assert.equal("nestedInternal" in publicData.maa, false);
    assert.equal(keys.has("nestedInternal"), false);
    assert.equal(keys.has("backend_note"), false);
    assert.equal(keys.has("secret_combo"), false);
    assert.equal(publicData.profile.domains[0]?.id, "trade");
    assert.equal(publicData.maa.scheduleType?.planTimes, 2);
    assert.deepEqual(publicData.trainingAdvice, {
      schema_version: 2,
      context: { engineering_robot_count: 12 },
      newbie_section_status: "complete",
      incomplete_newbie: [],
      combinations: [],
      recommendations: [{
        operator: "泡泡",
        action: "acquire",
        target: { kind: "needs_review" },
        priority: "high_efficiency_standalone",
        priority_rank: 100,
        reason: "standalone",
        product: "originium_shards",
        conditions: [
          {
            condition: {
              kind: "layout",
              key: "has_originium_shard_factory",
              value: true,
              description: "当前布局存在源石碎片制造站",
            },
            status: "satisfied",
          },
          {
            condition: {
              kind: "custom",
              key: "safe",
              description: "待核对条件",
            },
            status: "unknown",
          },
        ],
      }],
    });
    assert.equal(publicData.profile.baseline_label, "产品推荐基准");
    assert.equal(publicData.profile.layout_label.includes("\\"), false);
    assert.equal(publicData.maa.title.includes("\\"), false);
  } finally {
    if (previous === undefined) delete process.env.BETA_DEBUG_TOOLS_ENABLED;
    else process.env.BETA_DEBUG_TOOLS_ENABLED = previous;
  }
});

test("debug fields require both the server switch and request opt-in", () => {
  const previousDeploymentEnvironment = process.env.APP_DEPLOYMENT_ENV;
  const previousDebugTools = process.env.BETA_DEBUG_TOOLS_ENABLED;
  process.env.APP_DEPLOYMENT_ENV = "development";
  process.env.BETA_DEBUG_TOOLS_ENABLED = "1";
  try {
    const ordinaryData = toPublicPlanData(
      internalResult(),
      { layoutLabel: "243", sourceName: "示例" },
      "request"
    );
    assert.equal(ordinaryData.debug, undefined);

    const data = toPublicPlanData(
      internalResult(),
      { layoutLabel: "243", sourceName: "示例" },
      "request",
      { includeDebug: true }
    );
    assert.equal(data.debug?.command, "infra-cli serve");
    assert.equal(data.debug?.stdout, undefined);
    assert.equal(data.debug?.stderr, undefined);
    assert.equal(data.debug?.debugBundle, undefined);
    const debugRecord = data.debug as unknown as Record<string, unknown>;
    assert.equal(debugRecord.diagnosticId, "diagnostic-1");
    assert.equal((debugRecord.summary as Record<string, unknown>)?.durationMs, 42);
    const keys = keysDeep(data.debug);
    assert.equal(keys.has("stdout"), false);
    assert.equal(keys.has("stderr"), false);
    assert.equal(keys.has("debugBundle"), false);
    assert.equal(keys.has("serveRequest"), false);
    assert.equal(keys.has("serveResponse"), false);
    assert.equal(keys.has("cliPath"), false);
    assert.equal(keys.has("solver"), false);
    assert.equal(keys.has("plan_contract_sha256"), false);
    assert.equal(keys.has("solver_executable_sha256"), false);

    process.env.BETA_DEBUG_TOOLS_ENABLED = "0";
    const disabledData = toPublicPlanData(
      internalResult(),
      { layoutLabel: "243", sourceName: "示例" },
      "request",
      { includeDebug: true }
    );
    assert.equal(disabledData.debug, undefined);
  } finally {
    if (previousDeploymentEnvironment === undefined) delete process.env.APP_DEPLOYMENT_ENV;
    else process.env.APP_DEPLOYMENT_ENV = previousDeploymentEnvironment;
    if (previousDebugTools === undefined) delete process.env.BETA_DEBUG_TOOLS_ENABLED;
    else process.env.BETA_DEBUG_TOOLS_ENABLED = previousDebugTools;
  }
});

test("safe display names remove path separators and control characters", () => {
  assert.equal(safeDisplayName(" C:\\private/\u0007name ", "fallback"), "C: private name");
});

test("public plan mapping rejects malformed optional training-room data", () => {
  const result = internalResult();
  result.trainingRoomJson = {
    schema_version: 1,
    shifts: [],
  };
  assert.throws(
    () => toPublicPlanData(result, { layoutLabel: "243", sourceName: "示例" }, "request"),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
  );
});

test("toPublicPlanData syncs profile.rotation_profile for auto_rotation and redacts debug.command URLs/paths", () => {
  const previousDeploymentEnvironment = process.env.APP_DEPLOYMENT_ENV;
  const previousDebugTools = process.env.BETA_DEBUG_TOOLS_ENABLED;
  process.env.APP_DEPLOYMENT_ENV = "development";
  process.env.BETA_DEBUG_TOOLS_ENABLED = "1";
  try {
    const result = internalResult();
    result.command = "http://100.64.0.9:8080/v1/solve --cli /home/secret/infra-cli C:\\private\\run\\line.jsonl";
    (result.profileJson as unknown as Record<string, unknown>).rotation_profile = "generic_main_backup";
    result.maaJson!.plans = [
      result.maaJson!.plans[0]!,
      { ...structuredClone(result.maaJson!.plans[0]!), name: "班次 2" },
    ];
    result.trainingRoomJson = {
      schema_version: 1,
      shifts: [{ trainee: "能天使", trainer: "德克萨斯" }, { trainee: null, trainer: null }],
    };
    result.rotationJson = {
      profile: "auto",
      rotation_mode: "auto_rotation",
      auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      daily_is_estimate: true,
      maa_execution_complete: true,
      warnings: ["estimate"],
      shifts: [
        { index: 0, duration_hours: 16, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        { index: 1, duration_hours: 8, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
      ],
      daily: { trade: 2, manufacture: 4, power: 2 },
    } as never;

    const data = toPublicPlanData(
      result,
      { layoutLabel: "243", sourceName: "示例" },
      "request",
      { includeDebug: true },
    );
    assert.equal(data.profile.rotation_profile, "auto");
    assert.equal(data.rotation.profile, "auto");
    assert.equal(data.debug?.command, "infra-cli http-serve POST /v1/solve");
    assert.doesNotMatch(data.debug?.command ?? "", /100\.64\.0\.9|\/home\/secret|C:\\private/);

    const cliTempResult = internalResult();
    cliTempResult.command = "/tmp/solver/infra-cli serve < /tmp/req.jsonl";
    const cliTempPublic = toPublicPlanData(
      cliTempResult,
      { layoutLabel: "243", sourceName: "示例" },
      "request",
      { includeDebug: true },
    );
    assert.equal(cliTempPublic.debug?.command, "infra-cli serve");
  } finally {
    if (previousDeploymentEnvironment === undefined) delete process.env.APP_DEPLOYMENT_ENV;
    else process.env.APP_DEPLOYMENT_ENV = previousDeploymentEnvironment;
    if (previousDebugTools === undefined) delete process.env.BETA_DEBUG_TOOLS_ENABLED;
    else process.env.BETA_DEBUG_TOOLS_ENABLED = previousDebugTools;
  }
});

test("toPublicManualEvaluateData and toPublicMoodSimulateData enforce field-level whitelist projections", () => {
  const manual = toPublicManualEvaluateData({
    mode: "efficiency",
    daily: {
      trade: 2,
      manufacture: 4,
      power: 2,
      production: { lmd: 100, pure_gold: 10, battle_records: 5, originium_shards: 0, orundum: 0, hidden_metric: 99 },
      internal_daily: true,
    },
    shifts: [{ index: 0, duration_hours: 24, manufacture_efficiency: 4, power_efficiency: 2, trade_efficiency: 2, weighted_manufacture: 4, weighted_power: 2, weighted_trade: 2, secret: 1 }],
    rooms_by_shift: [[]],
    maa_plan: {
      title: "t",
      id: 42,
      buildingType: 1,
      planTimes: "2",
      private_meta: "strip",
      plans: [{
        name: "B1",
        Fiammetta: { enable: false, order: "pre", target: "", leaked: true },
        rooms: {
          control: [{
            autofill: false,
            skip: false,
            sort: true,
            operators: ["阿米娅", { name: "能天使", skill: 1, secret_op: "drop-me" }, null],
            unknown_room_field: "drop-room-field",
          }],
        },
        unknown_plan_field: "drop-plan-field",
      }],
    },
    maa_lossy_notes: ["n1"],
    warnings: [{ code: "W1", message: "ok", secret_trace: "strip" }],
    drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
    effective_dorm_locks: [],
    elapsed_ms: 5,
    stdout: "/secret/stdout",
  } as never);
  assert.equal("stdout" in (manual as unknown as Record<string, unknown>), false);
  assert.equal("secret" in (manual.shifts[0] as unknown as Record<string, unknown>), false);
  assert.equal("secret_trace" in (manual.warnings[0] as unknown as Record<string, unknown>), false);
  assert.equal("private_meta" in (manual.maa_plan as unknown as Record<string, unknown>), false);
  assert.equal(manual.maa_plan.buildingType, 1);
  assert.equal(manual.maa_plan.id, 42);
  assert.equal(manual.maa_plan.planTimes, "2");
  assert.equal("unknown_plan_field" in (manual.maa_plan.plans[0] as unknown as Record<string, unknown>), false);
  assert.equal("leaked" in (manual.maa_plan.plans[0].Fiammetta as unknown as Record<string, unknown>), false);
  const controlRoom = manual.maa_plan.plans[0].rooms.control?.[0] as unknown as Record<string, unknown>;
  assert.equal("unknown_room_field" in controlRoom, false);
  const opObj = (controlRoom.operators as unknown[])[1] as Record<string, unknown>;
  assert.deepEqual(opObj, { name: "能天使", skill: 1 });
  assert.equal("internal_daily" in (manual.daily as unknown as Record<string, unknown>), false);
  assert.equal("hidden_metric" in (manual.daily.production as unknown as Record<string, unknown>), false);

  const mood = toPublicMoodSimulateData({
    input_version: "1",
    total_hours: 24,
    breakpoints: [0, 24],
    names: ["阿米娅"],
    points: [{ time: 0, moods: { 阿米娅: 24 }, rates: {}, raw_path: "/secret" }],
    segments: [{ cycle: 0, shift: 0, start: 0, end: 24, rooms: {}, rates: {}, secret_seg: true }],
    events: [{ cycle: 0, shift: 0, seq: 0, time: 12, kind: "entry", operator: "阿米娅", moods_before: {}, moods_after: {}, rooms_before: {}, rooms_after: {}, secret_evt: true }],
    cycle_ends: [{ 阿米娅: 24 }],
    idle_candidates: [
      {
        cycle: 0,
        shift: 0,
        mood: 12,
        operator: "空弦",
        room: "dorm_1",
        extra_cand: "drop",
        options: [{ free: true, room: "dorm_1", extra_opt: "drop", operators: [{ name: "芬", mood: 20, extra_op: "drop" }] }],
      },
      {
        cycle: 0,
        shift: 0,
        mood: { object_leak: 1 },
        operator: { object_leak: 2 },
        options: [],
      },
    ],
    effective_dorm_locks: [],
    warnings: ["w"],
    elapsed_ms: 3,
    stderr: "/secret/stderr",
  } as never);
  assert.equal("stderr" in (mood as unknown as Record<string, unknown>), false);
  assert.equal("raw_path" in (mood.points[0] as unknown as Record<string, unknown>), false);
  assert.equal("secret_seg" in (mood.segments[0] as unknown as Record<string, unknown>), false);
  assert.equal("secret_evt" in (mood.events[0] as unknown as Record<string, unknown>), false);
  assert.equal(mood.idle_candidates.length, 1);
  assert.equal("extra_cand" in (mood.idle_candidates[0] as unknown as Record<string, unknown>), false);
  assert.equal("extra_opt" in (mood.idle_candidates[0]!.options[0] as unknown as Record<string, unknown>), false);
  assert.deepEqual(mood.idle_candidates[0]!.options[0]!.operators, [{ name: "芬", mood: 20 }]);
});

test("ordinary MAA preserves valid autofill_slots and buildingType while stripping unknown fields", () => {
  const result = internalResult();
  (result.maaJson as unknown as Record<string, unknown>).buildingType = 2;
  (result.maaJson!.plans[0]!.rooms.trading![0] as unknown as Record<string, unknown>).autofill_slots = [0, 2, -1, 1.5, "bad"];
  const data = toPublicPlanData(result, { layoutLabel: "243", sourceName: "示例" }, "req-maa-fields");
  assert.equal((data.maa as unknown as Record<string, unknown>).buildingType, 2);
  assert.deepEqual((data.maa.plans[0]!.rooms.trading![0] as unknown as Record<string, unknown>).autofill_slots, [0, 2]);
  assert.equal("backend_note" in (data.maa.plans[0]!.rooms.trading![0] as unknown as Record<string, unknown>), false);
});

test("auto rotation projects rooms[].main/backup, assignment_plans, and fiammetta via strict whitelist and preserves warnings", () => {
  const result = internalResult();
  result.maaJson!.plans = [
    result.maaJson!.plans[0]!,
    { ...structuredClone(result.maaJson!.plans[0]!), name: "班次 2" },
  ];
  result.trainingRoomJson = {
    schema_version: 1,
    shifts: [{ trainee: "能天使", trainer: "德克萨斯" }, { trainee: null, trainer: null }],
  };
  result.rotationJson = {
    profile: "auto",
    rotation_mode: "auto_rotation",
    daily_is_estimate: true,
    maa_execution_complete: true,
    warnings: ["自动轮换估算告警", "宿舍未满"],
    auto_rotation: {
        mode: "auto_rotation",
      timing: { shift_hours: [16, 8] },
      complete: true,
      maa_execution_complete: true,
      constant_dorm_support: [["dorm_1", ["杜林"]]],
      candidates: ["/secret/auto-root"],
      rooms: [{
        room_id: "trade_1",
        facility: "trade_post",
        main: {
          operators: [{ name: "龙舌兰", elite: 2, level: 80, rarity: 5, backend_note: "strip-op" }],
          efficiency: { trade_total_efficiency: 1.8, trade_rule_id: "shamare_tailor", backend_note: "strip-eff" },
          evaluation_hours: 16,
          first_red_face: null,
          missing_seats: 0,
          complete: true,
          backend_note: "strip-main",
        },
        main_complete: true,
        main_missing_seats: 0,
        backup: {
          operators: [{ name: "巫恋", elite: 2, backend_note: "strip-backup-op" }],
          evaluation_hours: 8,
          missing_seats: 0,
          complete: true,
          backend_note: "strip-backup",
        },
        backup_complete: true,
        backup_missing_seats: 0,
        backend_note: "strip-room-meta",
      }],
      assignment_plans: [{
        mode: "peak",
        candidates: ["/secret/plan"],
        activated: [{
          system_id: "shamare_tailor",
          priority: 100,
          tier: "core",
          slots: [
            { kind: "fixed", operator: "巫恋", elite: 2, facility: "trade_post", room_id: "trade_1", candidates: ["/secret/fixed"], backend_note: "strip-slot" },
            { kind: "pick_one", candidates: ["柏喙", "折光"], elite: 2, facility: "trade_post", room_id: "trade_1", backend_note: "strip-pick" },
          ],
          backend_note: "strip-activated",
        }],
        control_candidate_requirements: [
          { candidates: ["令", "夕"], min_count: 1, backend_note: "strip-ctrl-cand" },
        ],
        excluded_operators: ["黑键"],
        backend_note: "strip-assignment-plan",
      }],
      fiammetta: {
        enabled: true,
        available: true,
        priority: ["巫恋"],
        targets: [{ target: "巫恋", room_id: "trade_1", state: "continuous", backend_note: "strip-target" }],
        dorm_room_id: "dorm_1",
        service_period_hours: 16,
        recovery_per_hour: 3.1,
        exchanges: [{
          target: "巫恋",
          at_hours: 8,
          target_mood_before: 12,
          target_mood_after: 24,
          fiammetta_mood_before: 24,
          fiammetta_mood_after: 12,
          ready_after_hours: 15.8,
          backend_note: "strip-exchange",
        }],
        backend_note: "strip-fiammetta",
      },
      backend_note: "strip-auto-root",
    },
    shifts: [
      {
        index: 0,
        duration_hours: 16,
        active_teams: [],
        resting_team: "",
        efficiencies: {
          trade_efficiency: 1.8,
          manufacture_efficiency: 1.85,
          power_efficiency: 1.3,
          room_lines: [
            { room_id: "trade_1", trade_efficiency: 1.8, manufacture_efficiency: 0, power_efficiency: 0, total_efficiency: 1.8, order_multiplier: 1 },
            { room_id: "manu_1", trade_efficiency: 0, manufacture_efficiency: 1.85, power_efficiency: 0, total_efficiency: 1.85, order_multiplier: 1 },
            { room_id: "power_1", trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 1.3, total_efficiency: 1.3, order_multiplier: 1 },
          ],
        },
        weighted_trade: 1.2,
        weighted_manu: 1.23,
        weighted_power: 0.87,
      },
      {
        index: 1,
        duration_hours: 8,
        active_teams: [],
        resting_team: "",
        efficiencies: {
          trade_efficiency: 0,
          manufacture_efficiency: 1.4,
          power_efficiency: 0,
          room_lines: [
            { room_id: "trade_1", trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, total_efficiency: 0, order_multiplier: 1 },
            { room_id: "manu_1", trade_efficiency: 0, manufacture_efficiency: 1.4, power_efficiency: 0, total_efficiency: 1.4, order_multiplier: 1 },
            { room_id: "power_1", trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, total_efficiency: 0, order_multiplier: 1 },
          ],
        },
        weighted_trade: 0,
        weighted_manu: 0.47,
        weighted_power: 0,
      },
    ],
    daily: { trade: 1.2, manufacture: 1.7, power: 0.87 },
  } as never;

  const autoLayout: BaseBlueprint = {
    template: "243",
    drone_cap: 135,
    scenario: {},
    rooms: [
      { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      { id: "manu_1", kind: "factory", level: 3, product: { factory: { recipe: "gold" } } },
      { id: "power_1", kind: "power_plant", level: 3 },
    ],
  };

  const data = toPublicPlanData(result, { layoutLabel: "243", sourceName: "示例", layout: autoLayout, rotationKey: "auto_16_8" }, "req-auto");
  const keys = keysDeep(data);
  assert.equal(keys.has("backend_note"), false);
  assert.deepEqual(data.rotation.warnings, ["自动轮换估算告警", "宿舍未满"]);
  const room = data.rotation.auto_rotation!.rooms[0]!;
  assert.equal(room.facility, "trade_post");
  assert.deepEqual((room.main as Record<string, unknown>).operators, [{ name: "龙舌兰", elite: 2, level: 80, rarity: 5 }]);
  assert.deepEqual((room.main as Record<string, unknown>).efficiency, { trade_total_efficiency: 1.8, trade_rule_id: "shamare_tailor" });
  assert.deepEqual((room.backup as Record<string, unknown>).operators, [{ name: "巫恋", elite: 2 }]);
  assert.equal(data.rotation.auto_rotation!.assignment_plans.length, 1);
  const projectedPlan = data.rotation.auto_rotation!.assignment_plans[0] as Record<string, unknown>;
  assert.equal("candidates" in projectedPlan, false);
  const projectedSlots = ((projectedPlan.activated as Array<Record<string, unknown>>)[0]!.slots as Array<Record<string, unknown>>);
  assert.equal("candidates" in projectedSlots[0]!, false);
  assert.deepEqual(projectedSlots[1], {
    kind: "pick_one",
    candidates: ["柏喙", "折光"],
    elite: 2,
    facility: "trade_post",
    room_id: "trade_1",
  });
  assert.deepEqual(projectedPlan.control_candidate_requirements, [{ candidates: ["令", "夕"], min_count: 1 }]);
  assert.deepEqual(projectedPlan.excluded_operators, ["黑键"]);
  assert.equal((data.rotation.auto_rotation!.fiammetta as Record<string, unknown>).enabled, true);
  assert.equal(((data.rotation.auto_rotation!.fiammetta as Record<string, unknown>).exchanges as unknown[]).length, 1);
  assert.equal(data.rotation.shifts[0]!.scores.room_lines[0]!.final_efficiency, 1.8);
  assert.equal(data.rotation.shifts[0]!.scores.room_lines[1]!.final_efficiency, 1.85);
  assert.equal(data.rotation.shifts[0]!.scores.room_lines[2]!.final_efficiency, 1.3);
  assert.equal(data.rotation.shifts[1]!.scores.room_lines[0]!.final_efficiency, 0);
  assert.equal(data.rotation.shifts[1]!.scores.room_lines[1]!.final_efficiency, 1.4);
  assert.equal(data.rotation.shifts[1]!.scores.room_lines[2]!.final_efficiency, 0);
});

test("sanitizePublicPlanOutput strips legacy nestedInternal/backend_note and is idempotent on toPublicPlanData", () => {
  const fresh = toPublicPlanData(internalResult(), { layoutLabel: "243", sourceName: "示例" }, "req-idem");
  assert.deepEqual(sanitizePublicPlanOutput(fresh), fresh);

  const legacyPersisted = {
    diagnosticId: "legacy-diag-1",
    durationMs: 18,
    profile: {
      ...fresh.profile,
      backend_note: "legacy-profile-leak",
      nestedInternal: { cliPath: "/secret/cli" },
    },
    maa: {
      ...fresh.maa,
      backend_note: "legacy-maa-leak",
      nestedInternal: { solver: { secret: true } },
    },
    rotation: {
      ...fresh.rotation,
      backend_note: "legacy-rotation-leak",
    },
  };
  const sanitized = sanitizePublicPlanOutput(legacyPersisted);
  assert.ok(sanitized);
  const keys = keysDeep(sanitized);
  assert.equal(keys.has("nestedInternal"), false);
  assert.equal(keys.has("backend_note"), false);
  assert.equal(keys.has("cliPath"), false);
  assert.equal(sanitized.diagnosticId, "legacy-diag-1");
});

test("toPublicManualEvaluateData and toPublicMoodSimulateData fail closed on unknown facility or mood event kind", () => {
  assert.throws(
    () =>
      toPublicManualEvaluateData({
        mode: "schedule",
        daily: { trade: 0, manufacture: 0, power: 0, production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 } },
        drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
        effective_dorm_locks: [],
        elapsed_ms: 1,
        maa_lossy_notes: [],
        maa_plan: { plans: [{ name: "B1", rooms: {}, Fiammetta: { enable: false, order: "pre", target: "" } }] },
        rooms_by_shift: [[{
          room_id: "r1",
          facility: "invalid_facility" as never,
          members: [],
          base_efficiency: 1,
          final_efficiency: 1,
          global_efficiency: 0,
          gold_equivalent_efficiency: 0,
          order_multiplier: 1,
          skill_efficiency: 0,
          total_efficiency: 1,
        }]],
        shifts: [{ index: 0, duration_hours: 24, manufacture_efficiency: 0, power_efficiency: 0, trade_efficiency: 0, weighted_manufacture: 0, weighted_power: 0, weighted_trade: 0 }],
        warnings: [],
      }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
  );

  assert.throws(
    () =>
      toPublicMoodSimulateData({
        input_version: "v1",
        total_hours: 24,
        breakpoints: [0, 24],
        names: ["阿米娅"],
        points: [],
        segments: [],
        events: [{
          cycle: 0,
          shift: 0,
          seq: 0,
          time: 0,
          kind: "unknown_mood_event" as never,
          operator: "阿米娅",
          moods_before: {},
          moods_after: {},
          rooms_before: {},
          rooms_after: {},
        }],
        cycle_ends: [],
        idle_candidates: [],
        effective_dorm_locks: [],
        warnings: [],
        elapsed_ms: 1,
      }),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
  );
});

test("trainingAdvice nested condition negative case is stripped on both toPublicPlanData and sanitizePublicPlanOutput", () => {
  const nestedNegativeAdvice = {
    schema_version: 2,
    context: { engineering_robot_count: 16 },
    newbie_section_status: "complete",
    incomplete_newbie: [],
    combinations: [],
    recommendations: [{
      operator: "至简",
      action: "train",
      target: { kind: "explicit", elite: 2 },
      priority: "high_efficiency_standalone",
      priority_rank: 50,
      reason: "standalone",
      product: "general_manufacturing",
      conditions: [
        {
          condition: {
            kind: "engineering_robots",
            key: "engineering_robot_count_at_least",
            value: 64,
            description: "至少 64 个工程机器人",
          },
          status: "unsatisfied",
        },
        {
          condition: {
            kind: "custom",
            key: "custom_check",
            value: {
              visible: true,
              backend_note: "secret-note",
              access_token: "secret-token",
              nested: { backend_note: "nested-note", access_token: "nested-token" },
            },
            description: "自定义条件",
          },
          status: "unknown",
        },
      ],
    }],
  };

  const freshInput = internalResult();
  freshInput.trainingAdviceJson = structuredClone(nestedNegativeAdvice) as PlanApiResponse["trainingAdviceJson"];
  const freshPublic = toPublicPlanData(freshInput, { layoutLabel: "243", sourceName: "示例" }, "req-advice-neg");

  const legacyPersisted = {
    diagnosticId: "legacy-advice-diag",
    durationMs: 10,
    profile: freshPublic.profile,
    maa: freshPublic.maa,
    rotation: freshPublic.rotation,
    trainingAdvice: structuredClone(nestedNegativeAdvice),
  };
  const legacySanitized = sanitizePublicPlanOutput(legacyPersisted);
  assert.ok(legacySanitized);

  for (const output of [freshPublic, legacySanitized]) {
    const serialized = JSON.stringify(output.trainingAdvice);
    assert.doesNotMatch(serialized, /backend_note|access_token|secret-note|secret-token|nested|visible/);
    assert.deepEqual(output.trainingAdvice?.recommendations[0]?.conditions, [
      {
        condition: {
          kind: "engineering_robots",
          key: "engineering_robot_count_at_least",
          value: 64,
          description: "至少 64 个工程机器人",
        },
        status: "unsatisfied",
      },
      {
        condition: {
          kind: "custom",
          key: "custom_check",
          description: "自定义条件",
        },
        status: "unknown",
      },
    ]);
  }
});

test("80-char layoutLabel, space-at-80 truncation, and missing-title fallback produce identical MAA title and SHA-256 across toPublicPlanData and sanitizePublicPlanOutput", () => {
  for (const layoutLabel of ["L".repeat(80), `${"A".repeat(68)} B`]) {
    const fresh = toPublicPlanData(internalResult(), { layoutLabel, sourceName: "示例" }, "req-long-title");
    assert.equal(fresh.maa.title.endsWith(" "), false);
    assert.ok(fresh.maa.title.length <= 80);
    const reprojected = sanitizePublicPlanOutput(fresh);
    assert.ok(reprojected);
    assert.equal(reprojected.maa.title, fresh.maa.title);
    assert.deepEqual(reprojected, fresh);
    const freshPersisted = normalizePersistedPlanData(fresh, "abc_12_6_6");
    const reprojectedPersisted = normalizePersistedPlanData(reprojected, "abc_12_6_6");
    assert.ok(freshPersisted && reprojectedPersisted);
    assert.equal(publicPlanSha256(freshPersisted), publicPlanSha256(reprojectedPersisted));

    const missingTitlePayload = structuredClone(fresh) as unknown as Record<string, unknown>;
    delete (missingTitlePayload.maa as Record<string, unknown>).title;
    const fromMissingTitle = sanitizePublicPlanOutput(missingTitlePayload);
    assert.ok(fromMissingTitle);
    assert.equal(fromMissingTitle.maa.title, fresh.maa.title);
    assert.equal(fromMissingTitle.maa.title.length <= 80, true);
    assert.equal(fromMissingTitle.maa.title.endsWith(" "), false);
    const reprojectedMissing = sanitizePublicPlanOutput(fromMissingTitle);
    assert.ok(reprojectedMissing);
    assert.deepEqual(reprojectedMissing, fromMissingTitle);
    const missingPersisted1 = normalizePersistedPlanData(fromMissingTitle, "abc_12_6_6");
    const missingPersisted2 = normalizePersistedPlanData(reprojectedMissing, "abc_12_6_6");
    assert.ok(missingPersisted1 && missingPersisted2);
    assert.equal(publicPlanSha256(missingPersisted1), publicPlanSha256(missingPersisted2));
  }
});

test("sanitizePublicPlanOutput and toPublicPlanData reject corrupt auto_rotation fields and malformed maa.plans without throwing", () => {
  const validAutoInput = internalResult();
  validAutoInput.maaJson!.plans = [
    validAutoInput.maaJson!.plans[0]!,
    { ...structuredClone(validAutoInput.maaJson!.plans[0]!), name: "班次 2" },
  ];
  validAutoInput.trainingRoomJson = {
    schema_version: 1,
    shifts: [{ trainee: "能天使", trainer: "德克萨斯" }, { trainee: null, trainer: null }],
  };
  (validAutoInput.profileJson as unknown as Record<string, unknown>).rotation_profile = "auto";
  validAutoInput.rotationJson = {
    profile: "auto",
    rotation_mode: "auto_rotation",
    auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, rooms: [] },
    shifts: [
      { index: 0, duration_hours: 24, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
      { index: 1, duration_hours: 24, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
    ],
    daily: { trade: 0, manufacture: 0, power: 0 },
  } as never;
  const base = toPublicPlanData(validAutoInput, { layoutLabel: "243", sourceName: "示例", rotationKey: "auto" }, "req-auto-valid");
  const corruptCases = [
    null,
    undefined,
    { mode: "timed", timing: { shift_hours: [24, 24] }, complete: true, rooms: [] },
    { mode: "auto_rotation", timing: {}, complete: true, rooms: [] },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: true },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: "false", rooms: [] },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: true, rooms: [{ room_id: "trade_1", facility: ["factory"] }] },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: true, rooms: [{ room_id: "trade_1", facility: "bad_facility" }] },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: true, rooms: "not-an-array" },
    { mode: "auto_rotation", timing: { shift_hours: [24, 24] }, complete: true, rooms: [{ room_id: 123, facility: "trade_post" }] },
  ];

  for (const autoRotation of corruptCases) {
    assert.equal(
      sanitizePublicPlanOutput({
        diagnosticId: "bad-auto-cache",
        durationMs: 5,
        profile: { ...base.profile, rotation_profile: "auto" },
        maa: { title: base.maa.title, plans: [base.maa.plans[0], base.maa.plans[0]] },
        rotation: {
          profile: "auto",
          rotation_mode: "auto_rotation",
          ...(autoRotation !== undefined ? { auto_rotation: autoRotation } : {}),
          shifts: [
            { index: 0, duration_hours: 24, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
            { index: 1, duration_hours: 24, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          ],
          daily: { trade: 0, manufacture: 0, power: 0 },
        },
      }),
      null,
    );

    const rawResult = structuredClone(validAutoInput);
    if (autoRotation === undefined) {
      delete (rawResult.rotationJson as unknown as Record<string, unknown>).auto_rotation;
    } else {
      (rawResult.rotationJson as unknown as Record<string, unknown>).auto_rotation = autoRotation;
    }
    assert.throws(
      () => toPublicPlanData(rawResult, { layoutLabel: "243", sourceName: "示例", rotationKey: "auto" }, "req-bad-auto"),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
    );
  }

  // 16/8 auto result with empty timing:{} must be rejected without rotationKey (never synthesized as [24, 24]).
  assert.equal(
    sanitizePublicPlanOutput({
      diagnosticId: "bad-auto-16-8-empty-timing",
      durationMs: 5,
      profile: { ...base.profile, rotation_profile: "auto" },
      maa: { title: base.maa.title, plans: [base.maa.plans[0], base.maa.plans[0]] },
      rotation: {
        profile: "auto",
        rotation_mode: "auto_rotation",
        auto_rotation: { mode: "auto_rotation", timing: {}, rooms: [] },
        shifts: [
          { index: 0, duration_hours: 16, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 8, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    }),
    null,
  );

  for (const badPlans of [
    [],
    [{ name: "B1" }],
    [{ name: "", rooms: { control: [{ operators: ["阿米娅"] }] } }],
    [{ rooms: { control: [{ operators: ["阿米娅"] }] } }],
    [{ name: "B1", rooms: {} }],
    [{ name: "B1", rooms: { control: [{ operators: "阿米娅" }] } }],
    [{ name: "B1", rooms: { control: [{ operators: [{ skill: 1 }] }] } }],
    [{ name: "B1", rooms: { control: [{ operators: [{ name: "泡普卡", skill: -1 }] }] } }],
    [{ name: "B1", rooms: { control: [{ operators: [{ name: "泡普卡", skill: 1.5 }] }] } }],
    [{ name: "B1", rooms: { control: [{ operators: [{ name: "泡普卡", skill: 256 }] }] } }],
    [{ name: "B1", rooms: { recycle: [{ operators: "阿米娅" }] } }],
    [{ name: "B1", rooms: { training: [{ operatorsA: "阿米娅" }] } }],
  ]) {
    assert.equal(
      sanitizePublicPlanOutput({
        diagnosticId: "bad-maa-plans-cache",
        durationMs: 5,
        profile: base.profile,
        maa: { title: "排班", plans: badPlans },
        rotation: base.rotation,
      }),
      null,
    );
  }

  // auto_16_8 键下存 [24,24] 或 shifts:[] 必须在 sanitizePublicPlanOutput 阶段直接拒收
  assert.equal(
    sanitizePublicPlanOutput({
      diagnosticId: "mismatch-auto-24-24",
      durationMs: 5,
      profile: { ...base.profile, rotation_profile: "auto" },
      maa: { title: base.maa.title, plans: [base.maa.plans[0], base.maa.plans[0]] },
      rotation: base.rotation,
    }, { rotationKey: "auto_16_8" }),
    null,
  );
  assert.equal(
    sanitizePublicPlanOutput({
      diagnosticId: "empty-shifts-auto-16-8",
      durationMs: 5,
      profile: { ...base.profile, rotation_profile: "auto" },
      maa: { title: base.maa.title, plans: [base.maa.plans[0], base.maa.plans[0]] },
      rotation: {
        profile: "auto",
        rotation_mode: "auto_rotation",
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
        shifts: [],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    }, { rotationKey: "auto_16_8" }),
    null,
  );

  // 历史别名 profile.rotation_profile="auto" / rotation.rotation="auto" 无 auto_rotation 首轮即拒收（幂等），
  // 带有效 auto_rotation 时首轮归一化后二次调用严格相等
  for (const aliasKind of ["profile_alias", "rotation_alias"] as const) {
    const legacyBad = {
      diagnosticId: "legacy-auto-alias",
      durationMs: 5,
      profile: { ...base.profile, ...(aliasKind === "profile_alias" ? { rotation_profile: "auto" } : { rotation_profile: "abc_12_6_6" }) },
      maa: { title: base.maa.title, plans: [base.maa.plans[0], base.maa.plans[0]] },
      rotation: {
        ...(aliasKind === "rotation_alias" ? { rotation: "auto" } : {}),
        shifts: [
          { index: 0, duration_hours: 16, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
          { index: 1, duration_hours: 8, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
        ],
        daily: { trade: 0, manufacture: 0, power: 0 },
      },
    };
    assert.equal(sanitizePublicPlanOutput(legacyBad), null);

    const legacyGood = {
      ...legacyBad,
      rotation: {
        ...legacyBad.rotation,
        auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
      },
    };
    const once = sanitizePublicPlanOutput(legacyGood);
    assert.ok(once);
    assert.equal(once.rotation.profile, "auto");
    assert.equal(once.rotation.rotation_mode, "auto_rotation");
    assert.deepEqual(sanitizePublicPlanOutput(once), once);
  }

  // R9 回归：
  // 1) maa.plans.length !== rotation.shifts.length（例如 3 班 abc_12_6_6 配 2 班 MAA）必须在 sanitizePublicPlanOutput 与 toPublicPlanData 拒收
  const abcThreeShifts = [
    { index: 0, duration_hours: 12, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
    { index: 1, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
    { index: 2, duration_hours: 6, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
  ];
  assert.equal(
    sanitizePublicPlanOutput({
      diagnosticId: "mismatch-plan-shift-count",
      durationMs: 5,
      profile: { ...base.profile, rotation_profile: "abc_12_6_6" },
      maa: { title: base.maa.title, plans: [base.maa.plans[0], base.maa.plans[0]] },
      rotation: { profile: "abc_12_6_6", shifts: abcThreeShifts, daily: { trade: 0, manufacture: 0, power: 0 } },
    }, { rotationKey: "abc_12_6_6" }),
    null,
  );
  const mismatchRaw = internalResult();
  mismatchRaw.trainingRoomJson = undefined;
  mismatchRaw.maaJson!.plans = [mismatchRaw.maaJson!.plans[0]!, { ...structuredClone(mismatchRaw.maaJson!.plans[0]!), name: "班次 2" }];
  (mismatchRaw.rotationJson as unknown as Record<string, unknown>).shifts = abcThreeShifts;
  assert.throws(
    () => toPublicPlanData(mismatchRaw, { layoutLabel: "243", sourceName: "示例", rotationKey: "abc_12_6_6" }, "req-mismatch-count"),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
  );

  // 2) 仅含旧私有 training.operators 的班次在脱敏后变成 rooms:{}：首轮即返回 null / 抛 AIC-PLAN-3004（幂等，不还原私有数据）
  assert.equal(
    sanitizePublicPlanOutput({
      diagnosticId: "training-only-becomes-empty",
      durationMs: 5,
      profile: { ...base.profile, rotation_profile: "auto" },
      maa: {
        title: base.maa.title,
        plans: [
          { name: "B1", rooms: { training: [{ operators: ["阿米娅"] }] } },
          { name: "B2", rooms: { control: [{ operators: ["阿米娅"] }] } },
        ],
      },
      rotation: base.rotation,
    }, { rotationKey: "auto" }),
    null,
  );
  const trainingOnlyRaw = internalResult();
  trainingOnlyRaw.maaJson!.plans = [{ name: "B1", rooms: { training: [{ operators: ["阿米娅"] }] } }];
  assert.throws(
    () => toPublicPlanData(trainingOnlyRaw, { layoutLabel: "243", sourceName: "示例" }, "req-training-only"),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
  );

  // 3) 历史云存档白名单 sanitizeStoredSavedPlanOutput 允许合法 rooms:{} 并剥离 backend_note/nestedInternal，
  //    但绝不放宽已知上下文时长或班次数约束（auto_16_8 上下文不得放行 [24,24] 或缺班次存档）
  const storedEmptyRooms = sanitizeStoredSavedPlanOutput({
    diagnosticId: "stored-empty-rooms",
    durationMs: 5,
    profile: { ...base.profile, summary: { ...base.profile.summary, backend_note: "secret-note" } },
    maa: { title: base.maa.title, plans: [{ name: "B1", rooms: {} }, { name: "B2", rooms: {} }] },
    rotation: base.rotation,
  }, { rotationKey: "auto" });
  assert.ok(storedEmptyRooms);
  assert.deepEqual(storedEmptyRooms.maa.plans[0]?.rooms, {});
  assert.doesNotMatch(JSON.stringify(storedEmptyRooms), /backend_note|secret-note/);

  assert.equal(
    sanitizeStoredSavedPlanOutput({
      diagnosticId: "stored-auto-16-8-vs-24-24",
      durationMs: 5,
      profile: { ...base.profile, rotation_profile: "auto" },
      maa: { title: base.maa.title, plans: [base.maa.plans[0], base.maa.plans[0]] },
      rotation: base.rotation,
    }, { rotationKey: "auto_16_8" }),
    null,
  );
  assert.equal(
    sanitizeStoredSavedPlanOutput({
      diagnosticId: "stored-abc-mismatched-maa-count",
      durationMs: 5,
      profile: { ...base.profile, rotation_profile: "abc_12_6_6" },
      maa: { title: base.maa.title, plans: [{ name: "B1", rooms: {} }, { name: "B2", rooms: {} }] },
      rotation: { profile: "abc_12_6_6", shifts: abcThreeShifts, daily: { trade: 0, manufacture: 0, power: 0 } },
    }, { rotationKey: "abc_12_6_6" }),
    null,
  );

  // 4) 自定义定时拓扑（custom_zb_16_8）放行 generic_main_backup，拒收跨拓扑矛盾的 abc_12_6_6 或 main_backup_24_24
  const validCustom168 = structuredClone(validAutoInput);
  (validCustom168.profileJson as unknown as Record<string, unknown>).rotation_profile = "generic_main_backup";
  validCustom168.rotationJson = {
    profile: "generic_main_backup",
    shifts: [
      { index: 0, duration_hours: 16, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
      { index: 1, duration_hours: 8, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
    ],
    daily: { trade: 0, manufacture: 0, power: 0 },
  } as never;
  const custom168Public = toPublicPlanData(validCustom168, { layoutLabel: "243", sourceName: "示例", rotationKey: "custom_zb_16_8" }, "req-custom-ok");
  assert.equal(custom168Public.rotation.profile, "generic_main_backup");
  assert.ok(sanitizePublicPlanOutput(custom168Public, { rotationKey: "custom_zb_16_8" }));

  for (const conflictingProfile of ["abc_12_6_6", "main_backup_24_24", "generic_abc"] as const) {
    const badCustomRaw = structuredClone(validCustom168);
    (badCustomRaw.rotationJson as unknown as Record<string, unknown>).profile = conflictingProfile;
    assert.throws(
      () => toPublicPlanData(badCustomRaw, { layoutLabel: "243", sourceName: "示例", rotationKey: "custom_zb_16_8" }, "req-custom-bad"),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
    );
    assert.equal(
      sanitizePublicPlanOutput({
        ...custom168Public,
        rotation: { ...custom168Public.rotation, profile: conflictingProfile },
      }, { rotationKey: "custom_zb_16_8" }),
      null,
    );
  }
});

test("safeDisplayName, toPublicPlanData, and sanitizePublicPlanOutput never split UTF-16 surrogate pairs at the 80-code-unit boundary", () => {
  const loneSurrogatePattern = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  for (const layoutLabel of [`${"A".repeat(68)}𠮷`, `${"A".repeat(79)}𠮷`, `${"A".repeat(67)} 𠮷`]) {
    const fresh = toPublicPlanData(internalResult(), { layoutLabel, sourceName: "示例" }, "req-surrogate");
    assert.equal(loneSurrogatePattern.test(fresh.maa.title), false);
    assert.equal(loneSurrogatePattern.test(fresh.profile.layout_label), false);
    assert.ok(fresh.maa.title.length <= 80);
    assert.ok(fresh.profile.layout_label.length <= 80);
    const reprojected = sanitizePublicPlanOutput(fresh);
    assert.ok(reprojected);
    assert.deepEqual(reprojected, fresh);
    const p1 = normalizePersistedPlanData(fresh, "abc_12_6_6");
    const p2 = normalizePersistedPlanData(reprojected, "abc_12_6_6");
    assert.ok(p1 && p2);
    assert.equal(publicPlanSha256(p1), publicPlanSha256(p2));
  }
  assert.equal(safeDisplayName(`${"A".repeat(68)}𠮷`, "fallback", 80), `${"A".repeat(68)}𠮷`);
  assert.equal(safeDisplayName(`可露希尔基建终端 · ${"A".repeat(68)}𠮷`, "fallback", 80), `可露希尔基建终端 · ${"A".repeat(68)}`);
  assert.equal(safeDisplayName(`可露希尔基建终端 · ${"A".repeat(67)} 𠮷`, "fallback", 80), `可露希尔基建终端 · ${"A".repeat(67)}`);
});

test("toPublicPlanData rejects missing or unknown rotation.profile while sanitizePublicPlanOutput separates legacy alias compatibility", () => {
  const autoRaw = internalResult();
  autoRaw.maaJson!.plans = [
    autoRaw.maaJson!.plans[0]!,
    { ...structuredClone(autoRaw.maaJson!.plans[0]!), name: "班次 2" },
  ];
  autoRaw.trainingRoomJson = {
    schema_version: 1,
    shifts: [{ trainee: "能天使", trainer: "德克萨斯" }, { trainee: null, trainer: null }],
  };
  (autoRaw.profileJson as unknown as Record<string, unknown>).rotation_profile = "auto";
  autoRaw.rotationJson = {
    rotation_mode: "auto_rotation",
    auto_rotation: { mode: "auto_rotation", timing: { shift_hours: [16, 8] }, rooms: [] },
    shifts: [
      { index: 0, duration_hours: 16, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
      { index: 1, duration_hours: 8, active_teams: [], resting_team: "", scores: { trade_score: 0, manu_prod_sum: 0, power_charge_sum: 0, room_lines: [] }, weighted_trade: 0, weighted_manu: 0, weighted_power: 0 },
    ],
    daily: { trade: 0, manufacture: 0, power: 0 },
  } as never;

  for (const badProfile of [undefined, "unknown_profile", null] as const) {
    const candidate = structuredClone(autoRaw);
    if (badProfile === undefined) {
      delete (candidate.rotationJson as unknown as Record<string, unknown>).profile;
    } else {
      (candidate.rotationJson as unknown as Record<string, unknown>).profile = badProfile;
    }
    assert.throws(
      () => toPublicPlanData(candidate, { layoutLabel: "243", sourceName: "示例", rotationKey: "auto_16_8" }, "req-bad-live-profile"),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
    );
  }

  const aliasOnlyLive = structuredClone(autoRaw);
  (aliasOnlyLive.rotationJson as unknown as Record<string, unknown>).rotation = "auto";
  assert.throws(
    () => toPublicPlanData(aliasOnlyLive, { layoutLabel: "243", sourceName: "示例", rotationKey: "auto_16_8" }, "req-alias-live"),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-PLAN-3004",
  );

  // 历史缓存 / 存档兼容路径仍可接受 rotation.rotation="auto" 别名，但拒绝显式未知字符串
  const legacyCached = {
    diagnosticId: "legacy-auto-16-8",
    durationMs: 5,
    profile: aliasOnlyLive.profileJson,
    maa: {
      title: "排班",
      plans: [
        { name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } },
        { name: "B2", rooms: { control: [{ operators: ["阿米娅"] }] } },
      ],
    },
    rotation: aliasOnlyLive.rotationJson,
  };
  assert.equal(sanitizePublicPlanOutput(legacyCached, { rotationKey: "auto_16_8" })?.rotation.profile, "auto");
  assert.equal(
    sanitizePublicPlanOutput({
      ...legacyCached,
      rotation: { ...(legacyCached.rotation as Record<string, unknown>), profile: "unknown_profile" },
    }, { rotationKey: "auto_16_8" }),
    null,
  );
});
