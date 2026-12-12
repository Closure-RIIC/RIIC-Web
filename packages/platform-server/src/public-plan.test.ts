import assert from "node:assert/strict";
import test from "node:test";

import type { PlanApiResponse, UserProfile } from "@riic/arknights-domain/types";
import { normalizePersistedPlanData } from "@riic/arknights-domain/persistence";
import { publicPlanSha256 } from "./plan-result-binding.ts";
import {
  classifyStoredSavedPlanResult,
  safeDisplayName,
  sanitizePublicPlanOutput,
  toPublicManualEvaluateData,
  toPublicMoodSimulateData,
  toPublicPlanData,
  toPublicScheduleExportData,
  toPublicScheduleImportData,
} from "./public-plan.ts";

function internalResult(): PlanApiResponse {
  return {
    success: true,
    contractVersion: 2,
    durationMs: 42,
    runId: "diagnostic-1",
    cliPath: "C:\\secret\\infra-cli.exe",
    command: "infra-cli http-serve POST /v1/solve",
    stdout: "secret stdout",
    stderr: "secret stderr",
    profileJson: {
      schema_version: 5,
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
      rotation: {
        daily_trade_efficiency: 4.2,
        daily_manufacture_efficiency: 8.4,
        daily_power_efficiency: 2.2,
      },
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
    scheduleJson: {
      profile_key: "abc_12_6_6",
      rotation_mode: "timed",
      execution_complete: true,
      daily_is_estimate: false,
      daily: {
        trade: 4.2,
        manufacture: 8.4,
        power: 2.2,
        production: { lmd: 34_254, pure_gold: 53_000, battle_records: 22_400, originium_shards: 48, orundum: 360 },
      },
      drone_accounting: {
        per_shift: [],
        total_battle_records_per_day: 0,
        total_lmd_per_day: 0,
        total_pure_gold_per_day: 0,
      },
      warnings: [{ code: "W1", message: "正常告警", secret_trace: "strip-me" } as never],
      shifts: [12, 6, 6].map((duration_hours, index) => ({
        index,
        duration_hours,
        efficiencies: {
          manufacture_efficiency: 2.1,
          power_efficiency: 0.55,
          trade_efficiency: 1.05,
          weighted_manufacture: 2.1,
          weighted_power: 0.55,
          weighted_trade: 1.05,
        },
        events: {},
        warnings: [],
        periods: [["00:00", "12:00"]],
        rooms: [
          {
            room_id: "trade_1",
            facility: "trade_post",
            level: 3,
            slots: [{ operator: "龙舌兰" }, { operator: "但书" }],
            efficiency: {
              base_efficiency: 1.0,
              final_efficiency: 2.1,
              global_efficiency: 0.1,
              gold_equivalent_efficiency: 0,
              order_multiplier: 1.0,
              skill_efficiency: 1.0,
              total_efficiency: 2.1,
              output_kind: "orundum",
              used_manual_skill_override: 0,
              secret_internal: "strip",
            } as never,
            backend_note: "strip-room",
          } as never,
        ],
        assignment: { private: true },
        notes: ["private solver note"],
      } as never)),
      future_internal: "secret",
    } as unknown as PlanApiResponse["scheduleJson"],
    trainingAdviceJson: {
      schema_version: 2,
      context: { engineering_robot_count: 12, stdout: "secret" } as never,
      newbie_section_status: "complete",
      incomplete_newbie: [],
      combinations: [],
      recommendations: [{
        operator: "泡泡",
        action: "acquire",
        target: { kind: "explicit", elite: 1, skill_level: 1 },
        priority: "newbie_four_star_elite_one",
        priority_rank: 1,
        reason: "newbie_required",
        conditions: [{
          condition: {
            kind: "custom",
            key: "c1",
            description: "条件",
            stdout: "leak-me",
          } as never,
          status: "satisfied",
        }],
      }],
    },
    solver: {
      contract_version: 2,
      protocol_version: 2,
      plan_schema_version: 100,
      plan_contract_sha256: "a".repeat(64),
      solver_executable_sha256: "b".repeat(64),
      data_fingerprint: "fp-1",
      observed_at: "2026-12-01T00:00:00.000Z",
    },
    debugBundle: {
      version: "test",
      startedAt: "2026-12-01T00:00:00.000Z",
      durationMs: 42,
      cliPath: "C:\\secret\\infra-cli.exe",
      command: "infra-cli http-serve POST http://100.64.0.9:9999/v1/solve --secret=/home/secret",
      exitCode: 0,
      signal: null,
      inputSummary: { layoutRooms: 1, operboxCount: 1, sourceName: "secret" },
      layout: { template: "243", drone_cap: 0, scenario: {}, rooms: [] },
      operbox: [],
      stdout: "secret",
      stderr: "",
      serveRequest: { method: "http.solve" },
      serveResponse: { ok: true },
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

test("production public plan data recursively excludes internal fields and uses contractVersion 2", () => {
  const previous = process.env.BETA_DEBUG_TOOLS_ENABLED;
  delete process.env.BETA_DEBUG_TOOLS_ENABLED;
  try {
    const publicData = toPublicPlanData(
      internalResult(),
      { layoutLabel: "C:\\private\\243", sourceName: "/private/box.json", rotationKey: "abc_12_6_6" },
      "request",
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
      "solver",
      "plan_contract_sha256",
      "solver_executable_sha256",
      "backend_note",
      "secret_trace",
      "secret_internal",
      "maa",
      "rotation",
    ]) {
      if (forbidden === "rotation") {
        assert.equal("rotation" in publicData, false);
        continue;
      }
      assert.equal(keys.has(forbidden), false, `must not expose ${forbidden}`);
    }
    assert.equal(publicData.contractVersion, 2);
    assert.equal(publicData.diagnosticId, "diagnostic-1");
    assert.equal(publicData.schedule.profile_key, "abc_12_6_6");
    assert.deepEqual(publicData.schedule.daily.production, {
      lmd: 34_254,
      pure_gold: 53_000,
      battle_records: 22_400,
      originium_shards: 48,
      orundum: 360,
    });
    assert.equal(publicData.schedule.shifts[0]?.rooms[0]?.efficiency?.final_efficiency, 2.1);
  } finally {
    if (previous === undefined) delete process.env.BETA_DEBUG_TOOLS_ENABLED;
    else process.env.BETA_DEBUG_TOOLS_ENABLED = previous;
  }
});

test("debug fields require both server switch and request opt-in and redact URLs/paths", () => {
  const prevDebug = process.env.BETA_DEBUG_TOOLS_ENABLED;
  const prevEnv = process.env.APP_DEPLOYMENT_ENV;
  try {
    process.env.APP_DEPLOYMENT_ENV = "development";
    process.env.BETA_DEBUG_TOOLS_ENABLED = "1";

    const withoutOptIn = toPublicPlanData(internalResult(), { layoutLabel: "243", sourceName: "示例" }, "req-1");
    assert.equal(withoutOptIn.debug, undefined);

    const withOptIn = toPublicPlanData(
      internalResult(),
      { layoutLabel: "243", sourceName: "示例" },
      "req-2",
      { includeDebug: true },
    );
    assert.ok(withOptIn.debug);
    assert.doesNotMatch(withOptIn.debug.command ?? "", /100\.64\.0\.9|\/home\/secret|C:\\private/);

    process.env.APP_DEPLOYMENT_ENV = "production";
    const prodBlocked = toPublicPlanData(
      internalResult(),
      { layoutLabel: "243", sourceName: "示例" },
      "req-3",
      { includeDebug: true },
    );
    assert.equal(prodBlocked.debug, undefined);
  } finally {
    if (prevDebug === undefined) delete process.env.BETA_DEBUG_TOOLS_ENABLED;
    else process.env.BETA_DEBUG_TOOLS_ENABLED = prevDebug;
    if (prevEnv === undefined) delete process.env.APP_DEPLOYMENT_ENV;
    else process.env.APP_DEPLOYMENT_ENV = prevEnv;
  }
});

test("toPublicPlanData projects auto_rotation metadata via strict whitelist and syncs profile.rotation_profile", () => {
  const autoRaw = internalResult();
  autoRaw.profileJson!.rotation_profile = "main_backup_24_24";
  autoRaw.scheduleJson = {
    profile_key: "auto",
    rotation_mode: "auto_rotation",
    execution_complete: true,
    daily_is_estimate: true,
    daily: autoRaw.scheduleJson!.daily,
    drone_accounting: autoRaw.scheduleJson!.drone_accounting,
    warnings: [{ code: "EST", message: "estimate", internal_hint: "strip" } as never],
    auto_metadata: {
      mode: "auto_rotation",
      complete: true,
      fiammetta: {
        enabled: true,
        exchanges: [{
          room_id: "trade_1",
          target: "但书",
          operator: "但书",
          from_shift: 0,
          to_shift: 1,
          secret_fiammetta: "strip",
        } as never],
        extra_field: "strip",
      } as never,
      timing: { shift_hours: [16, 8] },
      constant_dorm_support: [{ room_id: "dorm_1", operators: ["闪灵"], extra: "strip" } as never],
      rooms: [{
        room_id: "trade_1",
        facility: "trade_post",
        main_complete: true,
        backup_complete: false,
        main: { operators: ["龙舌兰"], secret: "strip" } as never,
        backup: { operators: ["巫恋"] },
      }],
      assignment_plans: [{
        scope: "room",
        room_id: "trade_1",
        control_candidate_requirements: [{ role: "control", candidates: ["阿米娅"], min_count: 1 }],
        internal_plan_id: "strip",
      } as never],
    },
    shifts: [
      { ...autoRaw.scheduleJson!.shifts[0]!, index: 0, duration_hours: 16 },
      { ...autoRaw.scheduleJson!.shifts[1]!, index: 1, duration_hours: 8 },
    ],
  };

  const data = toPublicPlanData(
    autoRaw,
    { layoutLabel: "243", sourceName: "示例", rotationKey: "auto_16_8" },
    "req-auto",
  );
  assert.equal(data.profile.rotation_profile, "main_backup_24_24");
  assert.equal(data.schedule.profile_key, "auto");
  assert.equal(data.schedule.rotation_mode, "auto_rotation");
  assert.equal(data.schedule.auto_metadata?.timing.shift_hours[0], 16);
  assert.equal(data.schedule.auto_metadata?.timing.shift_hours[1], 8);
  assert.equal(keysDeep(data.schedule.auto_metadata).has("secret_fiammetta"), false);
  assert.equal(keysDeep(data.schedule.auto_metadata).has("internal_plan_id"), false);
  assert.equal(keysDeep(data.schedule.warnings).has("internal_hint"), false);
});

test("toPublicManualEvaluateData, toPublicMoodSimulateData, and toPublicScheduleImport/Export enforce whitelists and preserve nullable autofill", () => {
  const manual = toPublicManualEvaluateData({
    contract_version: 2,
    mode: "efficiency",
    elapsed_ms: 5,
    warnings: [{ code: "W1", message: "ok", secret_trace: "strip" } as never],
    effective_dorm_locks: [],
    schedule: {
      profile_key: "manual",
      rotation_mode: "manual",
      execution_complete: true,
      daily_is_estimate: false,
      daily: {
        trade: 2,
        manufacture: 4,
        power: 2,
        production: { lmd: 100, pure_gold: 10, battle_records: 5, originium_shards: 0, orundum: 0, hidden_metric: 99 } as never,
      },
      drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
      warnings: [],
      shifts: [{
        index: 0,
        duration_hours: 24,
        efficiencies: {
          manufacture_efficiency: 4,
          power_efficiency: 2,
          trade_efficiency: 2,
          weighted_manufacture: 4,
          weighted_power: 2,
          weighted_trade: 2,
          secret: 1,
        } as never,
        events: {},
        warnings: [],
        rooms: [{
          room_id: "control",
          facility: "control_center",
          level: 5,
          slots: [{ operator: "阿米娅", is_autofill: false, secret_slot: true } as never],
        }],
      }],
    },
    stdout: "/secret/stdout",
  } as never);
  assert.equal("stdout" in (manual as unknown as Record<string, unknown>), false);
  assert.equal("secret_trace" in (manual.warnings[0] as unknown as Record<string, unknown>), false);
  assert.equal("hidden_metric" in (manual.schedule.daily.production as unknown as Record<string, unknown>), false);
  assert.equal("secret" in (manual.schedule.shifts[0]!.efficiencies as unknown as Record<string, unknown>), false);
  assert.equal("secret_slot" in (manual.schedule.shifts[0]!.rooms[0]!.slots[0] as unknown as Record<string, unknown>), false);

  const mood = toPublicMoodSimulateData({
    input_version: "1",
    total_hours: 24,
    elapsed_ms: 8,
    names: ["阿米娅"],
    breakpoints: [0, 24],
    cycle_ends: [{ 阿米娅: 24 }],
    effective_dorm_locks: [],
    warnings: [],
    points: [],
    segments: [],
    events: [],
    idle_candidates: [],
    stdout: "/secret/mood",
  } as never);
  assert.equal("stdout" in (mood as unknown as Record<string, unknown>), false);
  assert.equal(mood.schema_version, 2);
  assert.deepEqual(mood.operators, ["阿米娅"]);
  assert.deepEqual(mood.cycle_ends, [[]]);
  assert.deepEqual(toPublicMoodSimulateData(mood), mood);

  const imported = toPublicScheduleImportData({
    detected_format: "maa",
    layout: { template: "243", drone_cap: 235, scenario: {}, rooms: [], secret: "strip" } as never,
    schedule: {
      schedule_mode: "sequential",
      shifts: [{
        duration_hours: 12,
        rooms: [{ room_id: "trade_1", operators: ["龙舌兰"], skip: false, extra: "strip" } as never],
      }],
    },
    lossy_notes: ["n1"],
    stdout: "strip",
  } as never);
  assert.equal("stdout" in (imported as unknown as Record<string, unknown>), false);
  assert.equal("secret" in (imported.layout as unknown as Record<string, unknown>), false);
  assert.equal("extra" in (imported.schedule.shifts[0]!.rooms[0] as unknown as Record<string, unknown>), false);

  // Bug #2: ContractMaaRoomSlot.autofill preserves omitted (undefined), null, false, and true without Boolean() coercion
  const exported = toPublicScheduleExportData({
    target_format: "maa",
    maa_document: {
      title: "test",
      description: "desc",
      plans: [{
        name: "B1",
        period: [["00:00", "23:59"]],
        Fiammetta: { enable: false, target: "", order: "pre" },
        rooms: {
          control: [
            { operators: ["阿米娅"], sort: true, skip: false },
            { operators: ["凯尔希"], sort: true, skip: false, autofill: null },
            { operators: ["玛恩纳"], sort: true, skip: false, autofill: false },
            { operators: ["杜宾"], sort: true, skip: false, autofill: true },
          ],
        },
      }],
    },
    lossy_notes: [],
  });
  const controlSlots = exported.maa_document!.plans[0]!.rooms.control!;
  assert.equal(Object.prototype.hasOwnProperty.call(controlSlots[0]!, "autofill"), false);
  assert.equal(controlSlots[1]!.autofill, null);
  assert.equal(controlSlots[2]!.autofill, false);
  assert.equal(controlSlots[3]!.autofill, true);
});

test("sanitizePublicPlanOutput is idempotent on toPublicPlanData and rejects corrupt or legacy payloads without throwing", () => {
  const publicData = toPublicPlanData(
    internalResult(),
    { layoutLabel: "243", sourceName: "示例", rotationKey: "abc_12_6_6" },
    "req-idempotent",
  );
  const reprojected = sanitizePublicPlanOutput(publicData, { rotationKey: "abc_12_6_6" });
  assert.deepEqual(reprojected, publicData);

  // Legacy dual-track payloads must be rejected by sanitizePublicPlanOutput (never projected as valid v2)
  assert.equal(
    sanitizePublicPlanOutput({
      profile: { schema_version: 4, summary: { owned: 1 }, domains: [] },
      maa: { title: "legacy", plans: [{ name: "B1", rooms: { control: [{ operators: ["阿米娅"] }] } }] },
      rotation: { profile: "main_backup_24_24", shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }] },
      durationMs: 10,
      diagnosticId: "legacy-1",
    }),
    null,
  );

  // Corrupt schedule shifts / missing required structural fields fail closed without throwing
  assert.equal(
    sanitizePublicPlanOutput({
      ...publicData,
      schedule: { ...publicData.schedule, shifts: [{ ...publicData.schedule.shifts[0]!, rooms: [] }] },
    }),
    null,
  );
  for (const mutated of [
    { ...publicData, schedule: { ...publicData.schedule, shifts: [{ ...publicData.schedule.shifts[0]!, rooms: undefined }] } },
    { ...publicData, schedule: { ...publicData.schedule, shifts: [{ ...publicData.schedule.shifts[0]!, rooms: [{ ...publicData.schedule.shifts[0]!.rooms[0]!, slots: undefined }] }] } },
    { ...publicData, schedule: { ...publicData.schedule, shifts: [{ ...publicData.schedule.shifts[0]!, rooms: [{ ...publicData.schedule.shifts[0]!.rooms[0]!, level: "3" }] }] } },
    { ...publicData, schedule: { ...publicData.schedule, shifts: [{ ...publicData.schedule.shifts[0]!, rooms: [{ ...publicData.schedule.shifts[0]!.rooms[0]!, skip: "yes" }] }] } },
    { ...publicData, schedule: { ...publicData.schedule, shifts: [{ ...publicData.schedule.shifts[0]!, rooms: [{ ...publicData.schedule.shifts[0]!.rooms[0]!, efficiency: { base_efficiency: "bad" } }] }] } },
  ]) {
    assert.equal(sanitizePublicPlanOutput(mutated), null);
  }
});

test("toPublicPlanData trims training_room operator names and sanitizes warning/scenario/import secrets", () => {
  const raw = internalResult();
  raw.scheduleJson!.shifts[0]!.rooms.push({
    room_id: "train_1",
    facility: "training_room",
    level: 3,
    slots: [{ operator: " 能天使 ", skill_index: 1 }],
  });
  raw.scheduleJson!.warnings = [{ code: "W_LEAK", message: "路径 D:\\secret\\cli, stderr access_token=tok_secret; 正常提示" }];
  const pub = toPublicPlanData(raw, { layoutLabel: "243", sourceName: "示例", rotationKey: "abc_12_6_6" }, "req-trim");
  assert.equal(pub.schedule.shifts[0]!.rooms[1]!.slots[0]!.operator, "能天使");
  assert.equal(pub.schedule.shifts[0]!.periods?.[0]?.[0], "00:00");
  assert.equal(pub.schedule.shifts[0]!.rooms[0]!.efficiency?.output_kind, "orundum");
  const msg = pub.schedule.warnings?.[0]?.message ?? "";
  assert.doesNotMatch(msg, /D:\\secret\\cli|tok_secret|stderr|access_token/);
  assert.match(msg, /正常提示/);

  const imported = toPublicScheduleImportData({
    detected_format: "maa",
    layout: {
      template: "243",
      drone_cap: 235,
      rooms: [],
      scenario: {
        elite_facility_count: 3,
        base_workforce: ["阿米娅"],
        initial_global: { monster_cuisine: 1, bad: "x" as unknown as number },
        stderr: "leak-stderr",
        access_token: "leak-token",
      } as never,
    },
    lossy_notes: ["failed at /var/private/app stderr access_token=tok_999"],
    schedule: { schedule_mode: "period", shifts: [{ duration_hours: 12, periods: [["08:00", "20:00"]], rooms: [] }] },
  });
  const importedText = JSON.stringify(imported);
  assert.doesNotMatch(importedText, /leak-stderr|leak-token|tok_999|access_token|stderr|\/var\/private/);
  assert.equal(imported.layout.scenario?.elite_facility_count, 3);
  assert.deepEqual(imported.layout.scenario?.initial_global, { monster_cuisine: 1 });
  assert.deepEqual(imported.schedule.shifts[0]?.periods, [["08:00", "20:00"]]);
});

test("classifyStoredSavedPlanResult distinguishes valid v2, legacy_retired dual-track, and corrupted records", () => {
  const publicData = toPublicPlanData(
    internalResult(),
    { layoutLabel: "243", sourceName: "示例", rotationKey: "abc_12_6_6" },
    "req-classify",
  );
  assert.equal(classifyStoredSavedPlanResult(publicData, "abc_12_6_6").kind, "valid");

  // Saved plan with matching valid 3-shift { profile, maa, rotation } -> legacy_retired
  assert.equal(
    classifyStoredSavedPlanResult({
      profile: { schema_version: 4 },
      maa: {
        title: "old",
        plans: [
          { name: "B1", rooms: {} },
          { name: "B2", rooms: {} },
          { name: "B3", rooms: {} },
        ],
      },
      rotation: { profile: "abc_12_6_6", shifts: [{ index: 0 }, { index: 1 }, { index: 2 }] },
    }, "abc_12_6_6").kind,
    "legacy_retired",
  );

  // Legacy PlanApiResponse-shaped { profileJson, maaJson, rotationJson } with matching shift count -> legacy_retired
  assert.equal(
    classifyStoredSavedPlanResult({
      profileJson: { schema_version: 4 },
      maaJson: { plans: [{ name: "B1", rooms: {} }, { name: "B2", rooms: {} }] },
      rotationJson: { profile: "main_backup_24_24", shifts: [{ index: 0, duration_hours: 24 }, { index: 1, duration_hours: 24 }] },
    }).kind,
    "legacy_retired",
  );

  // Non-object rooms, mismatched plans/shifts length, empty shifts, explicit invalid duration_hours or garbage -> corrupted
  assert.equal(
    classifyStoredSavedPlanResult({
      profile: { schema_version: 4 },
      maa: { title: "bad-rooms", plans: [{ name: "B1", rooms: "broken" }, { name: "B2", rooms: {} }, { name: "B3", rooms: {} }] },
      rotation: { profile: "abc_12_6_6", shifts: [{ index: 0 }, { index: 1 }, { index: 2 }] },
    }).kind,
    "corrupted",
  );
  assert.equal(
    classifyStoredSavedPlanResult({
      profile: { schema_version: 4 },
      maa: { title: "mismatch-len", plans: [{ name: "B1", rooms: {} }] },
      rotation: { profile: "abc_12_6_6", shifts: [{ index: 0 }, { index: 1 }, { index: 2 }] },
    }).kind,
    "corrupted",
  );
  assert.equal(
    classifyStoredSavedPlanResult({
      profile: { schema_version: 4 },
      maa: { title: "old", plans: [{ name: "B1", rooms: {} }] },
      rotation: { profile: "abc_12_6_6", shifts: [{ index: 0, duration_hours: 0 }] },
    }).kind,
    "corrupted",
  );
  assert.equal(classifyStoredSavedPlanResult({ garbage: true }).kind, "corrupted");
});

test("safeDisplayName, toPublicPlanData, and sanitizePublicPlanOutput never split UTF-16 surrogate pairs at the 80-code-unit boundary", () => {
  const loneSurrogatePattern = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  for (const layoutLabel of [`${"A".repeat(68)}𠮷`, `${"A".repeat(79)}𠮷`, `${"A".repeat(67)} 𠮷`]) {
    const fresh = toPublicPlanData(internalResult(), { layoutLabel, sourceName: "示例" }, "req-surrogate");
    assert.equal(loneSurrogatePattern.test(fresh.profile.layout_label), false);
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

test("toPublicScheduleExportData, toPublicScheduleImportData, and toPublicPlanData preserve description/skill_indexes/locked and redact action/narration secrets", () => {
  const raw = internalResult();
  raw.profileJson.actions = [{
    priority: "high",
    kind: "note",
    operator: "阿米娅",
    domain_id: "trade",
    message: "Bearer secret_tok_abc stderr /var/private/cli; 正常说明",
  }];
  raw.profileJson.narration_hints = [
    "access_token=tok_leak stdout C:\\secret\\path; 提示文本",
  ];
  const pub = toPublicPlanData(raw, { layoutLabel: "243", sourceName: "示例", rotationKey: "abc_12_6_6" }, "req-redact");
  const actionMsg = pub.profile.actions[0]?.message ?? "";
  const hint = pub.profile.narration_hints[0] ?? "";
  assert.doesNotMatch(actionMsg, /secret_tok_abc|stderr|\/var\/private/);
  assert.match(actionMsg, /正常说明/);
  assert.doesNotMatch(hint, /tok_leak|access_token|stdout|C:\\secret\\path/);
  assert.match(hint, /提示文本/);

  const exported = toPublicScheduleExportData({
    target_format: "maa",
    maa_document: {
      title: "t",
      description: "Bearer topsecret_desc 正常总说明",
      plans: [{
        name: "B1",
        description: "access_token=abc stderr /tmp/secret/log; 班前说明",
        period: [["00:00", "23:59"]],
        Fiammetta: { enable: false, target: "", order: "pre" },
        rooms: { control: [{ operators: ["阿米娅"], sort: true, skip: false }] },
      }],
    },
    maa_documents_by_cycle: [{
      title: "c1",
      plans: [{
        name: "B1",
        description: "cycle1 说明",
        Fiammetta: { enable: false, target: "", order: "pre" },
        rooms: { control: [{ operators: ["阿米娅"], sort: true, skip: false }] },
      }],
    }],
    lossy_notes: [],
  });
  const expPlan = exported.maa_document!.plans[0]!;
  assert.doesNotMatch(exported.maa_document!.description ?? "", /topsecret_desc/);
  assert.doesNotMatch(expPlan.description ?? "", /access_token|abc|stderr|\/tmp\/secret/);
  assert.match(expPlan.description ?? "", /班前说明/);
  assert.equal(exported.maa_documents_by_cycle?.[0]?.plans[0]?.description, "cycle1 说明");

  const imported = toPublicScheduleImportData({
    detected_format: "maa",
    layout: { template: "243", drone_cap: 235, scenario: {}, rooms: [] },
    import_context: {
      plans: [{
        name: "B1",
        description: "保留班次说明",
        Fiammetta: { enable: false, order: "pre", target: "" },
        rooms: { control: [{ operators: ["阿米娅"], sort: true, skip: false }] },
      }],
      shift_room_baselines: [[{
        room_id: "control",
        operators: ["阿米娅"],
        skill_indexes: [2, null],
        locked: true,
        skip: false,
      }]],
    },
    schedule: { schedule_mode: "sequential", shifts: [{ duration_hours: 24, rooms: [] }] },
    lossy_notes: [],
  });
  assert.equal(imported.import_context?.plans?.[0]?.description, "保留班次说明");
  assert.deepEqual(imported.import_context?.shift_room_baselines?.[0]?.[0]?.skill_indexes, [2, null]);
  assert.equal(imported.import_context?.shift_room_baselines?.[0]?.[0]?.locked, true);
});
