import "./i18n/test-setup.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { act, create } from "react-test-renderer";
import { IntlProvider } from "use-intl";
import { loadMessages } from "./i18n/messages.ts";
import type {
  ContractScheduleModel,
  ManualEvaluateMode,
  ManualEvaluateRequest,
  ManualEvaluateResponse,
} from "@riic/contracts/solver-http";
import type { MoodRateLedgerV2, MoodSimulateV2Response, MoodTrackPieceV2 } from "@riic/arknights-domain/mood-v2-contract";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import { presentRoomEfficiency } from "@riic/arknights-domain/efficiency";
import { contractEfficiencyToRoomEfficiency } from "./schedule.ts";
import { ApiClientError, evaluateManualSchedule } from "./api.ts";
import {
  MANUAL_EVALUATION_CACHE_STORAGE_KEY,
  hasViewableLocalManualContent,
  loadManualEvaluationCache,
  persistManualEvaluationCache,
} from "./manual-evaluation-cache.ts";
import {
  assembleNativeManualPlanResult,
  assemblePaperManualPlanResult,
  beginManualEvaluation,
  buildManualEvaluateRequest,
  buildManualEvaluationKey,
  buildManualExportRequest,
  canCommitManualEvaluation,
  createManualEvaluationGuard,
  invalidateManualEvaluation,
  isManualResultOutdated,
  type ManualPlanResult,
} from "./manual-plan-result.ts";
import {
  assignManualOperator,
  createManualScheduleDraft,
  createManualScheduleDraftFromScheduleModel,
  loadManualScheduleDraft,
  MANUAL_SCHEDULE_STORAGE_KEY,
  manualScheduleDraftContentEqual,
  persistManualScheduleDraft,
  reconcileManualScheduleDraft,
  setManualRoomSkillEfficiency,
  toggleDormOperatorLock,
  type ManualScheduleDraft,
} from "./manual-schedule.ts";
import { MOOD_STORAGE_KEY } from "./manual-schedule-config.ts";
import { POSTER_HANDOFF_KEY, POSTER_STORAGE_KEY } from "./schedule-poster-storage.ts";
import { SESSION_KEY_V5 } from "@riic/arknights-domain/persistence";
import { createPosterDocument } from "./schedule-poster-document.ts";
import { detailAt, pointAt, simulate } from "./mood-simulation/engine.ts";
import { moodSummary, pointAt as presentationPointAt, shiftMoodSummaries } from "./mood-simulation/presentation.ts";
import { defaultMoodSettings, type MoodSimulationInput, type MoodSimulationResult } from "./mood-simulation/types.ts";
import {
  MoodDetailStore,
  MoodPlaybackStore,
  MoodViewStore,
  adaptMoodSimulateResponse,
  buildMoodSimulateRequest,
  chartSeriesFromV2,
  createMoodSimulationSchedulerState,
  detailAtBackend,
  findBottleneckFromV2,
  isCycleStableFromV2,
  moodAtBackend,
  moodSummaryFromV2,
  pointAtBackend,
  scheduleMoodSimulationRequest,
  shiftMoodSummariesFromV2,
} from "./mood-view-store.ts";

const layout: BaseBlueprint = {
  template: "243",
  drone_cap: 235,
  scenario: {},
  rooms: [
    { id: "control", kind: "control_center", level: 5 },
    { id: "trade_1", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
    { id: "manu_1", kind: "factory", level: 3, product: { factory: { recipe: "gold" } } },
    { id: "power_1", kind: "power_plant", level: 3 },
    { id: "dorm_1", kind: "dormitory", level: 5 },
    { id: "training_room", kind: "training_room", level: 3 },
  ],
};

const operbox: OperBoxEntry[] = ["但书", "巫恋", "夜莺", "菲亚梅塔", "银灰", "杜宾", "砾", "红", "阿米娅"].map((name, index) => ({
  id: `op_${index}`,
  name,
  own: true,
  elite: 2,
  level: 80,
  potential: 1,
  rarity: 6,
}));

function makeBackendResponse(modeInput: ManualEvaluateMode): ManualEvaluateResponse {
  const mode: ManualEvaluateMode = modeInput === "efficiency" ? "efficiency" : "schedule";
  const schedule: ContractScheduleModel = {
    profile_key: "main_backup_12_12",
    rotation_mode: "timed",
    schedule_mode: "sequential",
    execution_complete: true,
    daily_is_estimate: false,
    start_time: "08:00",
    dorm_locks: ["0:0:夜莺"],
    daily: {
      trade: 1.85,
      manufacture: 1.9,
      power: 1.15,
      production: {
        lmd: 32_000,
        pure_gold: 25_000,
        battle_records: 8_000,
        originium_shards: 0,
        orundum: 0,
        equivalent_gold: 5_000,
      },
      drone_production: {
        lmd: 0,
        pure_gold: 4_000,
        battle_records: 0,
      },
    },
    drone_accounting: {
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 4_000,
      total_battle_records_per_day: 0,
      per_shift: [
        { shift_index: 0, target_room_id: "manu_1", target_facility: "factory", lmd_per_day: 0, pure_gold_per_day: 4_000, battle_records_per_day: 0 },
        { shift_index: 1, target_room_id: null, target_facility: null, lmd_per_day: 0, pure_gold_per_day: 0, battle_records_per_day: 0 },
      ],
    },
    shifts: [
      {
        index: 0,
        name: "第 1 班",
        duration_hours: 12,
        periods: [["08:00", "20:00"]],
        efficiencies: {
          trade_efficiency: 1.85,
          manufacture_efficiency: 1.9,
          power_efficiency: 1.15,
          weighted_trade: 0.925,
          weighted_manufacture: 0.95,
          weighted_power: 0.575,
        },
        events: {
          fiammetta_target: "夜莺",
          drone_target_room_id: "manu_1",
          drone_target_facility: "factory",
        },
        rooms: [
          {
            room_id: "trade_1",
            facility: "trade_post",
            level: 3,
            slots: [{ operator: "但书" }, { operator: "巫恋" }],
            product: { trade: { order: "gold" } },
            efficiency: {
              base_efficiency: 1.0,
              skill_efficiency: mode === "efficiency" ? 0 : 0.85,
              global_efficiency: 0.05,
              total_efficiency: mode === "efficiency" ? 1.05 : 1.9,
              order_multiplier: 1,
              final_efficiency: mode === "efficiency" ? 1.05 : 1.9,
              gold_equivalent_efficiency: 1.9,
              daily_output: 19_000,
              output_kind: "lmd",
            },
          },
        ],
      },
      {
        index: 1,
        name: "第 2 班",
        duration_hours: 12,
        periods: [["20:00", "08:00"]],
        efficiencies: {
          trade_efficiency: 1.85,
          manufacture_efficiency: 1.9,
          power_efficiency: 1.15,
          weighted_trade: 0.925,
          weighted_manufacture: 0.95,
          weighted_power: 0.575,
        },
        events: {},
        rooms: [],
      },
    ],
    warnings: [
      {
        code: "UNSUPPORTED_SPECIAL_TRADE",
        room_id: "trade_1",
        shift_index: 0,
        operators: ["巫恋#2"],
        message: "特殊订单按普通计算",
      },
    ],
  };
  return {
    contract_version: 2,
    mode,
    elapsed_ms: 14,
    schedule,
    warnings: [
      {
        code: "UNSUPPORTED_SPECIAL_TRADE",
        room_id: "trade_1",
        shift_index: 0,
        operators: ["巫恋#2"],
        message: "特殊订单按普通计算",
      },
    ],
  };
}

test("manual evaluation sends dual modes, preserves 0% manual_skill_efficiency_pct, expands dorm_locks, and has no WASM fallback", async () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "但书" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 1, operator: "巫恋" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "夜莺" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "training_room", slotIndex: 0, operator: "银灰" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "training_room", slotIndex: 1, operator: "杜宾" }).draft;
  draft = toggleDormOperatorLock(draft, layout, 0, "夜莺");
  draft = setManualRoomSkillEfficiency(draft, layout, 0, "trade_1", 0);
  draft = { ...draft, fiammettaEnabled: true };

  const directReq = buildManualEvaluateRequest({ draft, layout, operbox, mode: "efficiency" });
  assert.equal(directReq.shifts[0]!.rooms!.find((r) => r.room_id === "trade_1")!.manual_skill_efficiency_pct, 0);

  const seenRequests: ManualEvaluateRequest[] = [];
  const evaluator = async (payload: ManualEvaluateRequest) => {
    seenRequests.push(payload);
    return makeBackendResponse(payload.mode);
  };

  const nativeResult = await assembleNativeManualPlanResult({
    draft,
    layout,
    operbox,
    evaluationKey: "k-native",
    evaluator,
  });
  const paperResult = await assemblePaperManualPlanResult({
    draft,
    layout,
    operbox,
    evaluationKey: "k-paper",
    evaluator,
  });

  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[0]!.mode, "schedule");
  assert.equal(seenRequests[0]!.shifts[0]!.rooms!.find((r) => r.room_id === "trade_1")!.manual_skill_efficiency_pct, undefined);
  assert.equal(seenRequests[0]!.shifts[0]!.training_assist, "杜宾");
  assert.deepEqual(seenRequests[0]!.dorm_locks, ["0:0:夜莺"]);

  assert.equal(seenRequests[1]!.mode, "efficiency");
  assert.equal(seenRequests[1]!.shifts[0]!.rooms!.find((r) => r.room_id === "trade_1")!.manual_skill_efficiency_pct, 0);

  assert.equal(nativeResult.mode, "schedule");
  assert.deepEqual(nativeResult.schedule.dorm_locks, ["0:0:夜莺"]);
  assert.equal(nativeResult.schedule.shifts[0]!.duration_hours, 12);
  assert.equal(nativeResult.warnings[0]!.code, "unsupported-special-trade");
  assert.equal(paperResult.mode, "efficiency");
  assert.equal(paperResult.schedule.shifts[0]!.rooms[0]!.efficiency!.skill_efficiency, 0);

  // Failures from backend must reject directly without silent local WASM fallback.
  await assert.rejects(
    () => assembleNativeManualPlanResult({
      draft,
      layout,
      operbox,
      evaluator: async () => {
        throw new ApiClientError({ code: "AIC-AUTH-2008", message: "请先登录后再计算", retryable: false });
      },
    }),
    (err: unknown) => err instanceof ApiClientError && err.code === "AIC-AUTH-2008",
  );
});

test("toRotationRoomLine preserves base_efficiency for trade/factory (including 0 and 1.02/1.03) so presentRoomEfficiency uses structuredEfficiency, and omits it for power_plant", async () => {
  const multiRoomLayout: BaseBlueprint = {
    ...layout,
    rooms: [
      ...layout.rooms,
      { id: "manu_2", kind: "factory", level: 3, product: { factory: { recipe: "battle_record" } } },
    ],
  };
  const draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), multiRoomLayout, operbox);
  const makeRoomProjectionResponse = (modeInput: ManualEvaluateMode): ManualEvaluateResponse => {
    const mode: ManualEvaluateMode = modeInput === "efficiency" ? "efficiency" : "schedule";
    const base = makeBackendResponse(mode);
    const tradeSkill = mode === "efficiency" ? 0 : 0.85;
    const tradeTotal = Number((1.02 + tradeSkill + 0.05).toFixed(3));
    const tradeFinal = Number((tradeTotal * 1.5).toFixed(3));
    const manuSkill = mode === "efficiency" ? 0 : 0.6;
    const manuTotal = Number((1.03 + manuSkill + 0.05).toFixed(3));
    const shift0 = {
      ...base.schedule.shifts[0]!,
      rooms: [
        {
          room_id: "trade_1",
          facility: "trade_post" as const,
          level: 3,
          slots: [{ operator: "但书" }, { operator: "巫恋" }],
          product: { trade: { order: "gold" as const } },
          efficiency: {
            base_efficiency: 1.02,
            skill_efficiency: tradeSkill,
            global_efficiency: 0.05,
            total_efficiency: tradeTotal,
            order_multiplier: 1.5,
            final_efficiency: tradeFinal,
            gold_equivalent_efficiency: tradeFinal,
            trade_equivalent_efficiency: mode === "efficiency" ? 0.5 : 1.85,
            daily_output: 19_000,
            output_kind: "lmd" as const,
          },
        },
        {
          room_id: "manu_1",
          facility: "factory" as const,
          level: 3,
          slots: [],
          product: { factory: { recipe: "gold" as const } },
          efficiency: {
            base_efficiency: 0,
            skill_efficiency: 0,
            global_efficiency: 0,
            total_efficiency: 0,
            order_multiplier: 1,
            final_efficiency: 0,
            gold_equivalent_efficiency: 0,
            daily_output: 0,
            output_kind: "pure_gold" as const,
          },
        },
        {
          room_id: "manu_2",
          facility: "factory" as const,
          level: 3,
          slots: [{ operator: "砾" }, { operator: "红" }, { operator: "阿米娅" }],
          product: { factory: { recipe: "battle_record" as const } },
          efficiency: {
            base_efficiency: 1.03,
            skill_efficiency: manuSkill,
            global_efficiency: 0.05,
            total_efficiency: manuTotal,
            order_multiplier: 1,
            final_efficiency: manuTotal,
            gold_equivalent_efficiency: manuTotal,
            daily_output: 16_000,
            output_kind: "battle_records" as const,
          },
        },
        {
          room_id: "power_1",
          facility: "power_plant" as const,
          level: 3,
          slots: [{ operator: "菲亚梅塔" }],
          efficiency: {
            base_efficiency: 1.0,
            skill_efficiency: 0.2,
            global_efficiency: 0,
            total_efficiency: 1.2,
            order_multiplier: 1,
            final_efficiency: 1.2,
            gold_equivalent_efficiency: 0,
            daily_output: null,
            output_kind: "power" as const,
          },
        },
      ],
    };
    return {
      ...base,
      schedule: {
        ...base.schedule,
        shifts: [shift0, base.schedule.shifts[1]!],
      },
    };
  };

  for (const [mode, assemble] of [
    ["schedule", assembleNativeManualPlanResult],
    ["efficiency", assemblePaperManualPlanResult],
  ] as const) {
    const result = await assemble({
      draft,
      layout: multiRoomLayout,
      operbox,
      evaluationKey: `k-${mode}-base-eff`,
      evaluator: async (req) => makeRoomProjectionResponse(req.mode),
    });

    const rooms = result.schedule.shifts[0]!.rooms;
    const roomEff = (id: string, group: "trading" | "manufacture" | "power") =>
      contractEfficiencyToRoomEfficiency(rooms.find((r) => r.room_id === id)?.efficiency, id, group)!;
    const tradeLine = roomEff("trade_1", "trading");
    const emptyManuLine = roomEff("manu_1", "manufacture");
    const fullManuLine = roomEff("manu_2", "manufacture");
    const powerLine = roomEff("power_1", "power");

    assert.equal(tradeLine.base_efficiency, 1.02);
    assert.equal(emptyManuLine.base_efficiency, 0);
    assert.equal(fullManuLine.base_efficiency, 1.03);

    const tradePres = presentRoomEfficiency("trading", tradeLine, "zh-CN");
    assert.ok(tradePres);
    assert.equal(tradePres.formula, true);
    assert.equal(tradePres.primaryValue, mode === "schedule" ? "288%" : "160.5%");
    assert.deepEqual(tradePres.details[0], { label: "", value: "102%", operator: "=" });
    assert.ok(
      tradePres.details.some((d) => d.value.includes("等效") && d.value.includes("技能效率")),
      `expected 等效技能效率 detail for ${mode}, got ${JSON.stringify(tradePres.details)}`,
    );

    const emptyManuPres = presentRoomEfficiency("manufacture", emptyManuLine, "zh-CN");
    assert.ok(emptyManuPres);
    assert.equal(emptyManuPres.formula, true);
    assert.equal(emptyManuPres.primaryValue, "0%");
    assert.deepEqual(emptyManuPres.details[0], { label: "", value: "0%", operator: "=" });

    const fullManuPres = presentRoomEfficiency("manufacture", fullManuLine, "zh-CN");
    assert.ok(fullManuPres);
    assert.equal(fullManuPres.formula, true);
    assert.equal(fullManuPres.primaryValue, mode === "schedule" ? "168%" : "108%");
    assert.deepEqual(fullManuPres.details[0], { label: "", value: "103%", operator: "=" });
    assert.ok(fullManuPres.details.some((d) => d.kind === "cross-station" && d.value === "5%"));

    const powerPres = presentRoomEfficiency("power", powerLine, "zh-CN");
    assert.deepEqual(powerPres, { primaryLabel: "技能效率", primaryValue: "20%", details: [] });
  }
});

test("manual evaluation cache rejects legacy v5 payloads and round-trips v6 evaluationKey", async () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
  store.set(MANUAL_EVALUATION_CACHE_STORAGE_KEY, JSON.stringify({
    version: 5,
    evaluatorVersion: 5,
    savedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    evaluation: { kind: "manual", revision: 1, layout, maa: { title: "", description: "", plans: [] }, rotation: { profile: "abc_12_12_12", shifts: [], daily: { trade: 0, manufacture: 0, power: 0 } }, roomsByShift: [], warnings: [], elapsedMs: 1 },
  }));
  assert.equal(loadManualEvaluationCache(storage), null);
  assert.equal(store.has(MANUAL_EVALUATION_CACHE_STORAGE_KEY), false);

  const draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
  const result = await assembleNativeManualPlanResult({
    draft,
    layout,
    operbox,
    evaluationKey: "v6-eval-key",
    evaluator: async (req) => makeBackendResponse(req.mode),
  });
  persistManualEvaluationCache(storage, result);
  const restored = loadManualEvaluationCache(storage);
  assert.equal(restored?.evaluationKey, "v6-eval-key");
  assert.deepEqual(restored?.schedule.dorm_locks, ["0:0:夜莺"]);
});

function rateLedger(consume: number, recover: number, label: string, owner?: number): MoodRateLedgerV2 {
  return {
    c: consume,
    r: recover,
    n: recover - consume,
    items: [
      ...(consume > 0 ? [{ applied: true, delta: consume, label, owner, rule_id: "base", scope: "facility", side: "consume" as const }] : []),
      ...(recover > 0 ? [{ applied: true, delta: recover, label, owner, rule_id: "dorm", scope: "dorm", side: "recover" as const }] : []),
    ],
  };
}

test("mood.v2 keeps jump limits, exact rate overrides and final mood local", () => {
  const backendPayload: MoodSimulateV2Response = {
    schema_version: 2,
    input_version: "v1:9",
    operators: ["砾", "夜莺", "菲亚梅塔"],
    rooms: ["trade_1", "dorm_1"],
    total_hours: 24,
    rate_ledgers: [
      rateLedger(1, 0, "work", 0),
      rateLedger(0, 3, "dorm_recover"),
      rateLedger(0, 0, "idle"),
      rateLedger(9.9, 0, "exact_point_only"),
      rateLedger(1, 0, "work_shift2"),
      rateLedger(1, 0, "dorm_or_wait"),
    ],
    tracks: [
      { op: 0, pieces: [[0, 12, 24, 12, 0], [12, 24, 24, 24, 1]], point_rate_overrides: [[24, 2]] },
      { op: 1, pieces: [[0, 12, 24, 24, 2], [12, 24, 12, 0, 4]], point_rate_overrides: [[0, 5]] },
    ],
    events: [{ seq: 1, time: 12, cycle: 0, shift: 1, kind: "entry", op: 2, target: "砾", room: 0 }],
    room_segments: [
      { start: 0, end: 12, cycle: 0, shift: 0, rooms: [[0, [0]]] },
      { start: 12, end: 24, cycle: 0, shift: 1, rooms: [[0, [1]], [1, [0]]] },
    ],
    idle_candidates: [],
    cycle_ends: [[[1, 0]]],
    effective_dorm_locks: ["0:0:夜莺"],
    warnings: [],
    elapsed_ms: 8,
  };

  const adapted = adaptMoodSimulateResponse(backendPayload);
  assert.equal(adapted.tracks[0], backendPayload.tracks[0]!.pieces);
  assert.equal(detailAtBackend(adapted, 0, "砾").items[0]?.owner, "砾");
  assert.equal(adapted.events[0]?.room, "trade_1");
  assert.equal(adapted.events[0]?.operator, "菲亚梅塔");
  const eps = 1e-6;

  // Before t=12 swap (t-ε): 砾 must approach pre-event moods_before=12, NOT 24!
  assert.ok(Math.abs(moodAtBackend(adapted, "砾", 12 - eps) - 12) < 1e-4);
  assert.equal(moodAtBackend(adapted, "砾", 6), 18);
  assert.equal(detailAtBackend(adapted, 12 - eps, "砾").consume, 1.0);
  assert.equal(detailAtBackend(adapted, 12 - eps, "砾").recover, 0);

  // At t=12 and t+ε: post-event right limit (`砾: 24, 夜莺: 12`) and new segment rates apply!
  assert.equal(pointAtBackend(adapted, 12).砾, 24);
  assert.equal(pointAtBackend(adapted, 12).夜莺, 12);
  assert.equal(detailAtBackend(adapted, 12, "砾").recover, 3.0);
  assert.equal(detailAtBackend(adapted, 12 + eps, "夜莺").consume, 1.0);

  // Strictly open-interval probes within <= 1e-12h of a breakpoint must read segment.rates, never point.rates!
  const subEps = 5e-13;
  const subEpsPayload: MoodSimulateV2Response = {
    ...backendPayload,
    tracks: [
      { ...backendPayload.tracks[0]!, point_rate_overrides: [[12, 3], [24, 2]] },
      backendPayload.tracks[1]!,
    ],
  };
  const subEpsAdapted = adaptMoodSimulateResponse(subEpsPayload);
  assert.equal(detailAtBackend(subEpsAdapted, 12 - subEps, "砾").consume, 1.0);
  assert.equal(detailAtBackend(subEpsAdapted, 12 - subEps, "砾").recover, 0);
  assert.equal(detailAtBackend(subEpsAdapted, 12, "砾").consume, 9.9);
  assert.equal(detailAtBackend(subEpsAdapted, 12 + subEps, "砾").consume, 0);
  assert.equal(detailAtBackend(subEpsAdapted, 12 + subEps, "砾").recover, 3.0);

  // At total_hours=24: final values and rates match endpoint snapshot.
  assert.equal(pointAtBackend(adapted, 24).夜莺, 0);
  assert.equal(detailAtBackend(adapted, 24, "夜莺").consume, 1.0);

  // Cursor dragging & operator switching via playback/view/detail stores run purely in memory (0 requests).
  const playback = new MoodPlaybackStore();
  const viewStore = new MoodViewStore(() => {});
  const detailStore = new MoodDetailStore();
  const originalFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error("unexpected network fetch during local playback");
  }) as typeof fetch;
  try {
    playback.subscribe(() => {
      const t = playback.getCursor();
      viewStore.setFrame(pointAtBackend(adapted, t), "砾");
      detailStore.set({ name: "砾", time: t, rate: detailAtBackend(adapted, t, "砾") });
    });
    for (const cursor of [0, 6, 12 - eps, 12, 12 + eps, 24]) {
      playback.setCursor(cursor);
    }
    assert.equal(networkCalls, 0);
    assert.equal(viewStore.getMood("夜莺"), 0);
    assert.equal(detailStore.getSnapshot()?.time, 24);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("local backend trajectory/detail lookup matches reference engine simulate/detailAt across t-ε, t, t+ε, total_hours", () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "砾" }).draft;
  draft = assignManualOperator({ draft, layout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 0, operator: "砾" }).draft;
  const settings = defaultMoodSettings();
  const simInput: MoodSimulationInput = { layout, operbox, draft, settings, fiammettaEnabled: false };
  const ref = simulate(simInput);

  const rooms = layout.rooms.map(room => room.id);
  const rate_ledgers: MoodRateLedgerV2[] = [];
  const ledgerAt = (t: number, name: string) => {
    const rate = detailAt(simInput, ref, t, name);
    return rate_ledgers.push({ c: rate.consume, r: rate.recover, n: rate.net, items: [] }) - 1;
  };
  const tracks: MoodSimulateV2Response["tracks"] = ref.names.map((name, op) => {
    const pieces: MoodTrackPieceV2[] = [];
    const overrides = new Map<number, number>();
    for (const [i, point] of ref.points.entries()) {
      const next = ref.points[i + 1];
      const t0 = point.time;
      overrides.set(t0, ledgerAt(t0, name));
      if (next && next.time > t0) {
        pieces.push([t0, next.time, point.moods[name] ?? 24, next.moods[name] ?? 24, ledgerAt((t0 + next.time) / 2, name)]);
      }
    }
    return { op, pieces, end_mood: pointAt(ref, ref.total)[name], point_rate_overrides: [...overrides] };
  });
  const wire: MoodSimulateV2Response = {
    schema_version: 2,
    input_version: "v1:parity",
    operators: ref.names,
    rooms,
    total_hours: ref.total,
    rate_ledgers,
    tracks,
    events: ref.events.map((ev, seq) => ({
      seq, time: ev.time, cycle: 0, shift: 0, kind: ev.kind,
      op: ev.operator ? ref.names.indexOf(ev.operator) : null,
      target: ev.target, room: ev.room ? rooms.indexOf(ev.room) : undefined, reason: ev.reason,
    })),
    room_segments: ref.segments.map(seg => ({
      ...seg,
      rooms: Object.entries(seg.rooms).map(([room, names]) => [rooms.indexOf(room), names.map(name => ref.names.indexOf(name))]),
    })),
    idle_candidates: [],
    cycle_ends: ref.cycleEnds.map(end => ref.names.flatMap((name, op) => {
      const mood = end[name];
      return mood === undefined || mood === 24 ? [] : [[op, mood]];
    })),
    effective_dorm_locks: [],
    warnings: ref.warnings,
    elapsed_ms: 1,
  };

  const adapted = adaptMoodSimulateResponse(wire);
  const eps = 1e-6;
  for (const probe of [0, 12 - eps, 12, 12 + eps, ref.total]) {
    const refMood = pointAt(ref, probe).砾!;
    const localMood = pointAtBackend(adapted, probe).砾!;
    assert.ok(Math.abs(refMood - localMood) < 1e-6, `mood mismatch at ${probe}: ${refMood} vs ${localMood}`);

    const refRate = detailAt(simInput, ref, probe, "砾");
    const localRate = detailAtBackend(adapted, probe, "砾");
    assert.equal(localRate.consume, refRate.consume, `consume mismatch at ${probe}`);
    assert.equal(localRate.recover, refRate.recover, `recover mismatch at ${probe}`);
    assert.equal(localRate.net, refRate.net, `net mismatch at ${probe}`);
  }
});

test("buildMoodSimulateRequest expands dorm_locks across cycles and carries input_version, fiammetta_rules, and idle_rules", () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
  draft = assignManualOperator({ draft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "夜莺" }).draft;
  draft = toggleDormOperatorLock(draft, layout, 0, "夜莺");
  const settings = defaultMoodSettings();
  settings.cycles = 2;
  settings.fiammetta[0] = { enabled: true, mode: "auto", wait: true };
  settings.idle["0:1:砾"] = { enabled: false, dorm: "dorm_1" };

  const req = buildMoodSimulateRequest({
    layout,
    operbox,
    draft,
    settings,
    fiammettaEnabled: true,
    inputVersion: "v1:42",
  });
  assert.equal(req.input_version, "v1:42");
  assert.deepEqual(req.dorm_locks, ["0:0:夜莺", "1:0:夜莺"]);
  assert.deepEqual(req.fiammetta_rules?.["0"], { enabled: true, mode: "auto", wait: true });
  assert.deepEqual(req.fiammetta_rules?.["1"], { enabled: false, mode: "specified", wait: false });
  assert.deepEqual(req.idle_rules?.["0:1:砾"], { enabled: false, dorm: "dorm_1" });
});

function makeMoodRes(input_version: string, total_hours: number): MoodSimulateV2Response {
  return {
    schema_version: 2,
    input_version,
    operators: ["砾"],
    rooms: [],
    total_hours,
    rate_ledgers: [{ c: 0, r: 0, n: 0, items: [] }],
    tracks: [{ op: 0, pieces: [[0, total_hours, 24, 12, 0]] }],
    events: [],
    room_segments: [{ start: 0, end: total_hours, cycle: 0, shift: 0, rooms: [] }],
    idle_candidates: [],
    cycle_ends: [[[0, 12]]],
    effective_dorm_locks: [],
    warnings: [],
    elapsed_ms: 2,
  };
}

test("scheduleMoodSimulationRequest debounces, aborts superseded runs, discards stale out-of-order responses, and blocks auth/offline", async () => {
  const draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
  const settings = defaultMoodSettings();
  const state = createMoodSimulationSchedulerState();

  const blockedReasons: string[] = [];
  let fired = 0;
  scheduleMoodSimulationRequest({
    state,
    authenticated: false,
    debounceMs: 10,
    buildPayload: (inputVersion) => buildMoodSimulateRequest({ layout, operbox, draft, settings, fiammettaEnabled: false, inputVersion }),
    runner: async () => { fired += 1; throw new Error("should not run"); },
    onStart: () => {},
    onResult: () => {},
    onBlocked: (reason) => blockedReasons.push(reason),
    onError: () => {},
  });
  scheduleMoodSimulationRequest({
    state,
    authenticated: true,
    isOffline: true,
    debounceMs: 10,
    buildPayload: (inputVersion) => buildMoodSimulateRequest({ layout, operbox, draft, settings, fiammettaEnabled: false, inputVersion }),
    runner: async () => { fired += 1; throw new Error("should not run"); },
    onStart: () => {},
    onResult: () => {},
    onBlocked: (reason) => blockedReasons.push(reason),
    onError: () => {},
  });
  assert.deepEqual(blockedReasons, ["auth", "offline"]);
  assert.equal(fired, 0);

  // Rapid updates within debounce window: only the second fires.
  const sentVersions: string[] = [];
  const signals: AbortSignal[] = [];
  const resolvers: Array<(res: MoodSimulateV2Response) => void> = [];
  const appliedVersions: string[] = [];

  const cleanup1 = scheduleMoodSimulationRequest({
    state,
    authenticated: true,
    debounceMs: 25,
    buildPayload: (inputVersion) => buildMoodSimulateRequest({ layout, operbox, draft, settings, fiammettaEnabled: false, inputVersion }),
    runner: (payload, opts) => {
      sentVersions.push(payload.input_version ?? "");
      if (opts?.signal) signals.push(opts.signal);
      return new Promise<MoodSimulateV2Response>((resolve) => resolvers.push(resolve));
    },
    onStart: () => {},
    onResult: (res) => appliedVersions.push(res.inputVersion),
    onBlocked: (reason) => blockedReasons.push(reason),
    onError: () => {},
  });
  // Superseded before debounce expires -> cleanup cancels timer cleanly.
  cleanup1();
  scheduleMoodSimulationRequest({
    state,
    authenticated: true,
    debounceMs: 15,
    buildPayload: (inputVersion) => buildMoodSimulateRequest({ layout, operbox, draft, settings, fiammettaEnabled: false, inputVersion }),
    runner: (payload, opts) => {
      sentVersions.push(payload.input_version ?? "");
      if (opts?.signal) signals.push(opts.signal);
      return new Promise<MoodSimulateV2Response>((resolve) => resolvers.push(resolve));
    },
    onStart: () => {},
    onResult: (res) => appliedVersions.push(res.inputVersion),
    onBlocked: (reason) => blockedReasons.push(reason),
    onError: () => {},
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sentVersions.length, 1);

  // Start newer run while older in-flight run hasn't resolved yet -> older signal aborted & stale resolution discarded.
  scheduleMoodSimulationRequest({
    state,
    authenticated: true,
    debounceMs: 15,
    buildPayload: (inputVersion) => buildMoodSimulateRequest({ layout, operbox, draft, settings, fiammettaEnabled: true, inputVersion }),
    runner: (payload, opts) => {
      sentVersions.push(payload.input_version ?? "");
      if (opts?.signal) signals.push(opts.signal);
      return new Promise<MoodSimulateV2Response>((resolve) => resolvers.push(resolve));
    },
    onStart: () => {},
    onResult: (res) => appliedVersions.push(res.inputVersion),
    onBlocked: (reason) => blockedReasons.push(reason),
    onError: () => {},
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sentVersions.length, 2);
  assert.equal(signals[0]!.aborted, true);
  assert.equal(signals[1]!.aborted, false);


  // Resolve newer run first, then resolve older stale run out-of-order.
  resolvers[1]!(makeMoodRes(sentVersions[1]!, 24));
  resolvers[0]!(makeMoodRes(sentVersions[0]!, 48));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(appliedVersions, [sentVersions[1]!]);
});

test("0:1:阿米娅 witness lock survives reconcile and expands identically for manual evaluate and mood simulate", () => {
  let draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
  draft = assignManualOperator({ draft, layout, shiftIndex: 1, roomId: "dorm_1", slotIndex: 0, operator: "阿米娅" }).draft;
  draft = { ...draft, dormLocks: ["0:1:阿米娅"] };
  draft = reconcileManualScheduleDraft(draft, layout, operbox);
  assert.deepEqual(draft.dormLocks, ["0:1:阿米娅"]);

  const evalReq = buildManualEvaluateRequest({ draft, layout, operbox, mode: "schedule", cycles: 2 });
  assert.deepEqual(evalReq.dorm_locks, ["0:1:阿米娅"]);

  const moodReq = buildMoodSimulateRequest({
    layout,
    operbox,
    draft,
    settings: { ...defaultMoodSettings(), cycles: 2 },
    fiammettaEnabled: false,
    inputVersion: "v1:witness",
  });
  assert.deepEqual(moodReq.dorm_locks, ["0:1:阿米娅"]);
});

test("evaluationKey binds startTime, detects cross-schedule staleness even when localStorage failed, and builds export requests consistently", async () => {
  const draft08 = createManualScheduleDraft([12, 12], "08:00", "period");
  const draft09 = createManualScheduleDraft([12, 12], "09:00", "period");
  const key08 = buildManualEvaluationKey({ layout, draft: draft08, operbox, mode: "schedule" });
  const key09 = buildManualEvaluationKey({ layout, draft: draft09, operbox, mode: "schedule" });
  assert.notEqual(key08, key09);

  const response = makeBackendResponse("schedule");
  const result08 = await assembleNativeManualPlanResult({
    draft: draft08,
    layout,
    operbox,
    evaluationKey: key08,
    evaluator: async () => response,
  });

  // After page remount without localStorage, evaluatedKey is "" — result.evaluationKey must still catch staleness on 09:00 or schedule B.
  assert.equal(isManualResultOutdated(result08, "", key08), false);
  assert.equal(isManualResultOutdated(result08, "", key09), true);
  // Missing evaluationKey on a foreign/legacy result must be treated as outdated, never fresh.
  assert.equal(isManualResultOutdated({ ...result08, evaluationKey: undefined }, "", key08), true);

  // Fresh result export carries result.schedule shifts & strict_operator_order=true.
  const freshReq = buildManualExportRequest({
    result: result08,
    resultOutdated: false,
    draft: draft08,
    layout,
    targetFormat: "maa",
    options: { strict_operator_order: true, allow_replacement_sort: false },
  });
  assert.equal(freshReq.shifts[0]?.periods?.[0]?.[0], "08:00");
  assert.equal(freshReq.options?.strict_operator_order, true);

  // When outdated (startTime changed to 09:00), export falls back to current 09:00 draft instead of stale 08:00 result.schedule.
  const outdatedReq = buildManualExportRequest({
    result: result08,
    resultOutdated: true,
    draft: draft09,
    layout,
    targetFormat: "maa",
    options: { strict_operator_order: false, allow_replacement_sort: false },
  });
  assert.equal(outdatedReq.start_time, "09:00");
  assert.equal(outdatedReq.options?.strict_operator_order, false);
});

test("training room trainee-only schedule model never promotes trainee into training_assist", () => {
  const base = makeBackendResponse("schedule").schedule;
  const imported = createManualScheduleDraftFromScheduleModel({
    layout,
    schedule: {
      ...base,
      shifts: [
        {
          ...base.shifts[0]!,
          events: {},
          rooms: [{ room_id: "training_room", facility: "training_room", level: 3, slots: [{ operator: "银灰" }, { operator: null }] }],
        },
        {
          ...base.shifts[1]!,
          events: { training_assist: "杜宾" },
          rooms: [{ room_id: "training_room", facility: "training_room", level: 3, slots: [{ operator: "银灰" }, { operator: "杜宾" }] }],
        },
      ],
    },
    fiammettaEnabled: false,
  });
  const evalReq = buildManualEvaluateRequest({ draft: imported, layout, operbox, mode: "schedule" });
  assert.equal(evalReq.shifts[0]!.training_assist, undefined);
  assert.equal(evalReq.shifts[1]!.training_assist, "杜宾");

  const moodReq = buildMoodSimulateRequest({
    layout,
    operbox,
    draft: imported,
    settings: defaultMoodSettings(),
    fiammettaEnabled: false,
    inputVersion: "v1:train",
  });
  assert.equal(moodReq.shifts[0]!.training_assist, undefined);
  assert.equal(moodReq.shifts[1]!.training_assist, "杜宾");
});

test("mood scheduler surfaces invalid input_version and separates network errors from online 500", async () => {
  // 1. Invalid/empty/missing input_version must invoke onError (not stall in pending).
  const state = createMoodSimulationSchedulerState();
  const errors: string[] = [];
  let resultCount = 0;
  const draft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
  const settings = defaultMoodSettings();

  for (const badVersion of ["", "v1:wrong"]) {
    scheduleMoodSimulationRequest({
      state,
      authenticated: true,
      debounceMs: 5,
      buildPayload: (inputVersion) => buildMoodSimulateRequest({ layout, operbox, draft, settings, fiammettaEnabled: false, inputVersion }),
      runner: async () => makeMoodRes(badVersion, 24),
      onStart: () => {},
      onResult: () => { resultCount += 1; },
      onBlocked: () => {},
      onError: (cause) => errors.push(cause instanceof Error ? cause.message : String(cause)),
    });
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(resultCount, 0);
  assert.equal(errors.length, 2);

  // 2. Online HTTP 500 AIC-SYS-5000 triggers onError (not offline blocked); real fetch network failure sets isNetworkError=true.
  const blocked: string[] = [];
  const serverErrors: string[] = [];
  scheduleMoodSimulationRequest({
    state,
    authenticated: true,
    debounceMs: 5,
    buildPayload: (inputVersion) => buildMoodSimulateRequest({ layout, operbox, draft, settings, fiammettaEnabled: false, inputVersion }),
    runner: async () => {
      throw new ApiClientError({ code: "AIC-SYS-5000", message: "后端计算失败", retryable: true });
    },
    onStart: () => {},
    onResult: () => {},
    onBlocked: (reason) => blocked.push(reason),
    onError: (cause) => serverErrors.push(cause instanceof Error ? cause.message : String(cause)),
    isOfflineError: (cause) => cause instanceof ApiClientError && cause.isNetworkError === true,
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(blocked, []);
  assert.deepEqual(serverErrors, ["后端计算失败"]);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new TypeError("Failed to fetch"); }) as typeof fetch;
  try {
    await assert.rejects(
      () => evaluateManualSchedule(buildManualEvaluateRequest({ draft, layout, operbox, mode: "schedule" })),
      (err: unknown) => err instanceof ApiClientError && err.code === "AIC-SYS-5000" && err.isNetworkError === true,
    );
  } finally {
    globalThis.fetch = origFetch;
  }

});

test("mood.v2 summaries include gaps, final jumps, and left-limit bottlenecks", () => {
  const wire: MoodSimulateV2Response = {
    ...makeMoodRes("v1:summary", 12),
    operators: ["砾", "夜莺", "菲亚梅塔", "阿米娅"],
    tracks: [
      { op: 0, pieces: [[0, 6, 24, 0, 0], [6, 8, 12, 12, 0]], end_mood: 18 },
      { op: 1, pieces: [[6, 8, 0, 0, 0], [8, 10, 0, 0, 0]], end_mood: 12 },
      { op: 2, pieces: [], end_mood: 0 },
    ],
    room_segments: [
      { start: 0, end: 4, cycle: 0, shift: 0, rooms: [] },
      { start: 4, end: 12, cycle: 0, shift: 0, rooms: [] },
    ],
    cycle_ends: [[[0, 18], [1, 12]], [[1, 12]]],
  };
  const sim = adaptMoodSimulateResponse(wire);
  assert.equal(moodAtBackend(sim, "夜莺", 6 - 1e-6), 24);
  assert.equal(moodAtBackend(sim, "夜莺", 6), 0);
  assert.equal(moodAtBackend(sim, "夜莺", 10), 24);
  assert.equal(moodAtBackend(sim, "夜莺", 12), 12);
  assert.equal(moodAtBackend(sim, "菲亚梅塔", 12), 0);
  assert.deepEqual(findBottleneckFromV2(sim), { time: 6, operators: ["砾", "夜莺"] });
  assert.deepEqual(moodSummaryFromV2(sim, "夜莺"), {
    min: 0, max: 24, minTime: 6, maxTime: 0, red: [[6, 10]], end: 12,
  });
  assert.deepEqual(chartSeriesFromV2(sim, "夜莺").filter(point => [6, 10, 12].includes(point.time)), [
    { time: 6, mood: 24 }, { time: 6, mood: 0 },
    { time: 10, mood: 0 }, { time: 10, mood: 24 },
    { time: 12, mood: 24 }, { time: 12, mood: 12 },
  ]);
  assert.ok(chartSeriesFromV2(sim, "夜莺").length <= 300);
  assert.deepEqual(shiftMoodSummariesFromV2(sim, "砾"), [
    { start: 0, end: 12, cycle: 0, shift: 0, rooms: {}, min: 0, meanNet: 2 },
  ]);
  assert.equal(isCycleStableFromV2(sim), false);
  assert.equal(isCycleStableFromV2(adaptMoodSimulateResponse({ ...wire, cycle_ends: [[], []] })), true);
});

test("mood.v2 chart retains every knot of a long trajectory, including both limits at exhaustion", () => {
  const total = 309;
  const pieces = Array.from({ length: total }, (_, start): MoodSimulateV2Response["tracks"][number]["pieces"][number] => (
    [start, start + 1, 24, start === 23 ? 0 : 24, 0]
  ));
  const sim = adaptMoodSimulateResponse({
    ...makeMoodRes("long-track", total),
    operators: ["夜莺"],
    tracks: [{ op: 0, pieces }],
  });
  const series = chartSeriesFromV2(sim, "夜莺");

  assert.equal(Math.min(...series.map(point => point.mood)), 0);
  assert.deepEqual(series, Array.from({ length: total + 1 }, (_, time) => (
    time === 24 ? [{ time, mood: 0 }, { time, mood: 24 }] : [{ time, mood: 24 }]
  )).flat());
});

test("mood.v2 view sorts track pieces, rate overrides, and room segments without mutating the response", () => {
  const wire: MoodSimulateV2Response = {
    ...makeMoodRes("unsorted-track", 2),
    operators: ["夜莺"],
    rate_ledgers: [{ c: 0, r: 0, n: 0, items: [] }, { c: 2, r: 0, n: -2, items: [] }],
    tracks: [{ op: 0, pieces: [[1, 2, 20, 18, 0], [0, 1, 24, 22, 0]], point_rate_overrides: [[2, 0], [0.5, 1]] }],
    room_segments: [
      { start: 1, end: 2, cycle: 0, shift: 1, rooms: [] },
      { start: 0, end: 1, cycle: 0, shift: 0, rooms: [] },
    ],
  };
  const before = structuredClone(wire);
  const sim = adaptMoodSimulateResponse(wire);
  assert.equal(moodAtBackend(sim, "夜莺", 0.5), 23);
  assert.equal(detailAtBackend(sim, 0.5, "夜莺").net, -2);
  assert.deepEqual(sim.segments.map(({ start }) => start), [0, 1]);
  assert.deepEqual(wire, before);
});

test("legacy shift summaries aggregate segments and handle empty points", () => {
  // 4. shiftMoodSummaries aggregates multi-segment shifts and presentation guards empty points.
  const splitShiftResult: MoodSimulationResult = {
    revision: "1",
    names: ["砾"],
    total: 12,
    points: [
      { time: 0, moods: { 砾: 24 } },
      { time: 6, moods: { 砾: 0 } },
      { time: 12, moods: { 砾: 0 } },
    ],
    series: [],
    segments: [
      { start: 0, end: 6, cycle: 0, shift: 0, rooms: { trade_1: ["砾"] } },
      { start: 6, end: 12, cycle: 0, shift: 0, rooms: { trade_1: ["砾"] } },
    ],
    events: [],
    idleCandidates: [],
    warnings: [],
    cycleEnds: [{ 砾: 0 }],
  };
  const shiftStats = shiftMoodSummaries(splitShiftResult, "砾");
  assert.equal(shiftStats.length, 1);
  assert.equal(shiftStats[0]!.cycle, 0);
  assert.equal(shiftStats[0]!.shift, 0);
  assert.equal(shiftStats[0]!.min, 0);
  assert.equal(shiftStats[0]!.meanNet, 2);

  const emptyResult: MoodSimulationResult = {
    revision: "1",
    names: ["砾"],
    total: 0,
    points: [],
    series: [],
    segments: [],
    events: [],
    idleCandidates: [],
    warnings: [],
    cycleEnds: [],
  };
  assert.deepEqual(presentationPointAt(emptyResult, 0), { 砾: 24 });
  assert.deepEqual(moodSummary(emptyResult, "砾"), { min: 24, max: 24, minTime: 0, maxTime: 0, red: [], end: 24 });
});

test("isManualResultOutdated catches non-empty local/result key mismatches, canonical evaluationKey survives draft reload, and viewable local content aligns with cachedEvaluation", async () => {
  // 1. Non-empty local evaluatedKey === currentEvaluationKey must NOT mask resultA.evaluationKey === keyA !== keyB.
  let draftA = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
  draftA = assignManualOperator({ draft: draftA, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "夜莺" }).draft;
  draftA = toggleDormOperatorLock(draftA, layout, 0, "夜莺");
  const draftB = assignManualOperator({ draft: draftA, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "但书" }).draft;

  const keyA = buildManualEvaluationKey({ layout, draft: draftA, operbox, mode: "schedule" });
  const keyB = buildManualEvaluationKey({ layout, draft: draftB, operbox, mode: "schedule" });
  assert.notEqual(keyA, keyB);

  const resultA = await assembleNativeManualPlanResult({
    draft: draftA,
    layout,
    operbox,
    evaluationKey: keyA,
    evaluator: async () => makeBackendResponse("schedule"),
  });
  assert.equal(isManualResultOutdated(resultA, keyB, keyB), true);
  assert.equal(isManualResultOutdated(resultA, keyB, keyA), true);
  assert.equal(isManualResultOutdated(resultA, keyA, keyA), false);

  // 2. Canonical buildManualEvaluationKey must be invariant to property insertion order after persist -> load -> reconcile.
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
  persistManualScheduleDraft(storage, draftA);
  const reloadedDraftA = reconcileManualScheduleDraft(loadManualScheduleDraft(storage)!, layout, operbox);
  const reloadedKeyA = buildManualEvaluationKey({ layout, draft: reloadedDraftA, operbox, mode: "schedule" });
  assert.equal(reloadedKeyA, keyA);
  assert.equal(manualScheduleDraftContentEqual(draftA, reloadedDraftA), true);

  // 3. Stale evaluation guard rejects late responses after draft edits or context switches.
  const guard = createManualEvaluationGuard();
  const req1 = beginManualEvaluation(guard);
  assert.equal(canCommitManualEvaluation(guard, req1), true);
  invalidateManualEvaluation(guard);
  assert.equal(canCommitManualEvaluation(guard, req1), false);
  const req2 = beginManualEvaluation(guard);
  invalidateManualEvaluation(guard, { bumpContextRevision: true });
  assert.equal(canCommitManualEvaluation(guard, req2), false);

  // 4. hasViewableLocalManualContent returns true when only cachedEvaluation exists (no draft in storage).
  store.clear();
  assert.equal(hasViewableLocalManualContent(storage), false);
  persistManualEvaluationCache(storage, resultA);
  assert.equal(hasViewableLocalManualContent(storage), true);
});

test("ManualScheduleRoute & ManualSchedulePage isolate poster copies from personal storage/layout, block late responses, and gate authPending buttons", async () => {
  const messages = await loadMessages("zh-CN");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const tempDir = await mkdtemp(path.join(root, ".manual-ui-test-"));
  const originalWindow = globalThis.window;
  const originalLocalStorage = globalThis.localStorage;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const entry = path.join(tempDir, "bundle.mjs");
    await build({
      stdin: {
        contents: `
          export { ManualScheduleRoute } from ${JSON.stringify(path.join(root, "src/components/workbench/ManualScheduleRoute.tsx"))};
          export { ManualSchedulePage } from ${JSON.stringify(path.join(root, "src/components/pages/ManualSchedulePage.tsx"))};
          export { default as MoodSimulationPanel } from ${JSON.stringify(path.join(root, "src/components/manual-mood/MoodSimulationPanel.tsx"))};
          export { WorkbenchContext } from ${JSON.stringify(path.join(root, "src/workbench-context.tsx"))};
        `,
        resolveDir: root,
        loader: "ts",
      },
      outfile: entry,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      jsx: "automatic",
      plugins: [
        {
          name: "manual-ui-test-stubs",
          setup(builder) {
            builder.onResolve({ filter: /^react$/, namespace: "stub" }, (args) => ({ path: args.path, external: true }));
            builder.onResolve({ filter: /^@\/(.*)$/ }, (args) => {
              const sub = args.path.slice(2);
              if (
                sub === "manual-schedule"
                || sub === "manual-schedule-config"
                || sub === "manual-plan-result"
                || sub === "manual-evaluation-cache"
                || sub === "mood-view-store"
                || sub === "workbench-context"
                || sub === "schedule-poster-document"
                || sub === "schedule-poster-dorm"
                || sub === "schedule-poster-operators"
                || sub === "schedule-poster-storage"
                || sub === "api"
                || sub === "maa-import-export"
                || sub === "mower-plan"
                || sub === "recycling-room"
                || sub === "schedule"
                || sub === "schedule-presentation"
                || sub === "agent-page-context"
                || sub === "agent-page-context-shared"
                || sub === "building-rooms"
                || sub === "mood-simulation/playback"
                || sub === "mood-simulation/presentation"
                || sub === "mood-simulation/settings"
                || sub === "mood-simulation/types"
                || sub === "manual-dorm-locks"
                || sub === "components/manual-mood/MoodSimulationPanel"
                || sub === "components/pages/ManualSchedulePage"
              ) {
                const candidate = (
                  sub === "components/manual-mood/MoodSimulationPanel"
                  || sub === "components/pages/ManualSchedulePage"
                  || sub === "workbench-context"
                )
                  ? path.join(root, "src", `${sub}.tsx`)
                  : path.join(root, "src", `${sub}.ts`);
                return { path: candidate };
              }
              return { path: args.path, namespace: "stub" };
            });
            builder.onResolve({ filter: /^(lucide-react|recharts|motion\/react)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
            builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
              if (args.path === "@/i18n/features-client") {
                return {
                  contents: `
                    import { lazy } from "react";
                    export const lazyWithMessages = (loader) => lazy(loader);
                  `,
                };
              }
              if (args.path === "@/i18n/game-data-client") {
                return { contents: `export const useGameCatalog = () => ({ operators: {}, buildingSkills: {}, rooms: {} });` };
              }
              if (args.path === "@/i18n/game-data") {
                return {
                  contents: `
                    export const localizedOperatorName = (name) => name;
                    export const localizedRoomTitle = (title) => title;
                    export const localizedBuildingSkill = (_id, _locale, fallback) => fallback;
                  `,
                };
              }
              if (args.path === "@/operatorPortraits") {
                return {
                  contents: `
                    export const BUILDING_SKILL_CATALOG = {};
                    export const OPERATOR_CATALOG = [];
                    export const operatorPortraitFor = () => null;
                    export const operatorPresentationFor = () => ({ portrait: null, operator: null });
                  `,
                };
              }
              if (args.path === "@/hooks/use-mobile") {
                return { contents: `export const useIsMobile = () => false;` };
              }
              if (args.path === "@/download") {
                return { contents: `export const downloadJson = () => {};` };
              }
              if (args.path === "@/navigation") {
                return { contents: `export const useSearchParams = () => new URLSearchParams(globalThis.window?.location?.search ?? "");` };
              }
              return {
                contents: `
                  import { createElement } from "react";
                  const passthrough = ({ children, ...props }) => createElement("div", props, typeof children === "function" ? null : (children ?? null));
                  export default passthrough;
                  export const Button = ({ children, ...props }) => createElement("button", props, children ?? null);
                  export const Input = (props) => createElement("input", props);
                  export const Label = ({ children, ...props }) => createElement("label", props, children ?? null);
                  export const Switch = (props) => createElement("input", { type: "checkbox", ...props });
                  export const Skeleton = () => null;
                  export const SkeletonSuspense = ({ children }) => createElement("div", null, children ?? null);
                  export const ScrollArea = passthrough;
                  export const TooltipProvider = ({ children }) => createElement("div", null, children ?? null);
                  export const Dialog = ({ open, children }) => open ? createElement("div", null, children ?? null) : null;
                  export const DialogBody = passthrough;
                  export const DialogContent = passthrough;
                  export const DialogDescription = passthrough;
                  export const DialogFooter = passthrough;
                  export const DialogHeader = passthrough;
                  export const DialogTitle = passthrough;
                  export const Accordion = passthrough;
                  export const AccordionItem = passthrough;
                  export const AccordionPanel = passthrough;
                  export const AccordionTrigger = passthrough;
                  export const Combobox = passthrough;
                  export const ComboboxContent = passthrough;
                  export const ComboboxEmpty = passthrough;
                  export const ComboboxInput = (props) => createElement("input", props);
                  export const ComboboxItem = passthrough;
                  export const ComboboxList = passthrough;
                  export const Tabs = passthrough;
                  export const TabsList = passthrough;
                  export const TabsTrigger = ({ children, ...props }) => createElement("button", props, children ?? null);
                  export const ChartContainer = passthrough;
                  export const ChartLegend = () => null;
                  export const ChartLegendContent = () => null;
                  export const ChartTooltip = () => null;
                  export const ChartTooltipContent = () => null;
                  export const CartesianGrid = () => null;
                  export const Line = () => null;
                  export const LineChart = passthrough;
                  export const ReferenceArea = () => null;
                  export const ReferenceLine = () => null;
                  export const XAxis = () => null;
                  export const YAxis = () => null;
                  export const OperatorSlot = () => null;
                  export const ScheduleBoard = ({ toolbarNoticeSlot }) => createElement("div", { "data-schedule-board": "true" }, toolbarNoticeSlot ?? null);
                  export const ShiftTabs = () => null;
                  export const FiammettaTargetChip = () => null;
                  export const DroneTargetPicker = () => null;
                  export const FileUploadDialog = ({ trigger }) => trigger ?? null;
                  export const ManualProductionSummary = ({ result }) => createElement("div", { "data-manual-summary-mode": result?.mode ?? "none" });
                  export const PlanSupportSummary = () => null;
                  export const ManualScheduleRoomActions = () => null;
                  export const OperatorRarityFilter = () => null;
                  export const OperatorSearch = () => null;
                  export const Pagination = () => null;
                  export const SkillFilterRow = passthrough;
                  export const SkillRoomTagBar = () => null;
                  export const SkillTagBar = () => null;
                  export const MaaImportDialog = () => null;
                  export const Pause = () => null;
                  export const Play = () => null;
                  export const RotateCcw = () => null;
                  export const ArrowLeft = () => null;
                  export const Download = () => null;
                  export const Ellipsis = () => null;
                  export const Lock = () => null;
                  export const LockOpen = () => null;
                  export const Search = () => null;
                  export const Settings2 = () => null;
                  export const Sparkles = () => null;
                  export const Trash2 = () => null;
                  export const Upload = () => null;
                  export const X = () => null;
                `,
              };
            });
          },
        },
      ],
    });

    const { ManualScheduleRoute, ManualSchedulePage, WorkbenchContext } = await import(pathToFileURL(entry).href);

    const lsStore = new Map<string, string>();
    const ssStore = new Map<string, string>();
    const makeStorage = (map: Map<string, string>) => ({
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, String(value)); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => { map.clear(); },
    });
    const localStorageMock = makeStorage(lsStore);
    const sessionStorageMock = makeStorage(ssStore);
    (globalThis as Record<string, unknown>).localStorage = localStorageMock;
    (globalThis as Record<string, unknown>).window = {
      location: { search: "", href: "http://localhost/manual" },
      localStorage: localStorageMock,
      sessionStorage: sessionStorageMock,
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
      matchMedia: () => ({ matches: false }),
    };

    const personalLayout: BaseBlueprint = {
      ...layout,
      template: "243",
      rooms: [
        ...layout.rooms,
        { id: "trade_2", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      ],
    };
    const posterLayoutB: BaseBlueprint = {
      ...layout,
      template: "153",
      rooms: layout.rooms.filter((r) => r.id !== "trade_2"),
    };

    let personalDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), personalLayout, operbox);
    personalDraft = assignManualOperator({ draft: personalDraft, layout: personalLayout, shiftIndex: 0, roomId: "trade_2", slotIndex: 0, operator: "但书" }).draft;
    persistManualScheduleDraft(localStorageMock, personalDraft);
    const personalDraftRawBefore = lsStore.get(MANUAL_SCHEDULE_STORAGE_KEY)!;
    const personalPosterRawBefore = JSON.stringify(createPosterDocument(personalLayout, personalDraft, operbox));
    const personalMoodRawBefore = JSON.stringify({
      signature: JSON.stringify(personalDraft.shifts.map((s) => s.rooms)),
      settings: { ...defaultMoodSettings(), cycles: 3 },
    });
    lsStore.set(POSTER_STORAGE_KEY, personalPosterRawBefore);
    lsStore.set(MOOD_STORAGE_KEY, personalMoodRawBefore);

    let posterDraftB = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), posterLayoutB, operbox);
    posterDraftB = assignManualOperator({ draft: posterDraftB, layout: posterLayoutB, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "巫恋" }).draft;
    const posterDocB = createPosterDocument(posterLayoutB, posterDraftB, operbox);
    const posterDocC = createPosterDocument(posterLayoutB, assignManualOperator({ draft: posterDraftB, layout: posterLayoutB, shiftIndex: 1, roomId: "trade_1", slotIndex: 0, operator: "砾" }).draft, operbox);
    posterDocC.meta.title = "Copy C";

    let importedLayoutCalls = 0;
    let shiftDurationsCalls = 0;
    let shiftStartTimeCalls = 0;
    let scheduleModeCalls = 0;
    let fiammettaCalls = 0;
    let draftChangeCalls = 0;
    let evalCallCount = 0;
    const pendingResolvers: Array<(res: Awaited<ReturnType<typeof assembleNativeManualPlanResult>>) => void> = [];

    const makeWorkbenchValue = (overrides: Record<string, unknown> = {}) => ({
      inventory: { identityKey: "u1", pending: false },
      healthOperators: [],
      calculator: {},
      training: {},
      trainingPlanner: { operbox, operators: [], identityKey: "u1" },
      mastery: {},
      recruitment: {},
      account: { authenticated: true, pending: false },
      settings: { value: {}, onChange: () => {} },
      skland: null,
      agent: { onPageContextChange: () => {} },
      manual: {
        layout: personalLayout,
        operbox,
        personalOperbox: operbox,
        authenticated: true,
        authPending: false,
        sourceName: "Personal Box",
        shiftDurations: [12, 12],
        shiftStartTime: "08:00",
        scheduleMode: "sequential",
        fiammettaEnabled: false,
        initialDraft: null,
        restorationReady: true,
        onInitialDraftConsumed: () => {},
        result: null,
        evaluationPending: false,
        onEvaluate: () => {
          evalCallCount += 1;
          return new Promise((resolve) => { pendingResolvers.push(resolve); });
        },
        onPaperEvaluate: () => {
          evalCallCount += 1;
          return new Promise((resolve) => { pendingResolvers.push(resolve); });
        },
        onRestoreEvaluation: () => {},
        onOpenCalculator: () => {},
        onShiftDurationsChange: () => { shiftDurationsCalls += 1; },
        onShiftStartTimeChange: () => { shiftStartTimeCalls += 1; },
        onScheduleModeChange: () => { scheduleModeCalls += 1; },
        onImportedLayoutChange: () => { importedLayoutCalls += 1; },
        onFiammettaEnabledChange: () => { fiammettaCalls += 1; },
        onOpenSetup: () => {},
        onDraftChange: () => { draftChangeCalls += 1; },
        strictMaaOperatorOrder: false,
        allowReplacementOperatorSort: false,
        ...overrides,
      },
    });

    // Open poster B via sessionStorage handoff in ManualScheduleRoute.
    ssStore.set(`${POSTER_HANDOFF_KEY}.manual`, JSON.stringify(posterDocB));
    let routeRenderer!: ReturnType<typeof create>;
    await act(async () => {
      routeRenderer = create(
        React.createElement(
          IntlProvider,
          {
            locale: "zh-CN",
            messages,
            timeZone: "Asia/Shanghai",
            children: React.createElement(
              WorkbenchContext.Provider,
              { value: makeWorkbenchValue() as never },
              React.createElement(ManualScheduleRoute),
            ),
          },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    // Personal layout, settings, draft storage, poster storage, and mood settings storage must ALL remain untouched!
    assert.equal(importedLayoutCalls, 0);
    assert.equal(shiftDurationsCalls, 0);
    assert.equal(shiftStartTimeCalls, 0);
    assert.equal(scheduleModeCalls, 0);
    assert.equal(fiammettaCalls, 0);
    assert.equal(draftChangeCalls, 0);
    assert.equal(lsStore.get(MANUAL_SCHEDULE_STORAGE_KEY), personalDraftRawBefore);
    assert.equal(lsStore.get(POSTER_STORAGE_KEY), personalPosterRawBefore);
    assert.equal(lsStore.get(MOOD_STORAGE_KEY), personalMoodRawBefore);

    // Trigger evaluation on poster B, then switch to poster C before poster B resolves.
    const pageInstance = routeRenderer.root.findByType(ManualSchedulePage);
    await act(async () => {
      const calcBtn = routeRenderer.root.findAllByType("button").find((btn) => btn.children.some((c) => String(c).includes("根据排班计算")));
      assert.ok(calcBtn);
      calcBtn.props.onClick();
      await Promise.resolve();
    });
    assert.equal(evalCallCount, 1);

    await act(async () => {
      pageInstance.props.onImportPoster(posterDocC);
      await new Promise((r) => setTimeout(r, 20));
    });
    const lateResultB = await assembleNativeManualPlanResult({
      draft: posterDraftB,
      layout: posterLayoutB,
      operbox,
      evaluationKey: "poster-b-key",
      evaluator: async () => makeBackendResponse("schedule"),
    });
    await act(async () => {
      pendingResolvers[0]!(lateResultB);
      await Promise.resolve();
    });
    // Late response from poster B must NOT populate poster C's summary!
    const summaryEl = routeRenderer.root.find((node) => node.props["data-manual-summary-mode"] !== undefined);
    assert.equal(summaryEl.props["data-manual-summary-mode"], "none");

    await act(async () => {
      routeRenderer.unmount();
    });

    // Returning to personal draft with personalLayout restores trade_2 assignment intact.
    let personalRenderer!: ReturnType<typeof create>;
    const personalCapture: { draft: ReturnType<typeof createManualScheduleDraft> | null } = { draft: null };
    await act(async () => {
      personalRenderer = create(
        React.createElement(
          IntlProvider,
          {
            locale: "zh-CN",
            messages,
            timeZone: "Asia/Shanghai",
            children: React.createElement(ManualSchedulePage as React.ComponentType<Record<string, unknown>>, {
              ...(makeWorkbenchValue().manual as Record<string, unknown>),
              onDraftChange: (d: ReturnType<typeof createManualScheduleDraft>) => { personalCapture.draft = d; },
            }),
          },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(personalCapture.draft?.shifts[0]?.rooms.trade_2?.operators[0], "但书");
    assert.equal(lsStore.get(POSTER_STORAGE_KEY), personalPosterRawBefore);
    assert.equal(lsStore.get(MOOD_STORAGE_KEY), personalMoodRawBefore);
    await act(async () => {
      personalRenderer.unmount();
    });

    // authPending=true / authenticated=undefined disables both calculate buttons and blocks POST submission,
    // including the PosterWorkbench recalculate button.
    let authPendingEvalCount = 0;
    let authPendingRenderer!: ReturnType<typeof create>;
    await act(async () => {
      authPendingRenderer = create(
        React.createElement(
          IntlProvider,
          {
            locale: "zh-CN",
            messages,
            timeZone: "Asia/Shanghai",
            children: React.createElement(ManualSchedulePage as React.ComponentType<Record<string, unknown>>, {
              ...(makeWorkbenchValue({
                authenticated: undefined,
                authPending: true,
                initialPosterDocument: posterDocB,
                onEvaluate: async () => { authPendingEvalCount += 1; },
                onPaperEvaluate: async () => { authPendingEvalCount += 1; },
              }).manual as Record<string, unknown>),
            }),
          },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    const scheduleBtns = authPendingRenderer.root.findAllByType("button").filter((btn) =>
      btn.children.some((c) => String(c).includes("根据排班计算") || String(c).includes("根据效率计算")),
    );
    assert.equal(scheduleBtns.length, 4); // desktop + mobile pairs
    for (const btn of scheduleBtns) {
      assert.equal(btn.props.disabled, true);
    }
    const posterWorkbenchNodes = authPendingRenderer.root.findAll((node) =>
      typeof node.props.onCalculate === "function" && node.props.pending !== undefined,
    );
    assert.ok(posterWorkbenchNodes.length >= 1);
    assert.equal(posterWorkbenchNodes[0]!.props.pending, true);
    await act(async () => {
      scheduleBtns[0]!.props.onClick();
      scheduleBtns[1]!.props.onClick();
      await posterWorkbenchNodes[0]!.props.onCalculate("native");
      await Promise.resolve();
    });
    assert.equal(authPendingEvalCount, 0);
    await act(async () => {
      authPendingRenderer.unmount();
    });

    // High #2: ?code= unmount aborts in-flight fetch and blocks late onPosterWorkingBoxChange / onPosterWorkingLayoutChange writes.
    const originalFetch = globalThis.fetch;
    const prevSearch = (globalThis.window as { location: { search: string } }).location.search;
    (globalThis.window as { location: { search: string } }).location.search = "?code=abcdef123456";
    const workingBoxCalls: Array<unknown> = [];
    const workingLayoutCalls: Array<unknown> = [];
    let capturedAbortSignal: AbortSignal | undefined;
    let resolveLateCodeFetch!: (value: Response) => void;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      capturedAbortSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveLateCodeFetch = resolve;
      });
    }) as typeof fetch;
    try {
      let codeRouteRenderer!: ReturnType<typeof create>;
      await act(async () => {
        codeRouteRenderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(
                WorkbenchContext.Provider,
                {
                  value: makeWorkbenchValue({
                    onPosterWorkingBoxChange: (next: unknown) => { workingBoxCalls.push(next); },
                    onPosterWorkingLayoutChange: (next: unknown) => { workingLayoutCalls.push(next); },
                  }) as never,
                },
                React.createElement(ManualScheduleRoute),
              ),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.ok(capturedAbortSignal);
      assert.equal(capturedAbortSignal.aborted, false);

      // Unmount before ?code= request resolves.
      await act(async () => {
        codeRouteRenderer.unmount();
      });
      assert.equal(capturedAbortSignal.aborted, true);
      const boxCallsAtUnmount = workingBoxCalls.length;
      const layoutCallsAtUnmount = workingLayoutCalls.length;
      assert.equal(workingBoxCalls.at(-1), null);
      assert.equal(workingLayoutCalls.at(-1), null);

      // Even if a late response resolves ignoring AbortSignal, route must NOT write box/layout back!
      await act(async () => {
        resolveLateCodeFetch({
          ok: true,
          json: async () => ({ document: posterDocB }),
        } as Response);
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(workingBoxCalls.length, boxCallsAtUnmount);
      assert.equal(workingLayoutCalls.length, layoutCallsAtUnmount);
    } finally {
      globalThis.fetch = originalFetch;
      (globalThis.window as { location: { search: string } }).location.search = prevSearch;
    }

    // High #3: Switching ?code=A -> ?code=B on the SAME mounted ManualScheduleRoute aborts A, blocks late A writes, and loads B.
    {
      const prevSearch2 = (globalThis.window as { location: { search: string } }).location.search;
      const workingBoxCalls2: Array<unknown> = [];
      const workingLayoutCalls2: Array<unknown> = [];
      const requests = new Map<string, { signal: AbortSignal | undefined; resolve: (res: Response) => void }>();
      (globalThis.window as { location: { search: string } }).location.search = "?code=aaaa1111bbbb";
      globalThis.fetch = ((url: unknown, init?: RequestInit) => {
        const key = String(url);
        return new Promise<Response>((resolve) => {
          requests.set(key, { signal: init?.signal ?? undefined, resolve });
        });
      }) as typeof fetch;
      try {
        let sameRouteRenderer!: ReturnType<typeof create>;
        const renderTree = () => React.createElement(
          IntlProvider,
          {
            locale: "zh-CN",
            messages,
            timeZone: "Asia/Shanghai",
            children: React.createElement(
              WorkbenchContext.Provider,
              {
                value: makeWorkbenchValue({
                  onPosterWorkingBoxChange: (next: unknown) => { workingBoxCalls2.push(next); },
                  onPosterWorkingLayoutChange: (next: unknown) => { workingLayoutCalls2.push(next); },
                }) as never,
              },
              React.createElement(ManualScheduleRoute),
            ),
          },
        );
        await act(async () => {
          sameRouteRenderer = create(renderTree());
          await new Promise((r) => setTimeout(r, 20));
        });
        const reqA = requests.get("/api/schedule-posters?code=aaaa1111bbbb");
        assert.ok(reqA?.signal);
        assert.equal(reqA.signal.aborted, false);

        // Switch URL to ?code=cccc2222dddd without unmounting!
        await act(async () => {
          (globalThis.window as { location: { search: string } }).location.search = "?code=cccc2222dddd";
          sameRouteRenderer.update(renderTree());
          await new Promise((r) => setTimeout(r, 20));
        });
        assert.equal(reqA.signal.aborted, true);
        const reqB = requests.get("/api/schedule-posters?code=cccc2222dddd");
        assert.ok(reqB?.signal);
        assert.equal(reqB.signal.aborted, false);

        const boxCallsBeforeLateA = workingBoxCalls2.length;
        const layoutCallsBeforeLateA = workingLayoutCalls2.length;
        // Late response from A ignoring AbortSignal must NOT write to page or working copy!
        await act(async () => {
          reqA.resolve({
            ok: true,
            json: async () => ({ document: posterDocB }),
          } as Response);
          await new Promise((r) => setTimeout(r, 20));
        });
        assert.equal(workingBoxCalls2.length, boxCallsBeforeLateA);
        assert.equal(workingLayoutCalls2.length, layoutCallsBeforeLateA);

        // Resolve B -> loads Copy C cleanly.
        await act(async () => {
          reqB.resolve({
            ok: true,
            json: async () => ({ document: posterDocC }),
          } as Response);
          await new Promise((r) => setTimeout(r, 20));
        });
        const loadedPage = sameRouteRenderer.root.findByType(ManualSchedulePage);
        assert.equal(loadedPage.props.initialPosterDocument?.meta?.title, "Copy C");
        assert.ok(Array.isArray(workingBoxCalls2.at(-1)));
        assert.ok(workingLayoutCalls2.at(-1));

        await act(async () => {
          sameRouteRenderer.unmount();
        });
      } finally {
        globalThis.fetch = originalFetch;
        (globalThis.window as { location: { search: string } }).location.search = prevSearch2;
      }
    }

    // High #3: Changing only an operator's elite/level in poster operbox rejects in-flight evaluation from writing posterResult.
    ssStore.set(`${POSTER_HANDOFF_KEY}.manual`, JSON.stringify(posterDocB));
    pendingResolvers.length = 0;
    evalCallCount = 0;
    let eliteRouteRenderer!: ReturnType<typeof create>;
    const posterOperboxInitial: OperBoxEntry[] = operbox.map((entry) => ({ ...entry }));
    const posterOperboxDowngraded: OperBoxEntry[] = operbox.map((entry) => (
      entry.name === "巫恋" ? { ...entry, elite: 1, level: 50 } : { ...entry }
    ));
    await act(async () => {
      eliteRouteRenderer = create(
        React.createElement(
          IntlProvider,
          {
            locale: "zh-CN",
            messages,
            timeZone: "Asia/Shanghai",
            children: React.createElement(
              WorkbenchContext.Provider,
              { value: makeWorkbenchValue({ operbox: posterOperboxInitial }) as never },
              React.createElement(ManualScheduleRoute),
            ),
          },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      const calcBtn = eliteRouteRenderer.root.findAllByType("button").find((btn) => btn.children.some((c) => String(c).includes("根据排班计算")));
      assert.ok(calcBtn);
      calcBtn.props.onClick();
      await Promise.resolve();
    });
    assert.equal(evalCallCount, 1);

    // Medium: Updating operbox and resolving the stale evaluation inside the SAME act() (before useEffect flushes)
    // must still reject writing to posterResult.
    await act(async () => {
      const calcBtn = eliteRouteRenderer.root.findAllByType("button").find((btn) => btn.children.some((c) => String(c).includes("根据排班计算")));
      assert.ok(calcBtn);
      calcBtn.props.onClick();
      await Promise.resolve();
    });
    assert.equal(evalCallCount, 1);

    await act(async () => {
      eliteRouteRenderer.update(
        React.createElement(
          IntlProvider,
          {
            locale: "zh-CN",
            messages,
            timeZone: "Asia/Shanghai",
            children: React.createElement(
              WorkbenchContext.Provider,
              { value: makeWorkbenchValue({ operbox: posterOperboxDowngraded }) as never },
              React.createElement(ManualScheduleRoute),
            ),
          },
        ),
      );
      pendingResolvers[0]!(lateResultB);
      await new Promise((r) => setTimeout(r, 20));
    });
    const summaryAfterSameActStale = eliteRouteRenderer.root.find((node) => node.props["data-manual-summary-mode"] !== undefined);
    assert.equal(summaryAfterSameActStale.props["data-manual-summary-mode"], "none");

    // Verify fresh evaluation still works and commits after same-batch rejection, and a second stale test across acts also rejects.
    const posterOperboxUpgraded: OperBoxEntry[] = operbox.map((entry) => (
      entry.name === "巫恋" ? { ...entry, elite: 2, level: 80 } : { ...entry }
    ));
    await act(async () => {
      const calcBtn = eliteRouteRenderer.root.findAllByType("button").find((btn) => btn.children.some((c) => String(c).includes("根据排班计算")));
      assert.ok(calcBtn);
      assert.equal(calcBtn.props.disabled, false);
      calcBtn.props.onClick();
      await Promise.resolve();
    });
    assert.equal(evalCallCount, 2);

    // Update only operator elite/level across separate acts as well.
    await act(async () => {
      eliteRouteRenderer.update(
        React.createElement(
          IntlProvider,
          {
            locale: "zh-CN",
            messages,
            timeZone: "Asia/Shanghai",
            children: React.createElement(
              WorkbenchContext.Provider,
              { value: makeWorkbenchValue({ operbox: posterOperboxUpgraded }) as never },
              React.createElement(ManualScheduleRoute),
            ),
          },
        ),
      );
      await Promise.resolve();
    });
    // Resolve stale in-flight evaluation; route must reject writing to posterResult!
    await act(async () => {
      pendingResolvers[1]!(lateResultB);
      await new Promise((r) => setTimeout(r, 20));
    });
    const summaryAfterStale = eliteRouteRenderer.root.find((node) => node.props["data-manual-summary-mode"] !== undefined);
    assert.equal(summaryAfterStale.props["data-manual-summary-mode"], "none");

    // A fresh evaluation after the elite/level change must NOT stay stuck pending and must commit cleanly.
    await act(async () => {
      const calcBtn = eliteRouteRenderer.root.findAllByType("button").find((btn) => btn.children.some((c) => String(c).includes("根据排班计算")));
      assert.ok(calcBtn);
      assert.equal(calcBtn.props.disabled, false);
      calcBtn.props.onClick();
      await Promise.resolve();
    });
    assert.equal(evalCallCount, 3);
    const freshResult = await assembleNativeManualPlanResult({
      draft: posterDraftB,
      layout: posterLayoutB,
      operbox: posterOperboxUpgraded,
      evaluationKey: buildManualEvaluationKey({ layout: posterLayoutB, draft: posterDraftB, operbox: posterOperboxUpgraded, mode: "schedule" }),
      evaluator: async () => makeBackendResponse("schedule"),
    });
    await act(async () => {
      pendingResolvers[2]!(freshResult);
      await Promise.resolve();
    });
    const summaryAfterFresh = eliteRouteRenderer.root.find((node) => node.props["data-manual-summary-mode"] !== undefined);
    assert.equal(summaryAfterFresh.props["data-manual-summary-mode"], "schedule");
    await act(async () => {
      eliteRouteRenderer.unmount();
    });

    // High #2b: manualProductChangeRequest strict target & posterEpoch ownership check.
    {
      const scopeCapture: {
        consumedTokens: number[];
        personalDraft: ReturnType<typeof createManualScheduleDraft> | null;
        posterDraft: ReturnType<typeof createManualScheduleDraft> | null;
      } = {
        consumedTokens: [],
        personalDraft: null,
        posterDraft: null,
      };
      let scopeRenderer!: ReturnType<typeof create>;
      await act(async () => {
        scopeRenderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(ManualSchedulePage as React.ComponentType<Record<string, unknown>>, {
                ...(makeWorkbenchValue({
                  manualProductChangeRequest: {
                    shiftIndex: 0,
                    roomId: "manu_1",
                    product: { factory: { recipe: "battle_record" } },
                    token: 99,
                    target: "poster",
                    posterEpoch: 1,
                  },
                  onManualProductChangeRequestConsumed: (token: number) => { scopeCapture.consumedTokens.push(token); },
                  onDraftChange: (d: ReturnType<typeof createManualScheduleDraft>) => { scopeCapture.personalDraft = d; },
                }).manual as Record<string, unknown>),
              }),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(scopeCapture.consumedTokens, []);
      assert.deepEqual(scopeCapture.personalDraft?.shifts[0]?.rooms.manu_1?.product, { factory: { recipe: "gold" } });

      // Poster page rejects target="personal" and mismatched posterEpoch.
      await act(async () => {
        scopeRenderer.update(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(ManualSchedulePage as React.ComponentType<Record<string, unknown>>, {
                ...(makeWorkbenchValue({
                  initialPosterDocument: posterDocB,
                  posterWorkingEpoch: 2,
                  manualProductChangeRequest: {
                    shiftIndex: 0,
                    roomId: "manu_1",
                    product: { factory: { recipe: "battle_record" } },
                    token: 100,
                    target: "personal",
                  },
                  onManualProductChangeRequestConsumed: (token: number) => { scopeCapture.consumedTokens.push(token); },
                  onDraftChange: (d: ReturnType<typeof createManualScheduleDraft>) => { scopeCapture.posterDraft = d; },
                }).manual as Record<string, unknown>),
              }),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(scopeCapture.consumedTokens, []);
      assert.deepEqual(scopeCapture.posterDraft?.shifts[0]?.rooms.manu_1?.product, { factory: { recipe: "gold" } });

      await act(async () => {
        scopeRenderer.update(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(ManualSchedulePage as React.ComponentType<Record<string, unknown>>, {
                ...(makeWorkbenchValue({
                  initialPosterDocument: posterDocB,
                  posterWorkingEpoch: 2,
                  manualProductChangeRequest: {
                    shiftIndex: 0,
                    roomId: "manu_1",
                    product: { factory: { recipe: "battle_record" } },
                    token: 101,
                    target: "poster",
                    posterEpoch: 1,
                  },
                  onManualProductChangeRequestConsumed: (token: number) => { scopeCapture.consumedTokens.push(token); },
                  onDraftChange: (d: ReturnType<typeof createManualScheduleDraft>) => { scopeCapture.posterDraft = d; },
                }).manual as Record<string, unknown>),
              }),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(scopeCapture.consumedTokens, []);
      assert.deepEqual(scopeCapture.posterDraft?.shifts[0]?.rooms.manu_1?.product, { factory: { recipe: "gold" } });

      await act(async () => {
        scopeRenderer.unmount();
      });
    }
  } finally {
    globalThis.window = originalWindow;
    globalThis.localStorage = originalLocalStorage;
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function withWorkbenchAppHarness(
  fn: (ctx: {
    WorkbenchApp: React.ComponentType<{ children: React.ReactNode }>;
    ManualScheduleRoute: React.ComponentType;
    SetupDialog: React.ComponentType<Record<string, unknown>>;
    ManualSchedulePage: React.ComponentType<Record<string, unknown>>;
    MoodSimulationPanel: React.ComponentType<Record<string, unknown>>;
    PosterWorkbench: React.ComponentType<Record<string, unknown>>;
    SklandStatus: React.ComponentType<Record<string, unknown>>;
    StubApiClientError: new (opts: { code: string; message: string; retryable?: boolean }) => Error;
    useWorkbench: () => Record<string, unknown>;
    useRenderedPathname: () => string;
    lsStore: Map<string, string>;
    ssStore: Map<string, string>;
    localStorageMock: Storage;
    sessionStorageMock: Storage;
    navState: {
      pathname: string;
      search: string;
      locationPathname?: string;
      locationSearch?: string;
      delayNextCommit?: boolean;
      commitPending?: () => void;
      listeners?: Set<() => void>;
      push: (href: string) => void | Promise<void>;
    };
    messages: Record<string, unknown>;
  }) => Promise<void>,
) {
  const messages = await loadMessages("zh-CN");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const tempDir = await mkdtemp(path.join(root, ".manual-app-setup-test-"));
  const originalWindow = globalThis.window;
  const originalLocalStorage = globalThis.localStorage;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const entry = path.join(tempDir, "bundle.mjs");
    await build({
      stdin: {
        contents: `
          export { default as WorkbenchApp } from ${JSON.stringify(path.join(root, "src/App.tsx"))};
          export { ManualScheduleRoute } from ${JSON.stringify(path.join(root, "src/components/workbench/ManualScheduleRoute.tsx"))};
          export { SetupDialog } from ${JSON.stringify(path.join(root, "src/setup-dialog.tsx"))};
          export { ManualSchedulePage } from ${JSON.stringify(path.join(root, "src/components/pages/ManualSchedulePage.tsx"))};
          export { default as MoodSimulationPanel } from ${JSON.stringify(path.join(root, "src/components/manual-mood/MoodSimulationPanel.tsx"))};
          export { default as PosterWorkbench } from ${JSON.stringify(path.join(root, "src/components/schedule-poster/PosterWorkbench.tsx"))};
          export { SklandStatus } from ${JSON.stringify(path.join(root, "src/components/pages/SklandStatus.tsx"))};
          export { ApiClientError as StubApiClientError } from "@/api";
          export { useWorkbench } from ${JSON.stringify(path.join(root, "src/workbench-context.tsx"))};
          export { useRenderedPathname, useRouter } from "@/navigation";
        `,
        resolveDir: root,
        loader: "ts",
      },
      outfile: entry,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      jsx: "automatic",
      define: {
        "process.env.APP_CLIENT_SKLAND_ENABLED": '"1"',
        "process.env.APP_CLIENT_ACCOUNT_CLOUD_SYNC_ENABLED": '"0"',
      },
      loader: {
        ".css": "empty",
      },
      plugins: [
        {
          name: "app-setup-isolation-test-stubs",
          setup(builder) {
            builder.onResolve({ filter: /^react$/, namespace: "stub" }, (args) => ({ path: args.path, external: true }));
            builder.onResolve({ filter: /^@riic\/arknights-domain\/(.*)$/ }, (args) => {
              const sub = args.path.slice("@riic/arknights-domain/".length);
              if (sub === "i18n/localize") {
                return { path: args.path, external: true };
              }
              if (sub === "operbox") {
                return { path: "@riic/arknights-domain/operbox", namespace: "operbox-hook" };
              }
              if (sub.startsWith("messages/")) {
                return { path: path.join(root, "../../packages/arknights-domain", sub) };
              }
              return {
                path: path.join(root, "../../packages/arknights-domain/src", sub.endsWith(".json") ? sub : `${sub}.ts`),
              };
            });
            builder.onLoad({ filter: /.*/, namespace: "operbox-hook" }, () => {
              const realOperboxPath = path.join(root, "../../packages/arknights-domain/src/operbox.ts").replace(/\\/g, "/");
              return {
                resolveDir: root,
                contents: `
                  export { assertOperbox, readOperboxFile, countOwned, countElite2, countSixStar } from ${JSON.stringify(realOperboxPath)};
                  import { readOperboxText as realReadOperboxText } from ${JSON.stringify(realOperboxPath)};
                  export async function readOperboxText(text) {
                    if (typeof globalThis.__TEST_BEFORE_OPERBOX_PARSE__ === "function") {
                      await globalThis.__TEST_BEFORE_OPERBOX_PARSE__(text);
                    }
                    return realReadOperboxText(text);
                  }
                `,
              };
            });
            builder.onResolve({ filter: /^@\/(.*)$/ }, (args) => {
              const sub = args.path.slice(2);
              const realPaths: Record<string, string> = {
                "manual-schedule": "src/manual-schedule.ts",
                "manual-schedule-config": "src/manual-schedule-config.ts",
                "manual-plan-result": "src/manual-plan-result.ts",
                "manual-evaluation-cache": "src/manual-evaluation-cache.ts",
                "mood-view-store": "src/mood-view-store.ts",
                "workbench-context": "src/workbench-context.tsx",
                "workbench-routes": "src/workbench-routes.ts",
                "schedule-poster-document": "src/schedule-poster-document.ts",
                "schedule-poster-dorm": "src/schedule-poster-dorm.ts",
                "schedule-poster-model": "src/schedule-poster-model.ts",
                "schedule-poster-operators": "src/schedule-poster-operators.ts",
                "schedule-poster-storage": "src/schedule-poster-storage.ts",
                "schedule-poster-text": "src/schedule-poster-text.ts",
                "poster-resource": "src/poster-resource.ts",
                "maa-import-export": "src/maa-import-export.ts",
                "mower-plan": "src/mower-plan.ts",
                "recycling-room": "src/recycling-room.ts",
                "schedule": "src/schedule.ts",
                "schedule-presentation": "src/schedule-presentation.ts",
                "agent-page-context": "src/agent-page-context.ts",
                "agent-page-context-shared": "src/agent-page-context-shared.ts",
                "agent-artifact-bridge": "src/agent-artifact-bridge.ts",
                "building-rooms": "src/building-rooms.ts",
                "automatic-dorm-defaults": "src/automatic-dorm-defaults.ts",
                "onboarding": "src/onboarding.ts",
                "user-settings": "src/user-settings.ts",
                "upgrade-simulation": "src/upgrade-simulation.ts",
                "motion": "src/motion.ts",
                "skland-restore-guard": "src/skland-restore-guard.ts",
                "lib/utils": "src/lib/utils.ts",
                "setup-dialog": "src/setup-dialog.tsx",
                "i18n/helpers/App.ts": "src/i18n/helpers/App.ts",
                "i18n/helpers/setup_dialog.ts": "src/i18n/helpers/setup_dialog.ts",
                "i18n/helpers/components_pages_SklandStatus.ts": "src/i18n/helpers/components_pages_SklandStatus.ts",
                "mood-simulation/playback": "src/mood-simulation/playback.ts",
                "mood-simulation/presentation": "src/mood-simulation/presentation.ts",
                "mood-simulation/settings": "src/mood-simulation/settings.ts",
                "mood-simulation/types": "src/mood-simulation/types.ts",
                "manual-dorm-locks": "src/manual-dorm-locks.ts",
                "components/FiammettaSettings": "src/components/FiammettaSettings.tsx",
                "components/SupportCombinationsSettings": "src/components/SupportCombinationsSettings.tsx",
                "components/setup/ManualShiftTimeline": "src/components/setup/ManualShiftTimeline.tsx",
                "components/setup/SetupActionButton": "src/components/setup/SetupActionButton.tsx",
                "components/setup/SetupStepper": "src/components/setup/SetupStepper.tsx",
                "components/workbench/ManualScheduleRoute": "src/components/workbench/ManualScheduleRoute.tsx",
                "components/pages/ManualSchedulePage": "src/components/pages/ManualSchedulePage.tsx",
                "components/pages/SklandStatus": "src/components/pages/SklandStatus.tsx",
                "components/manual-mood/MoodSimulationPanel": "src/components/manual-mood/MoodSimulationPanel.tsx",
                "components/schedule-poster/PosterWorkbench": "src/components/schedule-poster/PosterWorkbench.tsx",
              };
              if (sub in realPaths) {
                return { path: path.join(root, realPaths[sub]!) };
              }
              return { path: args.path, namespace: "stub" };
            });
            builder.onResolve({ filter: /^\.\/SchedulePoster$/ }, (args) => ({
              path: args.path,
              namespace: "stub",
            }));
            builder.onResolve({ filter: /^(\.\/(?:setup-dialog|automatic-dorm-defaults|onboarding|user-settings|upgrade-simulation|motion|skland-restore-guard|agent-artifact-bridge|agent-page-context-shared|manual-schedule|manual-schedule-config|manual-plan-result|manual-evaluation-cache|schedule|components))$/ }, (args) => {
              if (args.path === "./components") return { path: "@/components", namespace: "stub" };
              return undefined;
            });
            builder.onResolve({ filter: /^(\.\/api(?:\.ts)?|\.\/download|\.\/i18n\/messages|@tanstack\/react-router|account-cloud-workspace-bridge|lucide-react|recharts|motion\/react)$/ }, (args) => ({
              path: args.path,
              namespace: "stub",
            }));
            builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
              if (args.path === "@/i18n/features-client") {
                return { contents: `import { lazy } from "react"; export const lazyWithMessages = (loader) => lazy(loader);` };
              }
              if (args.path === "@/i18n/game-data-client") {
                return { contents: `export const useGameCatalog = () => ({ operators: {}, buildingSkills: {}, rooms: {} });` };
              }
              if (args.path === "@/i18n/game-data") {
                return { contents: `export const localizedOperatorName = (n) => n; export const localizedRoomTitle = (t) => t; export const localizedBuildingSkill = (_i,_l,f) => f;` };
              }
              if (args.path === "@/i18n/translate") {
                return { contents: `export const messageRecord = () => [];` };
              }
              if (args.path === "@/operatorPortraits") {
                return { contents: `export const BUILDING_SKILL_CATALOG = {}; export const OPERATOR_CATALOG = []; export const operatorPortraitFor = () => null; export const operatorPresentationFor = () => ({ portrait: null, operator: null }); export const operatorProfessionFor = () => null;` };
              }
              if (args.path === "@/navigation") {
                return {
                  contents: `
                    import { useEffect, useState } from "react";
                    const state = (globalThis.__TEST_NAV__ ??= {
                      pathname: "/manual",
                      search: "",
                      locationPathname: "/manual",
                      locationSearch: "",
                      delayNextCommit: false,
                      commitPending: undefined,
                      listeners: new Set(),
                      push(href) {
                        const url = new URL(href, "http://localhost");
                        state.locationPathname = url.pathname;
                        state.locationSearch = url.search;
                        if (globalThis.window?.location) {
                          globalThis.window.location.pathname = url.pathname;
                          globalThis.window.location.search = url.search;
                          globalThis.window.location.href = url.href;
                        }
                        if (state.delayNextCommit) {
                          state.delayNextCommit = false;
                          return new Promise((resolve) => {
                            state.commitPending = () => {
                              state.commitPending = undefined;
                              state.pathname = url.pathname;
                              state.search = url.search;
                              for (const fn of state.listeners) fn();
                              resolve();
                            };
                            for (const fn of state.listeners) fn();
                          });
                        }
                        state.pathname = url.pathname;
                        state.search = url.search;
                        for (const fn of state.listeners) fn();
                      },
                    });
                    function useNavTick() {
                      const [, setTick] = useState(0);
                      useEffect(() => {
                        const fn = () => setTick((t) => t + 1);
                        state.listeners.add(fn);
                        return () => state.listeners.delete(fn);
                      }, []);
                    }
                    export const useRenderedPathname = () => { useNavTick(); return state.pathname; };
                    export const usePathname = () => { useNavTick(); return state.locationPathname ?? state.pathname; };
                    export const useRouter = () => ({ push: (href) => state.push(href), replace: (href) => state.push(href) });
                    export const useSearchParams = () => { useNavTick(); return new URLSearchParams(state.search); };
                  `,
                };
              }
              if (args.path === "@tanstack/react-router") {
                return { contents: `import { createElement } from "react"; export const Link = ({ children, ...props }) => createElement("a", props, children ?? null);` };
              }
              if (args.path === "@/website-session") {
                return { contents: `export const useWebsiteSession = () => ({ data: { user: { id: "u1" } }, isPending: false, refetch: async () => ({ user: { id: "u1" } }) });` };
              }
              if (args.path === "account-cloud-workspace-bridge") {
                return { contents: `export const useAccountCloudWorkspace = () => ({ cloudWorkspaceData: null, cloudSyncStatus: "idle", syncElement: null, refreshCloudData: () => {} });` };
              }
              if (args.path === "@/components/workbench/FeatureAccessProvider") {
                return { contents: `export const useFeatureAccess = () => ({ agent: false });` };
              }
              if (args.path === "@/hooks/use-plan-task") {
                return { contents: `export const usePlanTask = () => ({ taskId: null, status: "idle", queuePosition: null, etaSeconds: null, pollStopped: false, error: null, resumeDisabled: false, resumeCountdown: 0, result: null, begin() {}, complete() {}, cancel: async () => false, resume() {} });` };
              }
              if (args.path === "@/hooks/use-agent-history") {
                return { contents: `export const useAgentHistory = () => ({ store: { startNew() {} } });` };
              }
              if (args.path === "@/components/agent/AgentRuntimeProvider") {
                return { contents: `export const useAgentRuntime = () => ({ flush() {} });` };
              }
              if (args.path === "@/lib/telemetry-dispatch") {
                return { contents: `export const trackTelemetry = () => {};` };
              }
              if (args.path === "@/training-planner-store") {
                return { contents: `export const setTrainingPlannerHandoff = () => false;` };
              }
              if (args.path === "motion/react") {
                return {
                  contents: `
                    import { createElement } from "react";
                    export const motion = new Proxy({}, {
                      get(_t, tag) {
                        return ({ children, initial, animate, transition, ...props }) => createElement(String(tag), props, children ?? null);
                      },
                    });
                    export const useReducedMotion = () => true;
                  `,
                };
              }
              if (args.path === "@/hooks/use-mobile") {
                return { contents: `export const useIsMobile = () => false;` };
              }
              if (args.path === "./download" || args.path === "@/download") {
                return {
                  contents: `
                    export const downloadJson = (...args) => {
                      if (typeof globalThis.__TEST_DOWNLOAD_JSON__ === "function") return globalThis.__TEST_DOWNLOAD_JSON__(...args);
                    };
                    export const downloadText = () => {};
                    export const copyText = () => {};
                  `,
                };
              }
              if (args.path === "@/skland-status-metrics") {
                return { contents: `export const deriveSklandBuildingMetrics = () => []; export const sklandTradingOrderRewardLabel = () => "";` };
              }
              if (args.path === "@/schedule-view-presentation") {
                return { contents: `export const roomGridTone = () => "";` };
              }
              if (args.path === "@/schedule-portrait-preload") {
                return { contents: `export const scheduleNextShiftPortraitPreload = () => () => {};` };
              }
              if (args.path === "./api" || args.path === "./api.ts" || args.path === "@/api") {
                return {
                  contents: `
                    export class ApiClientError extends Error { constructor(opts) { super(opts?.message || "err"); this.code = opts?.code || "ERR"; this.retryable = Boolean(opts?.retryable); this.isNetworkError = opts?.isNetworkError; this.retryAfterSeconds = opts?.retryAfterSeconds; } }
                    export const computePlan = async (...args) => typeof globalThis.__TEST_COMPUTE_PLAN__ === "function"
                      ? globalThis.__TEST_COMPUTE_PLAN__(...args)
                      : (() => { throw new Error("unused"); })();
                    export const deleteAllSklandAccountData = async () => {};
                    export const deleteSklandAccount = async (...args) => typeof globalThis.__TEST_DELETE_SKLAND_ACCOUNT__ === "function"
                      ? globalThis.__TEST_DELETE_SKLAND_ACCOUNT__(...args)
                      : ({ configured: true, accounts: [], activeAccountId: null, bindingCount: 0, authenticated: false });
                    export const getHealth = async () => ({ plannerReady: true, skland: { available: true }, taskQueue: { enabled: false } });
                    export const getSampleOperbox = async () => ({ operbox: [], sourceName: "sample" });
                    export const getSklandAccounts = async (...args) => typeof globalThis.__TEST_GET_SKLAND_ACCOUNTS__ === "function" ? globalThis.__TEST_GET_SKLAND_ACCOUNTS__(...args) : globalThis.__TEST_SKLAND_SESSION__;
                    export const refreshSklandStatus = async (...args) => typeof globalThis.__TEST_REFRESH_SKLAND_STATUS__ === "function"
                      ? globalThis.__TEST_REFRESH_SKLAND_STATUS__(...args)
                      : (globalThis.__TEST_SKLAND_STATUS__ ?? globalThis.__TEST_SKLAND_SESSION__);
                    export const submitPlanTask = async () => { throw new Error("unused"); };
                    export const saveFeedback = async () => { throw new Error("unused"); };
                    export const selectSklandRole = async (...args) => typeof globalThis.__TEST_SELECT_SKLAND_ROLE__ === "function"
                      ? globalThis.__TEST_SELECT_SKLAND_ROLE__(...args)
                      : globalThis.__TEST_SKLAND_SESSION__;
                    export const toDisplayError = (e, fallback) => ({ code: "ERR", message: e instanceof Error ? e.message : fallback, retryable: false });
                    export const evaluateManualSchedule = async (...args) => {
                      if (typeof globalThis.__TEST_EVAL_MANUAL__ === "function") return globalThis.__TEST_EVAL_MANUAL__(...args);
                      throw new Error("unused");
                    };
                    export const importSchedule = async (...args) => {
                      if (typeof globalThis.__TEST_IMPORT_SCHEDULE__ === "function") return globalThis.__TEST_IMPORT_SCHEDULE__(...args);
                      throw new Error("unused");
                    };
                    export const exportSchedule = async (...args) => {
                      if (typeof globalThis.__TEST_EXPORT_SCHEDULE__ === "function") return globalThis.__TEST_EXPORT_SCHEDULE__(...args);
                      throw new Error("unused");
                    };
                    export const simulateMood = async () => { throw new Error("unused"); };
                  `,
                };
              }
              if (args.path === "@/components/FileUploadDialog") {
                return {
                  contents: `
                    import { createElement } from "react";
                    export const FileUploadDialog = ({ trigger, title, onFiles }) => createElement(
                      "div",
                      { "data-file-upload-title": title, onTriggerUpload: (file) => onFiles([file], new AbortController().signal) },
                      trigger ?? null,
                    );
                  `,
                };
              }
              if (args.path === "@/components/setup/ManualOperboxPicker") {
                return {
                  contents: `
                    import { createElement } from "react";
                    export const ManualOperboxPicker = ({ onApply }) => createElement(
                      "button",
                      { type: "button", "data-apply-manual-box": "true", onClick: () => onApply([{ id: "manual_1", name: "风笛", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }]) },
                      "ApplyManualBox",
                    );
                  `,
                };
              }
              if (args.path === "./SchedulePoster") {
                return {
                  contents: `
                    import { createElement } from "react";
                    export const SchedulePoster = ({ document, result }) => createElement("div", {
                      "data-schedule-poster-mock": "true",
                      "data-poster-title": document?.meta?.title ?? "",
                      "data-poster-efficiency-mode": document?.efficiencyMode ?? "",
                      "data-poster-result-mode": result?.mode ?? "none",
                    });
                  `,
                };
              }
              if (args.path === "@/operation-error-presentation") {
                return { contents: `export const localizedOperationError = (e) => e;` };
              }
              if (args.path === "@/schedule-image") {
                return { contents: `export const downloadCanvasImage = async () => {}; export const downloadScheduleImage = async () => {};` };
              }
              if (args.path === "./components" || args.path === "@/components") {
                return {
                  contents: `
                    import { createElement } from "react";
                    export const LayoutEditor = ({ layout, onFactoryRecipeChange, onTradeOrderChange, onRoomLevelChange }) => createElement("div", {
                      "data-layout-editor": "true",
                      "data-layout-template": layout?.template,
                      layout,
                      onFactoryRecipeChange,
                      onTradeOrderChange,
                      onRoomLevelChange,
                    });
                    export const PresetSelector = ({ selected, presets, onSelect }) => createElement("div", {
                      "data-preset-selector": selected?.label,
                      presets,
                      onSelect,
                    });
                    export const OperatorSlot = () => null;
                    export const ScheduleBoard = ({ toolbarNoticeSlot, viewModeActionSlot, rows }) => createElement("div", { "data-schedule-board": "true", rows }, toolbarNoticeSlot ?? null, viewModeActionSlot ?? null);
                    export const ShiftTabs = () => null;
                    export const LevelDiamonds = () => null;
                    export const roomVisualFor = () => ({});
                  `,
                };
              }
              return {
                contents: `
                  import { createElement } from "react";
                  const passthrough = ({ children, ...props }) => createElement("div", props, typeof children === "function" ? null : (children ?? null));
                  export default passthrough;
                  export const AppMotionProvider = passthrough;
                  export const TooltipProvider = passthrough;
                  export const SidebarProvider = passthrough;
                  export const SidebarInset = passthrough;
                  export const AppSidebar = () => null;
                  export const AppTopBar = () => null;
                  export const WorkbenchDock = passthrough;
                  export const DotDistortionBackground = () => null;
                  export const PrimaryPageTransition = passthrough;
                  export const OnboardingChecklist = () => null;
                  export const FilingLinks = () => null;
                  export const LiveActivity = () => null;
                  export const SklandAccountControl = () => null;
                  export const SetupDialogSkeleton = () => null;
                  export const WebsiteAccountDialogLoading = () => null;
                  export const ReleaseAnnouncement = () => null;
                  export const WebsiteAccountDialog = () => null;
                  export const IssueNoteModal = () => null;
                  export const ProductChangeConfirmModal = () => null;
                  export const ManualDraftReplaceDialog = () => null;
                  export const SklandTrainingSyncBridge = () => null;
                  export const AgentFloatingWidget = () => null;
                  export const RotationSettings = () => null;
                  export const WizardSteps = ({ steps, onValueChange }) => createElement("div", { "data-wizard-steps": "true" }, steps.map((s) => createElement("button", { key: s.id, type: "button", "data-wizard-step": s.id, onClick: () => onValueChange(s.id) }, s.label)));
                  export const Button = ({ children, ...props }) => createElement("button", props, children ?? null);
                  export const Input = (props) => createElement("input", props);
                  export const Label = ({ children, ...props }) => createElement("label", props, children ?? null);
                  export const Textarea = (props) => createElement("textarea", props);
                  export const Alert = passthrough;
                  export const AlertDescription = passthrough;
                  export const Badge = passthrough;
                  export const Card = passthrough;
                  export const CardContent = passthrough;
                  export const CardDescription = passthrough;
                  export const CardHeader = passthrough;
                  export const CardTitle = passthrough;
                  export const Switch = (props) => createElement("input", { type: "checkbox", ...props });
                  export const Skeleton = () => null;
                  export const SkeletonSuspense = ({ children }) => createElement("div", null, children ?? null);
                  export const SkeletonRouteFallback = passthrough;
                  export const ScrollArea = passthrough;
                  export const Dialog = ({ open, children }) => open ? createElement("div", { "data-dialog-open": "true" }, children ?? null) : null;
                  export const DialogBody = passthrough;
                  export const DialogContent = passthrough;
                  export const DialogDescription = passthrough;
                  export const DialogFooter = passthrough;
                  export const DialogHeader = passthrough;
                  export const DialogTitle = passthrough;
                  export const HoldToConfirm = ({ children, ...props }) => createElement("button", props, children ?? null);
                  export const Accordion = passthrough;
                  export const AccordionItem = passthrough;
                  export const AccordionPanel = passthrough;
                  export const AccordionTrigger = passthrough;
                  export const Combobox = passthrough;
                  export const ComboboxContent = passthrough;
                  export const ComboboxEmpty = passthrough;
                  export const ComboboxInput = (props) => createElement("input", props);
                  export const ComboboxItem = passthrough;
                  export const ComboboxList = passthrough;
                  export const Tabs = passthrough;
                  export const TabsContent = passthrough;
                  export const TabsList = passthrough;
                  export const CompactTabsList = passthrough;
                  export const TabsTrigger = ({ children, ...props }) => createElement("button", props, children ?? null);
                  export const FileUploadDialog = ({ trigger }) => trigger ?? null;
                  export const FiammettaTargetChip = () => null;
                  export const DroneTargetPicker = () => null;
                  export const ManualProductionSummary = ({ result }) => createElement("div", { "data-manual-summary-mode": result?.mode ?? "none" });
                  export const PlanSupportSummary = () => null;
                  export const ManualScheduleRoomActions = () => null;
                  export const OperatorRarityFilter = () => null;
                  export const OperatorSearch = () => null;
                  export const Pagination = () => null;
                  export const SkillFilterRow = passthrough;
                  export const SkillRoomTagBar = () => null;
                  export const SkillTagBar = () => null;
                  export const MaaImportDialog = () => null;
                  export const RecyclingRoomPlaceholder = () => null;
                  export const SklandAccountSelect = ({ accounts, accountId, uid, disabled, onRoleChange }) => createElement(
                    "select",
                    {
                      "data-skland-account-select-control": "true",
                      disabled: Boolean(disabled),
                      value: (accountId ?? "") + ":" + (uid ?? ""),
                      onChange: (event) => {
                        if (disabled) return;
                        const [nextAccountId, nextUid] = String(event.target.value).split(":");
                        if (nextAccountId && nextUid) onRoleChange(nextAccountId, nextUid);
                      },
                    },
                    (accounts ?? []).flatMap((account) =>
                      (account.roles ?? []).map((role) =>
                        createElement("option", { key: account.accountId + ":" + role.uid, value: account.accountId + ":" + role.uid }, role.nickname),
                      ),
                    ),
                  );
                  export const SklandPlayerIdentity = () => null;
                  export const SklandLoginPanel = () => null;
                  export const InfraTechnicalCard = passthrough;
                  export const InfraTechnicalHeading = passthrough;
                  export const StatusCenterHeader = ({ children, identity, actions, ...props }) => createElement("div", props, identity ?? null, actions ?? null, typeof children === "function" ? null : (children ?? null));
                  export const StatusCenterLoading = () => null;
                  export const StatusCenterPage = passthrough;
                  export const ChartContainer = passthrough;
                  export const ChartLegend = () => null;
                  export const ChartLegendContent = () => null;
                  export const ChartTooltip = () => null;
                  export const ChartTooltipContent = () => null;
                  export const CartesianGrid = () => null;
                  export const Line = () => null;
                  export const LineChart = passthrough;
                  export const ReferenceArea = () => null;
                  export const ReferenceLine = () => null;
                  export const XAxis = () => null;
                  export const YAxis = () => null;
                  export const usePlanActivity = () => ({});
                  export const Activity = () => null;
                  export const AlertTriangle = () => null;
                  export const Boxes = () => null;
                  export const Building2 = () => null;
                  export const Check = () => null;
                  export const ChevronLeft = () => null;
                  export const ChevronRight = () => null;
                  export const Database = () => null;
                  export const DoorOpen = () => null;
                  export const ExternalLink = () => null;
                  export const FileJson = () => null;
                  export const FileText = () => null;
                  export const HeartPulse = () => null;
                  export const ImageDown = () => null;
                  export const Link2 = () => null;
                  export const ListChecks = () => null;
                  export const LogOut = () => null;
                  export const PackageCheck = () => null;
                  export const Play = () => null;
                  export const Pause = () => null;
                  export const RotateCcw = () => null;
                  export const ArrowLeft = () => null;
                  export const Download = () => null;
                  export const Ellipsis = () => null;
                  export const Lock = () => null;
                  export const LockOpen = () => null;
                  export const ScanLine = () => null;
                  export const Search = () => null;
                  export const Settings2 = () => null;
                  export const Shirt = () => null;
                  export const Sparkles = () => null;
                  export const Trash2 = () => null;
                  export const Upload = () => null;
                  export const UserPlus = () => null;
                  export const UsersRound = () => null;
                  export const X = () => null;
                  export const Zap = () => null;
                `,
              };
            });
          },
        },
      ],
    });

    const { WorkbenchApp, ManualScheduleRoute, SetupDialog, ManualSchedulePage, MoodSimulationPanel, PosterWorkbench, SklandStatus, StubApiClientError, useWorkbench, useRenderedPathname } = await import(pathToFileURL(entry).href);

    const lsStore = new Map<string, string>();
    const ssStore = new Map<string, string>();
    const makeStorage = (map: Map<string, string>) => ({
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, String(value)); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => { map.clear(); },
    });
    const localStorageMock = makeStorage(lsStore) as unknown as Storage;
    const sessionStorageMock = makeStorage(ssStore) as unknown as Storage;
    (globalThis as Record<string, unknown>).localStorage = localStorageMock;
    (globalThis as Record<string, unknown>).document = {
      activeElement: null,
      querySelector: () => null,
    };
    const trackedTimers = new Set<ReturnType<typeof setTimeout>>();
    const trackedIntervals = new Set<ReturnType<typeof setInterval>>();
    (globalThis as Record<string, unknown>).window = {
      location: { pathname: "/manual", search: "", href: "http://localhost/manual" },
      localStorage: localStorageMock,
      sessionStorage: sessionStorageMock,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      setTimeout: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const handle = globalThis.setTimeout(() => {
          trackedTimers.delete(handle);
          fn(...args);
        }, ms);
        trackedTimers.add(handle);
        return handle;
      },
      clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
        trackedTimers.delete(handle);
        globalThis.clearTimeout(handle);
      },
      setInterval: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const handle = globalThis.setInterval(() => fn(...args), ms);
        trackedIntervals.add(handle);
        return handle;
      },
      clearInterval: (handle: ReturnType<typeof setInterval>) => {
        trackedIntervals.delete(handle);
        globalThis.clearInterval(handle);
      },
      requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
      matchMedia: () => ({ matches: false }),
    };
    const navState = ((globalThis as unknown as Record<string, {
      pathname: string;
      search: string;
      locationPathname?: string;
      locationSearch?: string;
      delayNextCommit?: boolean;
      commitPending?: () => void;
      listeners?: Set<() => void>;
      push: (href: string) => void | Promise<void>;
    }>).__TEST_NAV__ ??= {
      pathname: "/manual",
      search: "",
      locationPathname: "/manual",
      locationSearch: "",
      delayNextCommit: false,
      commitPending: undefined,
      listeners: new Set(),
      push(href: string) {
        const url = new URL(href, "http://localhost");
        navState.locationPathname = url.pathname;
        navState.locationSearch = url.search;
        if (globalThis.window?.location) {
          (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
            pathname: url.pathname,
            search: url.search,
            href: url.href,
          };
        }
        if (navState.delayNextCommit) {
          navState.delayNextCommit = false;
          return new Promise<void>((resolve) => {
            navState.commitPending = () => {
              navState.commitPending = undefined;
              navState.pathname = url.pathname;
              navState.search = url.search;
              for (const listener of navState.listeners!) listener();
              resolve();
            };
            for (const listener of navState.listeners!) listener();
          });
        }
        navState.pathname = url.pathname;
        navState.search = url.search;
        for (const listener of navState.listeners!) listener();
      },
    });
    try {
      await fn({
        WorkbenchApp,
        ManualScheduleRoute,
        SetupDialog,
        ManualSchedulePage,
        MoodSimulationPanel,
        PosterWorkbench,
        SklandStatus,
        StubApiClientError,
        useWorkbench,
        useRenderedPathname,
        lsStore,
        ssStore,
        localStorageMock,
        sessionStorageMock,
        navState,
        messages: messages as Record<string, unknown>,
      });
    } finally {
      delete (globalThis as Record<string, unknown>).__TEST_EVAL_MANUAL__;
      delete (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__;
      delete (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__;
      delete (globalThis as Record<string, unknown>).__TEST_DELETE_SKLAND_ACCOUNT__;
      delete (globalThis as Record<string, unknown>).__TEST_BEFORE_OPERBOX_PARSE__;
      delete (globalThis as Record<string, unknown>).__TEST_SKLAND_STATUS__;
      delete (globalThis as Record<string, unknown>).__TEST_REFRESH_SKLAND_STATUS__;
      delete (globalThis as Record<string, unknown>).__TEST_NAV__;
      globalThis.fetch = originalFetch;
      for (const handle of trackedTimers) globalThis.clearTimeout(handle);
      trackedTimers.clear();
      for (const handle of trackedIntervals) globalThis.clearInterval(handle);
      trackedIntervals.clear();
    }
  } finally {
    delete (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__;
    globalThis.window = originalWindow;
    globalThis.localStorage = originalLocalStorage;
    globalThis.document = originalDocument;
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("WorkbenchApp + SetupDialog isolate manual-poster working copy from personal operbox, layout, shifts, and persistSession", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {

    const personalLayout: BaseBlueprint = {
      ...layout,
      template: "243",
      rooms: [
        ...layout.rooms,
        { id: "trade_2", kind: "trade_post", level: 3, product: { trade: { order: "gold" } } },
      ],
    };
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout: personalLayout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: null,
      activeShift: 0,
    }));

    let personalDraft = reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), personalLayout, personalBox);
    personalDraft = assignManualOperator({ draft: personalDraft, layout: personalLayout, shiftIndex: 0, roomId: "trade_2", slotIndex: 0, operator: "但书" }).draft;
    persistManualScheduleDraft(localStorageMock, personalDraft);
    const personalDraftRawBefore = lsStore.get(MANUAL_SCHEDULE_STORAGE_KEY)!;

    const sklandSuggestionLayout: BaseBlueprint = {
      ...personalLayout,
      template: "252",
    };
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = {
      configured: true,
      authenticated: true,
      accounts: [{ accountId: "sk1", selectedUid: "1001", credentialExpiresAt: 9999999999 }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandSnapshot",
        operbox: [
          { id: "char_sk", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
        ],
        roles: [{ nickname: "Doctor", isDefault: true }],
        warnings: [],
        infrastructure: {
          storeTs: 1700000000,
          layoutLabel: "252",
          layoutSuggestion: sklandSuggestionLayout,
        },
      },
    };

    const posterLayout153: BaseBlueprint = {
      ...layout,
      template: "153",
      rooms: layout.rooms.filter((r) => r.id !== "trade_2"),
    };
    const posterBoxInitial: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
      { id: "char_fia", name: "菲亚梅塔", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
    ];
    let posterDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), posterLayout153, posterBoxInitial);
    posterDraft = assignManualOperator({ draft: posterDraft, layout: posterLayout153, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "巫恋" }).draft;
    const posterDoc = createPosterDocument(posterLayout153, posterDraft, posterBoxInitial);
    const posterCode = "beef12345678";
    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return {
          ok: true,
          json: async () => ({ document: posterDoc }),
        } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    let latestWorkbenchCtx: Record<string, unknown> | null = null;
    function TestRouteHost() {
      const pathname = useRenderedPathname();
      latestWorkbenchCtx = useWorkbench();
      if (pathname === "/skland") {
        return React.createElement("div", { "data-skland-page-mock": "true" });
      }
      if (pathname === "/calculator" || pathname === "/") {
        return React.createElement("div", { "data-calculator-page-mock": "true" });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let appRenderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        appRenderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(
                WorkbenchApp,
                null,
                React.createElement(TestRouteHost),
              ),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const sessionAfterMount = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(sessionAfterMount.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(sessionAfterMount.layout.template, "243");

      // Open SetupDialog via ManualSchedulePage's onOpenSetup.
      const manualPage = appRenderer!.root.findByType(ManualSchedulePage);
      await act(async () => {
        manualPage.props.onOpenSetup();
        await new Promise((r) => setTimeout(r, 40));
      });

      const setupDialog = appRenderer!.root.findByType(SetupDialog);
      assert.equal(setupDialog.props.open, true);
      assert.equal(setupDialog.props.workingCopy, true);
      // ASSERTION AUDIT: Poster SetupDialog must NOT render dataManagement / clearLocalData entrance!
      assert.equal(
        appRenderer!.root.findAll((node) => node.props?.className === "setup-quiet-details" && String(node.type) === "details").filter((d) =>
          d.findAllByType("button").some((b) => b.children.some((c) => String(c).includes("清除本地数据"))),
        ).length,
        0,
      );
      // Medium check: SetupDialog must display poster's 2 shifts, NOT personal 3 shifts!
      assert.deepEqual(setupDialog.props.manualShiftDurations, [12, 12]);
      assert.ok(setupDialog.props.manualDraft);
      assert.equal(setupDialog.props.manualDraft.shifts.length, 2);
      assert.ok(setupDialog.props.onManualProductChange);
      assert.ok(setupDialog.props.onManualShiftDurationsChange);
      assert.ok(setupDialog.props.onFiammettaEnabledChange);

      // ASSERTION AUDIT: Real shift count modification via SetupDialog layout step stepper!
      await act(async () => {
        const layoutStepBtn = appRenderer!.root.findAllByType("button").find((b) => b.props["data-wizard-step"] === "layout");
        assert.ok(layoutStepBtn);
        layoutStepBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const addShiftLabel = (messages as { setup_dialog: { addOneShift: string } }).setup_dialog.addOneShift;
        assert.ok(addShiftLabel);
        const addShiftBtn = appRenderer!.root.findAllByType("button").find((b) => b.props["aria-label"] === addShiftLabel);
        assert.ok(addShiftBtn);
        addShiftBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(appRenderer!.root.findByType(SetupDialog).props.manualShiftDurations, [12, 12, 12]);
      assert.equal(appRenderer!.root.findByType(SetupDialog).props.manualDraft.shifts.length, 3);
      assert.equal(lsStore.get(MANUAL_SCHEDULE_STORAGE_KEY), personalDraftRawBefore);
      // Switch back to box step for remaining SetupDialog checks.
      await act(async () => {
        const boxStepBtn = appRenderer!.root.findAllByType("button").find((b) => b.props["data-wizard-step"] === "box");
        assert.ok(boxStepBtn);
        boxStepBtn.props.onClick();
        await Promise.resolve();
      });

      // 1. MAA File import in poster SetupDialog writes ONLY manualPosterBox, NEVER personal operbox/persistSession!
      const maaFileBoxJson = JSON.stringify([
        { id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
      ]);
      await act(async () => {
        await appRenderer!.root.findByType(SetupDialog).props.onMaaFile(new File([maaFileBoxJson], "poster-maa.json", { type: "application/json" }));
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(
        appRenderer!.root.findByType(SetupDialog).props.operbox.map((e: OperBoxEntry) => e.name),
        ["银灰"],
      );
      const sessionAfterMaaFile = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(sessionAfterMaaFile.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(sessionAfterMaaFile.boxSource, "maa");
      assert.equal(sessionAfterMaaFile.sourceName, "PersonalMaa.json");

      // 2. MAA Paste in poster SetupDialog writes ONLY manualPosterBox, NEVER personal operbox/persistSession!
      const maaPasteBoxJson = JSON.stringify([
        { id: "char_gravel", name: "砾", own: true, elite: 2, level: 60, potential: 6, rarity: 4 },
      ]);
      await act(async () => {
        appRenderer!.root.findByType(SetupDialog).props.onMaaPasteChange(maaPasteBoxJson);
        await Promise.resolve();
      });
      await act(async () => {
        const ok = await appRenderer!.root.findByType(SetupDialog).props.onMaaPaste();
        assert.equal(ok, true);
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(
        appRenderer!.root.findByType(SetupDialog).props.operbox.map((e: OperBoxEntry) => e.name),
        ["砾"],
      );
      const sessionAfterPaste = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(sessionAfterPaste.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);

      // 3. Skland snapshot in poster SetupDialog writes ONLY manualPosterBox, NEVER personal operbox or personal layout!
      await act(async () => {
        appRenderer!.root.findByType(SetupDialog).props.onUseSklandSnapshot();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(
        appRenderer!.root.findByType(SetupDialog).props.operbox.map((e: OperBoxEntry) => e.name),
        ["能天使"],
      );
      const sessionAfterSkland = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(sessionAfterSkland.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(sessionAfterSkland.layout.template, "243");
      assert.equal(sessionAfterSkland.layoutSource, "local");
      assert.equal(sessionAfterSkland.boxSource, "maa");

      // 3b. Manual box selection in poster SetupDialog writes ONLY manualPosterBox, NEVER personal operbox/persistSession!
      await act(async () => {
        appRenderer!.root.findByType(SetupDialog).props.onManualBox([
          { id: "char_bagpipe", name: "风笛", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
        ]);
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(
        appRenderer!.root.findByType(SetupDialog).props.operbox.map((e: OperBoxEntry) => e.name),
        ["风笛"],
      );
      const sessionAfterManualBox = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(sessionAfterManualBox.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(sessionAfterManualBox.boxSource, "maa");
      assert.equal(sessionAfterManualBox.sourceName, "PersonalMaa.json");

      // 4. Manual product & fiammetta changes in poster SetupDialog update poster draft only, NOT personal layout/draft!
      await act(async () => {
        const currentSetup = appRenderer!.root.findByType(SetupDialog);
        currentSetup.props.onManualProductChange(1, "manu_1", { factory: { recipe: "battle_record" } });
        currentSetup.props.onFiammettaEnabledChange(true);
        await new Promise((r) => setTimeout(r, 30));
      });
      const updatedSetup = appRenderer!.root.findByType(SetupDialog);
      assert.deepEqual(updatedSetup.props.manualDraft.shifts[1].rooms.manu_1.product, { factory: { recipe: "battle_record" } });
      assert.equal(updatedSetup.props.manualDraft.fiammettaEnabled, true);
      const sessionAfterDraftEdits = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.equal(sessionAfterDraftEdits.layout.template, "243");
      assert.deepEqual(
        sessionAfterDraftEdits.layout.rooms.find((r: { id: string }) => r.id === "manu_1")?.product,
        { factory: { recipe: "gold" } },
      );
      assert.equal(lsStore.get(MANUAL_SCHEDULE_STORAGE_KEY), personalDraftRawBefore);

      // Medium: Same-act() race inside WorkbenchApp: trigger poster evaluation, then in the SAME act call
      // SetupDialog.props.onManualBox() and resolve the stale evaluation response -> must reject writing posterResult!
      let resolveAppEval!: (res: ManualEvaluateResponse) => void;
      (globalThis as Record<string, unknown>).__TEST_EVAL_MANUAL__ = () => new Promise<ManualEvaluateResponse>((resolve) => {
        resolveAppEval = resolve;
      });
      await act(async () => {
        const calcBtn = appRenderer!.root.findAllByType("button").find((btn) => btn.children.some((c) => String(c).includes("根据排班计算")));
        assert.ok(calcBtn);
        calcBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.ok(resolveAppEval);
      await act(async () => {
        appRenderer!.root.findByType(SetupDialog).props.onManualBox([
          { id: "char_bagpipe", name: "风笛", own: true, elite: 1, level: 50, potential: 1, rarity: 6 },
        ]);
        resolveAppEval(makeBackendResponse("schedule"));
        await new Promise((r) => setTimeout(r, 20));
      });
      const summaryAfterAppRace = appRenderer!.root.find((node) => node.props["data-manual-summary-mode"] !== undefined);
      assert.equal(summaryAfterAppRace.props["data-manual-summary-mode"], "none");
      delete (globalThis as Record<string, unknown>).__TEST_EVAL_MANUAL__;

      // High #2a: Skland "重新同步 -> 继续设置" from poster SetupDialog must NOT overwrite personal Box/layout
      // or reopen SetupDialog in personal mode!
      await act(async () => {
        const boxStepBtn = appRenderer!.root.findAllByType("button").find((b) => b.props["data-wizard-step"] === "box");
        boxStepBtn?.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = appRenderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncAgainBtn = appRenderer!.root.findAllByType("button").find((b) =>
          b.children.some((c) => String(c).includes("重新同步")),
        );
        assert.ok(syncAgainBtn);
        syncAgainBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(navState.pathname, "/skland");
      assert.equal(appRenderer!.root.findByType(SetupDialog).props.open, false);

      // Authenticate / resync Skland with SilverAsh + 252 layout while on /skland from poster.
      const resyncedSession = {
        configured: true,
        authenticated: true,
        accounts: [{ accountId: "sk1", selectedUid: "1001", credentialExpiresAt: 9999999999 }],
        activeAccountId: "sk1",
        bindingCount: 1,
        scheduleSnapshot: {
          sourceName: "SklandResync",
          operbox: [
            { id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
          ],
          roles: [{ nickname: "Doctor", isDefault: true }],
          warnings: [],
          infrastructure: {
            storeTs: 1700000100,
            layoutLabel: "252",
            layoutSuggestion: sklandSuggestionLayout,
          },
        },
      };
      // While on /skland from poster, applyLayoutDisabled must be true and calling onApplyLayout must NOT touch personal layout!
      const sklandApi = (latestWorkbenchCtx as unknown as {
        skland: { skland: { applyLayoutDisabled?: boolean; onApplyLayout: () => void; onAuthenticated: (s: unknown) => void; onContinueSetup: () => void } };
      }).skland.skland;
      assert.equal(sklandApi.applyLayoutDisabled, true);
      await act(async () => {
        sklandApi.onApplyLayout();
        await new Promise((r) => setTimeout(r, 20));
      });
      const sessionAfterBlockedApplyLayout = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.equal(sessionAfterBlockedApplyLayout.layout.template, "243");
      assert.equal(sessionAfterBlockedApplyLayout.layoutSource, "local");

      await act(async () => {
        sklandApi.onAuthenticated(resyncedSession);
        await new Promise((r) => setTimeout(r, 30));
      });
      const sessionAfterSklandResync = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(sessionAfterSklandResync.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(sessionAfterSklandResync.layout.template, "243");
      assert.equal(sessionAfterSklandResync.layoutSource, "local");
      assert.equal(sessionAfterSklandResync.boxSource, "maa");

      // Clicking "继续设置" returns to /manual?code=... and reopens SetupDialog in poster workingCopy mode
      // WITH the 3-shift edits, edited box ("风笛"), and edited draft preserved (NOT reverted to original 2 shifts)!
      await act(async () => {
        (latestWorkbenchCtx as { skland: { skland: { onContinueSetup: () => void } } }).skland.skland.onContinueSetup();
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");
      assert.equal(navState.search, `?code=${posterCode}`);
      const setupAfterContinue = appRenderer!.root.findByType(SetupDialog);
      assert.equal(setupAfterContinue.props.open, true);
      assert.equal(setupAfterContinue.props.workingCopy, true);
      assert.deepEqual(setupAfterContinue.props.manualShiftDurations, [12, 12, 12]);
      assert.equal((setupAfterContinue.props.manualDraft as { shifts: unknown[] }).shifts.length, 3);
      assert.deepEqual((setupAfterContinue.props.operbox as OperBoxEntry[]).map((e) => e.name), ["风笛"]);
      assert.deepEqual(
        (setupAfterContinue.props.manualDraft as { shifts: { rooms: Record<string, { product?: unknown }> }[] }).shifts[1]?.rooms.manu_1?.product,
        { factory: { recipe: "battle_record" } },
      );
      assert.equal((setupAfterContinue.props.manualDraft as { fiammettaEnabled: boolean }).fiammettaEnabled, true);
      // "使用森空岛数据" updates poster box to SilverAsh while preserving 3 shifts and without touching personal box/layout.
      await act(async () => {
        (setupAfterContinue.props.onUseSklandSnapshot as () => void)();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(
        (appRenderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[]).map((e) => e.name),
        ["银灰"],
      );
      assert.deepEqual(appRenderer!.root.findByType(SetupDialog).props.manualShiftDurations, [12, 12, 12]);
      assert.equal((appRenderer!.root.findByType(SetupDialog).props.manualDraft as { shifts: unknown[] }).shifts.length, 3);
      const sessionAfterPosterApply = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(sessionAfterPosterApply.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(sessionAfterPosterApply.layout.template, "243");

      // High #1a: Unconfirmed maaReview opened in poster SetupDialog must NOT leak to personal SetupDialog after close!
      await act(async () => {
        const changeBtn = appRenderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        (appRenderer!.root.findByType(SetupDialog).props.onInputModeChange as (m: string) => void)("maa");
        await Promise.resolve();
      });
      await act(async () => {
        const pasteToggleBtn = appRenderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-maa-paste");
        assert.ok(pasteToggleBtn);
        pasteToggleBtn.props.onClick();
        await Promise.resolve();
      });
      const invalidMaaJson = JSON.stringify([
        { id: "char_002_amiya", name: "阿米娅", own: true, elite: 0, level: 80, potential: 1, rarity: 5 },
      ]);
      await act(async () => {
        (appRenderer!.root.findByType(SetupDialog).props.onMaaPasteChange as (v: string) => void)(invalidMaaJson);
        await Promise.resolve();
      });
      await act(async () => {
        const pasteDiv = appRenderer!.root.find((n) => n.props?.id === "setup-maa-paste");
        const importBtn = pasteDiv.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("导入")));
        assert.ok(importBtn);
        importBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.ok(appRenderer!.root.findAllByType("fieldset").length > 0);
      // Close SetupDialog WITHOUT confirming, then leave poster for personal /manual!
      await act(async () => {
        (appRenderer!.root.findByType(SetupDialog).props.onSkip as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        navState.push("/manual");
        await new Promise((r) => setTimeout(r, 40));
      });
      // Open personal SetupDialog, ACTUALLY EXPAND import options & switch to MAA mode, and verify maaReview did NOT leak!
      await act(async () => {
        (appRenderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await new Promise((r) => setTimeout(r, 30));
      });
      const personalSetup = appRenderer!.root.findByType(SetupDialog);
      assert.equal(personalSetup.props.open, true);
      assert.equal(personalSetup.props.workingCopy, false);
      assert.ok(
        appRenderer!.root.findAllByType("button").some((b) => b.children.some((c) => String(c).includes("清除本地数据"))),
      );
      await act(async () => {
        const changeBtn = appRenderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        assert.ok(changeBtn);
        if (changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        (appRenderer!.root.findByType(SetupDialog).props.onInputModeChange as (m: string) => void)("maa");
        await Promise.resolve();
      });
      assert.ok(appRenderer!.root.find((n) => n.props?.id === "setup-import-options"));
      assert.equal(appRenderer!.root.findAllByType("fieldset").length, 0);
      assert.equal(
        appRenderer!.root.findAllByType("button").some((b) => b.children.some((c) => String(c).includes("确认并导入"))),
        false,
      );
      const sessionAfterPersonalReopen = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(sessionAfterPersonalReopen.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      await act(async () => {
        (appRenderer!.root.findByType(SetupDialog).props.onSkip as () => void)();
        await Promise.resolve();
      });

      // High #1b: Async MAA paste started in poster SetupDialog, then leaving poster before resolution
      // must NOT resurrect manualPosterBox or overwrite personal operbox!
      await act(async () => {
        navState.push(`/manual?code=${posterCode}`);
        await new Promise((r) => setTimeout(r, 40));
      });
      await act(async () => {
        (appRenderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = appRenderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        (appRenderer!.root.findByType(SetupDialog).props.onInputModeChange as (m: string) => void)("maa");
        await Promise.resolve();
      });
      const latePasteJson = JSON.stringify([
        { id: "char_136_hsguma", name: "星熊", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
      ]);
      await act(async () => {
        (appRenderer!.root.findByType(SetupDialog).props.onMaaPasteChange as (v: string) => void)(latePasteJson);
        await Promise.resolve();
      });
      let pasteResultPromise!: Promise<boolean>;
      await act(async () => {
        pasteResultPromise = (appRenderer!.root.findByType(SetupDialog).props.onMaaPaste as () => Promise<boolean>)();
        // Leave poster synchronously before async readOperboxText finishes!
        navState.push("/manual");
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(await pasteResultPromise, false);
      assert.deepEqual(
        (appRenderer!.root.findByType(ManualSchedulePage).props.operbox as OperBoxEntry[]).map((e) => e.name),
        ["但书"],
      );
      const sessionAfterAbortedPaste = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(sessionAfterAbortedPaste.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);

      // Also verify an async file import that resolves AFTER clearPosterWorkingCopy() has completely unmounted
      // the poster working copy does NOT resurrect manualPosterBox or touch personal operbox.
      await act(async () => {
        navState.push(`/manual?code=${posterCode}`);
        await new Promise((r) => setTimeout(r, 40));
      });
      await act(async () => {
        (appRenderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      let resolveSlowFileText!: (value: string) => void;
      const slowFile = {
        name: "slow-poster-maa.json",
        text: () => new Promise<string>((resolve) => { resolveSlowFileText = resolve; }),
      } as unknown as File;
      let slowFilePromise!: Promise<void>;
      await act(async () => {
        slowFilePromise = (appRenderer!.root.findByType(SetupDialog).props.onMaaFile as (f: File) => Promise<void>)(slowFile);
        await Promise.resolve();
      });
      await act(async () => {
        navState.push("/manual");
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(appRenderer!.root.findByType(SetupDialog).props.workingCopy, false);
      await act(async () => {
        resolveSlowFileText(latePasteJson);
        await slowFilePromise;
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(appRenderer!.root.findByType(SetupDialog).props.workingCopy, false);
      assert.deepEqual(
        (appRenderer!.root.findByType(ManualSchedulePage).props.operbox as OperBoxEntry[]).map((e) => e.name),
        ["但书"],
      );
    } finally {
      if (appRenderer) {
        await act(async () => {
          appRenderer!.unmount();
        });
      }
    }
  });
});

test("empty personal SESSION_KEY_V5 is never overwritten by early getSklandAccounts on /manual?code= or direct Skland continue/applyLayout", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    navState,
    messages,
  }) => {
    const sklandSuggestionLayout: BaseBlueprint = {
      ...layout,
      template: "252",
    };
    const sklandSession = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [{ uid: "1001", nickname: "Doctor", isDefault: true, channelName: "官服" }],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandEmptyPersonal",
        operbox: [
          { id: "char_sk", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
        ],
        roles: [{ nickname: "Doctor", isDefault: true }],
        warnings: [],
        infrastructure: {
          storeTs: 1700000000,
          layoutLabel: "252",
          layoutSuggestion: sklandSuggestionLayout,
        },
      },
      statusSnapshot: {
        player: {
          uid: "1001",
          nickname: "Doctor",
          registerTs: 1600000000,
          mainStageProgress: "14-1",
          secretary: null,
          subscriptionEnd: null,
          resume: "",
          sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 },
          counts: { operators: 10, skins: 1, furniture: 1 },
        },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [
          { id: "char_sk", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
        ],
        warnings: [],
        infrastructure: {
          currentTs: 1700000000,
          storeTs: 1700000000,
          labor: { value: 100, maxValue: 200, remainSecs: 3600 },
          tiredOperators: [],
          rooms: [],
          training: null,
          layoutLabel: "252",
          layoutSuggestion: sklandSuggestionLayout,
        },
      },
    };
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sklandSession;
    (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = () => Promise.resolve(sklandSession);

    const posterBoxInitial: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    let posterDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBoxInitial);
    posterDraft = assignManualOperator({ draft: posterDraft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "巫恋" }).draft;
    const posterDoc = createPosterDocument(layout, posterDraft, posterBoxInitial);
    const posterCode = "cafe12345678";

    let resolvePosterFetch!: (res: Response) => void;
    globalThis.fetch = ((url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return new Promise<Response>((resolve) => {
          resolvePosterFetch = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        // Let getSklandAccounts() resolve BEFORE poster fetch resolves!
        await new Promise((r) => setTimeout(r, 40));
      });

      const persistedWhileLoading = lsStore.get(SESSION_KEY_V5);
      if (persistedWhileLoading) {
        const parsed = JSON.parse(persistedWhileLoading);
        assert.equal(parsed.operbox, null);
        assert.equal(parsed.boxSource, "sample");
        assert.equal(parsed.layout.template, "243");
      }

      // Finish poster fetch, open SetupDialog, click "重新同步" to /skland.
      await act(async () => {
        resolvePosterFetch({
          ok: true,
          json: async () => ({ document: posterDoc }),
        } as Response);
        await new Promise((r) => setTimeout(r, 40));
      });
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步") || String(c).includes("前往森空岛同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/skland");

      // Real SklandStatus must render the apply-layout control as disabled, and direct onApplyLayout must be ignored.
      const syncSlot = renderer!.root.find((n) => n.props?.["data-slot"] === "skland-layout-sync");
      assert.equal(syncSlot.props["data-skland-apply-layout-disabled"], "true");
      const applyLayoutBtn = syncSlot.findByType("button");
      assert.equal(applyLayoutBtn.props.disabled, true);
      await act(async () => {
        (latestCtx as { skland: { skland: { onApplyLayout: () => void } } }).skland.skland.onApplyLayout();
        await new Promise((r) => setTimeout(r, 20));
      });

      // Click "继续设置" directly WITHOUT calling onAuthenticated.
      await act(async () => {
        (latestCtx as { skland: { skland: { onContinueSetup: () => void } } }).skland.skland.onContinueSetup();
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");
      assert.equal(navState.search, `?code=${posterCode}`);
      assert.equal(renderer!.root.findByType(SetupDialog).props.open, true);
      assert.equal(renderer!.root.findByType(SetupDialog).props.workingCopy, true);

      const persistedAfterContinue = lsStore.get(SESSION_KEY_V5);
      if (persistedAfterContinue) {
        const parsed = JSON.parse(persistedAfterContinue);
        assert.equal(parsed.operbox, null);
        assert.equal(parsed.boxSource, "sample");
        assert.equal(parsed.layout.template, "243");
        assert.equal(parsed.layoutSource, "local");
      }
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("file-imported poster copy (no ?code=) preserves 3-shift edits across /skland 重新同步 -> 继续设置", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: null,
      activeShift: 0,
    }));
    let personalDraft = reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox);
    personalDraft = assignManualOperator({ draft: personalDraft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "但书" }).draft;
    persistManualScheduleDraft(localStorageMock, personalDraft);

    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = {
      configured: true,
      authenticated: true,
      accounts: [{ accountId: "sk1", selectedUid: "1001", credentialExpiresAt: 9999999999 }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandSnapshot",
        operbox: [
          { id: "char_sk", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
        ],
        roles: [{ nickname: "Doctor", isDefault: true }],
        warnings: [],
        infrastructure: {
          storeTs: 1700000000,
          layoutLabel: "243",
          layoutSuggestion: layout,
        },
      },
    };

    const filePosterBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    let filePosterDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, filePosterBox);
    filePosterDraft = assignManualOperator({ draft: filePosterDraft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "巫恋" }).draft;
    const filePosterDoc = createPosterDocument(layout, filePosterDraft, filePosterBox);

    navState.pathname = "/manual";
    navState.search = "";
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: "",
      href: "http://localhost/manual",
    };

    let latestCtx: Record<string, unknown> | null = null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        return React.createElement("div", { "data-skland-page-mock": "true" });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });
      const personalDraftRawBefore = lsStore.get(MANUAL_SCHEDULE_STORAGE_KEY)!;

      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onImportPoster as (doc: unknown) => void)(filePosterDoc);
        await new Promise((r) => setTimeout(r, 30));
      });
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const layoutStepBtn = renderer!.root.findAllByType("button").find((b) => b.props["data-wizard-step"] === "layout");
        assert.ok(layoutStepBtn);
        layoutStepBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const addShiftLabel = (messages as { setup_dialog: { addOneShift: string } }).setup_dialog.addOneShift;
        const addShiftBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-label"] === addShiftLabel);
        assert.ok(addShiftBtn);
        addShiftBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(renderer!.root.findByType(SetupDialog).props.manualShiftDurations, [12, 12, 12]);
      await act(async () => {
        const boxStepBtn = renderer!.root.findAllByType("button").find((b) => b.props["data-wizard-step"] === "box");
        boxStepBtn?.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(navState.pathname, "/skland");

      await act(async () => {
        (latestCtx as { skland: { skland: { onContinueSetup: () => void } } }).skland.skland.onContinueSetup();
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");
      assert.equal(navState.search, "");
      const setupAfterContinue = renderer!.root.findByType(SetupDialog);
      assert.equal(setupAfterContinue.props.open, true);
      assert.equal(setupAfterContinue.props.workingCopy, true);
      assert.deepEqual(setupAfterContinue.props.manualShiftDurations, [12, 12, 12]);
      assert.equal((setupAfterContinue.props.manualDraft as { shifts: unknown[] }).shifts.length, 3);
      assert.equal(lsStore.get(MANUAL_SCHEDULE_STORAGE_KEY), personalDraftRawBefore);
      assert.deepEqual(JSON.parse(lsStore.get(SESSION_KEY_V5)!).operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("stale evaluation pending releases immediately on personal shiftStartTime change and poster identical-Box re-apply", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: null,
      activeShift: 0,
    }));
    let personalDraft = reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox);
    personalDraft = assignManualOperator({ draft: personalDraft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "但书" }).draft;
    persistManualScheduleDraft(localStorageMock, personalDraft);

    const posterBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    const posterDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBox);
    const posterDoc = createPosterDocument(layout, posterDraft, posterBox);
    const posterCode = "deadbeef1234";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    const seenPayloads: ManualEvaluateRequest[] = [];
    const evalResolvers: ((res: ManualEvaluateResponse) => void)[] = [];
    (globalThis as Record<string, unknown>).__TEST_EVAL_MANUAL__ = (payload: ManualEvaluateRequest) => {
      seenPayloads.push(payload);
      return new Promise<ManualEvaluateResponse>((resolve) => {
        evalResolvers.push(resolve);
      });
    };

    navState.pathname = "/manual";
    navState.search = "";
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: "",
      href: "http://localhost/manual",
    };

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(ManualScheduleRoute)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const calcScheduleBtns = () => renderer!.root.findAllByType("button").filter((b) => b.children.some((c) => String(c).includes("根据排班计算")));
      const calcEffBtns = () => renderer!.root.findAllByType("button").filter((b) => b.children.some((c) => String(c).includes("根据效率计算")));

      // 1) Personal mode: start eval #1 -> change only shiftStartTime -> pending releases immediately!
      await act(async () => {
        calcScheduleBtns()[0]!.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(evalResolvers.length, 1);
      assert.equal(calcScheduleBtns()[0]!.props.disabled, true);
      assert.equal(calcEffBtns()[0]!.props.disabled, true);

      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onShiftStartTimeChange as (s: string) => void)("09:00");
        await Promise.resolve();
      });
      assert.equal(calcScheduleBtns()[0]!.props.disabled, false);
      assert.equal(calcEffBtns()[0]!.props.disabled, false);

      // Start eval #2, then resolve stale eval #1 -> pending MUST stay true and result MUST NOT commit!
      await act(async () => {
        calcScheduleBtns()[0]!.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(evalResolvers.length, 2);
      assert.equal(calcScheduleBtns()[0]!.props.disabled, true);
      await act(async () => {
        evalResolvers[0]!(makeBackendResponse("schedule"));
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(calcScheduleBtns()[0]!.props.disabled, true);
      assert.equal(renderer!.root.find((n) => n.props["data-manual-summary-mode"] !== undefined).props["data-manual-summary-mode"], "none");
      await act(async () => {
        evalResolvers[1]!(makeBackendResponse("efficiency"));
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(calcScheduleBtns()[0]!.props.disabled, false);
      assert.equal(renderer!.root.find((n) => n.props["data-manual-summary-mode"] !== undefined).props["data-manual-summary-mode"], "efficiency");

      // 1b) Personal mode: toggling dormLocks while evaluation is in flight also releases pending immediately!
      await act(async () => {
        calcScheduleBtns()[0]!.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(evalResolvers.length, 3);
      assert.equal(calcScheduleBtns()[0]!.props.disabled, true);
      await act(async () => {
        const dormLockBtn = renderer!.root.find((n) => n.props?.["data-dorm-lock-operator"] === "但书");
        dormLockBtn.props.onClick();
        await Promise.resolve();
      });
      assert.equal(calcScheduleBtns()[0]!.props.disabled, false);
      assert.equal(calcEffBtns()[0]!.props.disabled, false);

      // 2) Poster mode: start eval #4 -> re-apply identical Box -> pending releases immediately!
      await act(async () => {
        navState.push(`/manual?code=${posterCode}`);
        await new Promise((r) => setTimeout(r, 40));
      });
      await act(async () => {
        calcScheduleBtns()[0]!.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(evalResolvers.length, 4);
      assert.equal(calcScheduleBtns()[0]!.props.disabled, true);

      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onManualBox as (b: OperBoxEntry[]) => void)(structuredClone(posterBox));
        await Promise.resolve();
      });
      assert.equal(calcScheduleBtns()[0]!.props.disabled, false);
      assert.equal(calcEffBtns()[0]!.props.disabled, false);

      // Start eval #5, resolve stale eval #4 first -> eval #5 remains pending until eval #5 resolves!
      await act(async () => {
        calcScheduleBtns()[0]!.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(evalResolvers.length, 5);
      assert.equal(calcScheduleBtns()[0]!.props.disabled, true);
      await act(async () => {
        evalResolvers[3]!(makeBackendResponse("efficiency"));
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(calcScheduleBtns()[0]!.props.disabled, true);
      await act(async () => {
        evalResolvers[4]!(makeBackendResponse("schedule"));
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(calcScheduleBtns()[0]!.props.disabled, false);
      assert.equal(renderer!.root.find((n) => n.props["data-manual-summary-mode"] !== undefined).props["data-manual-summary-mode"], "schedule");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("switching ?code=A -> ?code=B closes SetupDialog without exposing clearLocalData, and ?code=A -> ?code=B(pending) -> ?code=A renders A", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    navState,
    messages,
  }) => {
    const posterBoxA: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    const posterDocA = createPosterDocument(layout, reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBoxA), posterBoxA);
    posterDocA.meta.title = "Poster Alpha";
    const posterBoxB: OperBoxEntry[] = [
      { id: "char_danshu", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    const posterDocB = createPosterDocument(layout, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, posterBoxB), posterBoxB);
    posterDocB.meta.title = "Poster Beta";

    const codeA = "aaaa11112222";
    const codeB = "bbbb33334444";
    let resolveB!: (res: Response) => void;
    globalThis.fetch = (async (url: unknown) => {
      const s = String(url);
      if (s.includes(`/api/schedule-posters?code=${codeA}`)) {
        return { ok: true, json: async () => ({ document: posterDocA }) } as Response;
      }
      if (s.includes(`/api/schedule-posters?code=${codeB}`)) {
        return new Promise<Response>((resolve) => { resolveB = resolve; });
      }
      throw new Error(`Unexpected fetch: ${s}`);
    }) as typeof fetch;

    navState.pathname = "/manual";
    navState.search = `?code=${codeA}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${codeA}`,
      href: `http://localhost/manual?code=${codeA}`,
    };

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(ManualScheduleRoute)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(renderer!.root.findAll((n) => n.props?.["data-manual-schedule-loading"] !== undefined).length, 0);

      // Open SetupDialog on A, then switch to B while B fetch stays pending.
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      assert.equal(renderer!.root.findByType(SetupDialog).props.open, true);
      assert.equal(renderer!.root.findByType(SetupDialog).props.workingCopy, true);

      await act(async () => {
        navState.push(`/manual?code=${codeB}`);
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.ok(resolveB);
      assert.equal(renderer!.root.findByType(SetupDialog).props.open, false);
      assert.equal(
        renderer!.root.findAllByType("button").some((b) => b.children.some((c) => String(c).includes("清除本地数据"))),
        false,
      );
      assert.equal(renderer!.root.findAll((n) => n.props?.["data-manual-schedule-loading"] !== undefined).length > 0, true);

      // While B is still in flight, navigate back to A -> A must reload and render (never stuck on loading skeleton)!
      await act(async () => {
        navState.push(`/manual?code=${codeA}`);
        await new Promise((r) => setTimeout(r, 40));
      });
      await act(async () => {
        resolveB({ ok: true, json: async () => ({ document: posterDocB }) } as Response);
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(renderer!.root.findAll((n) => n.props?.["data-manual-schedule-loading"] !== undefined).length, 0);
      const renderedPage = renderer!.root.findByType(ManualSchedulePage);
      assert.equal((renderedPage.props.initialPosterDocument as { meta: { title: string } }).meta.title, "Poster Alpha");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

function makePersonalCalcResult(diagnosticId = "calc-diag-1"): {
  contractVersion: 2;
  diagnosticId: string;
  durationMs: number;
  profile: {
    schema_version: number;
    layout_label: string;
    operbox_label: string;
    baseline_label: string;
    summary: { owned: number; tier_up_owned: number; trade_pool_ready: number; manufacture_pool_ready: number };
    domains: never[];
    rotation: { daily_manufacture_efficiency: number; daily_power_efficiency: number; daily_trade_efficiency: number };
    baseline_rotation: { daily_manufacture_efficiency: number; daily_power_efficiency: number; daily_trade_efficiency: number };
    rotation_profile: "abc_12_6_6";
    actions: never[];
    flags: never[];
    narration_hints: never[];
  };
  schedule: ContractScheduleModel;
} {
  const baseSchedule = makeBackendResponse("schedule").schedule;
  return {
    contractVersion: 2 as const,
    diagnosticId,
    durationMs: 12,
    profile: {
      schema_version: 4,
      layout_label: "243",
      operbox_label: "Personal",
      baseline_label: "base",
      summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, manufacture_pool_ready: 1 },
      domains: [],
      rotation: { daily_manufacture_efficiency: 1, daily_power_efficiency: 1, daily_trade_efficiency: 1 },
      baseline_rotation: { daily_manufacture_efficiency: 1, daily_power_efficiency: 1, daily_trade_efficiency: 1 },
      rotation_profile: "abc_12_6_6",
      actions: [],
      flags: [],
      narration_hints: [],
    },
    schedule: {
      ...baseSchedule,
      profile_key: "abc_12_6_6",
      shifts: [
        { ...baseSchedule.shifts[0]!, index: 0, duration_hours: 12, rooms: [] },
        { ...baseSchedule.shifts[1]!, index: 1, duration_hours: 6, rooms: [] },
        { ...baseSchedule.shifts[1]!, index: 2, duration_hours: 6, rooms: [] },
      ],
      warnings: [],
    },
  };
}

test("personal handleMaaPaste respects AbortSignal when SetupDialog closes mid-parse without overwriting personal Box or clearing personal calculator result", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    useWorkbench,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: makePersonalCalcResult("calc-diag-1"),
      activeShift: 0,
    }));
    let personalDraft = reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox);
    personalDraft = assignManualOperator({ draft: personalDraft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "但书" }).draft;
    persistManualScheduleDraft(localStorageMock, personalDraft);

    navState.pathname = "/manual";
    navState.search = "";
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: "",
      href: "http://localhost/manual",
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      latestCtx = useWorkbench();
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      assert.equal(
        ((latestCtx as { calculator: { result: { diagnosticId: string } | null } }).calculator.result)?.diagnosticId,
        "calc-diag-1",
      );
      assert.equal(JSON.parse(lsStore.get(SESSION_KEY_V5)!).result?.diagnosticId, "calc-diag-1");

      // Suspend inside real readOperboxText so handleMaaPaste has genuinely started parsing and is paused at await!
      let parseStarted = false;
      let releaseParse!: () => void;
      (globalThis as Record<string, unknown>).__TEST_BEFORE_OPERBOX_PARSE__ = () => {
        parseStarted = true;
        return new Promise<void>((resolve) => {
          releaseParse = resolve;
        });
      };

      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        (renderer!.root.findByType(SetupDialog).props.onInputModeChange as (m: string) => void)("maa");
        await Promise.resolve();
      });
      const newBoxJson = JSON.stringify([
        { id: "char_136_hsguma", name: "星熊", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
      ]);
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onMaaPasteChange as (v: string) => void)(newBoxJson);
        await Promise.resolve();
      });

      const controller = new AbortController();
      let directResultPromise!: Promise<boolean>;
      await act(async () => {
        directResultPromise = (renderer!.root.findByType(SetupDialog).props.onMaaPaste as (s?: AbortSignal) => Promise<boolean>)(controller.signal);
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(parseStarted, true);
      await act(async () => {
        controller.abort();
        (renderer!.root.findByType(SetupDialog).props.onSkip as () => void)();
        releaseParse();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(await directResultPromise, false);
      assert.equal(
        ((latestCtx as { calculator: { result: { diagnosticId: string } | null } }).calculator.result)?.diagnosticId,
        "calc-diag-1",
      );
      assert.equal(JSON.parse(lsStore.get(SESSION_KEY_V5)!).result?.diagnosticId, "calc-diag-1");

      // Reopen and verify clicking real "导入" -> waiting until readOperboxText suspends -> closing SetupDialog -> resolving parse
      // neither overwrites personal operbox nor clears personal calculator result!
      parseStarted = false;
      (globalThis as Record<string, unknown>).__TEST_BEFORE_OPERBOX_PARSE__ = () => {
        parseStarted = true;
        return new Promise<void>((resolve) => {
          releaseParse = resolve;
        });
      };
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        (renderer!.root.findByType(SetupDialog).props.onInputModeChange as (m: string) => void)("maa");
        await Promise.resolve();
      });
      await act(async () => {
        const pasteToggleBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-maa-paste");
        if (pasteToggleBtn && pasteToggleBtn.props["aria-expanded"] !== true) pasteToggleBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const pasteDiv = renderer!.root.find((n) => n.props?.id === "setup-maa-paste");
        const importBtn = pasteDiv.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("导入")));
        assert.ok(importBtn);
        importBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(parseStarted, true);
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onSkip as () => void)();
        releaseParse();
        await new Promise((r) => setTimeout(r, 40));
      });

      assert.deepEqual(
        (renderer!.root.findByType(ManualSchedulePage).props.operbox as OperBoxEntry[]).map((e) => e.name),
        ["但书"],
      );
      assert.deepEqual(
        ((latestCtx as { calculator: { operbox: OperBoxEntry[] | null } }).calculator.operbox ?? []).map((e) => e.name),
        ["但书"],
      );
      assert.equal(
        ((latestCtx as { calculator: { result: { diagnosticId: string } | null } }).calculator.result)?.diagnosticId,
        "calc-diag-1",
      );
      const persistedAfterAbort = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(persistedAfterAbort.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(persistedAfterAbort.result?.diagnosticId, "calc-diag-1");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("poster-initiated Skland role change resolving after '继续设置' never overwrites personal Box or clears personal calculator result", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: makePersonalCalcResult("calc-diag-skland-guard"),
      activeShift: 0,
    }));
    persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox));

    const sklandSuggestionLayout: BaseBlueprint = { ...layout, template: "252" };
    const initialSklandSession = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };
    const switchedSklandSession = {
      ...initialSklandSession,
      accounts: [{ ...initialSklandSession.accounts[0]!, selectedUid: "1002" }],
      scheduleSnapshot: {
        sourceName: "SklandRoleB",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorB", isDefault: false }],
        warnings: [],
        infrastructure: { storeTs: 1700000100, rooms: [], layoutLabel: "252", layoutSuggestion: sklandSuggestionLayout },
      },
      statusSnapshot: {
        ...initialSklandSession.statusSnapshot,
        player: { ...initialSklandSession.statusSnapshot.player, uid: "1002", nickname: "DoctorB" },
      },
    };

    let resolveRoleSwitch!: (session: unknown) => void;
    let getSklandCallsAfterRoleStart = 0;
    let roleSwitchStarted = false;
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = initialSklandSession;
    (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = async () => {
      if (roleSwitchStarted) getSklandCallsAfterRoleStart += 1;
      return initialSklandSession;
    };
    (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = () => new Promise((resolve) => {
      resolveRoleSwitch = resolve;
    });

    const posterBox: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const posterDraft = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBox),
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    const posterDoc = createPosterDocument(layout, posterDraft, posterBox);
    const posterCode = "112233445566";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/skland");

      // Start Skland role change (stays pending), then click real "继续设置" button in SklandStatus!
      let roleChangePromise!: Promise<void>;
      await act(async () => {
        const sk = (latestCtx as { skland: { skland: { onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
        roleSwitchStarted = true;
        roleChangePromise = sk.onRoleChange("sk1", "1002");
        await Promise.resolve();
      });
      assert.ok(resolveRoleSwitch);
      const continueBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("继续配置布局")));
      assert.ok(continueBtn);
      assert.notEqual(continueBtn.props.disabled, true);
      await act(async () => {
        continueBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");
      assert.equal(navState.search, `?code=${posterCode}`);
      assert.equal(renderer!.root.findByType(SetupDialog).props.open, true);

      // Verify return-time getSklandAccounts() already resolved with stale role A while B is still pending,
      // yet SetupDialog MUST NOT expose stale role A's snapshot!
      assert.ok(getSklandCallsAfterRoleStart >= 1);
      assert.equal(renderer!.root.findByType(SetupDialog).props.sklandSnapshot, null);

      // Now resolve the delayed role switch B AFTER returning to poster!
      await act(async () => {
        resolveRoleSwitch(switchedSklandSession);
        await roleChangePromise;
        await new Promise((r) => setTimeout(r, 40));
      });

      // SetupDialog now exposes role B's snapshot; click "使用森空岛数据" and verify poster gets B ("银灰") while personal remains untouched!
      assert.equal(
        (renderer!.root.findByType(SetupDialog).props.sklandSnapshot as { sourceName?: string } | null)?.sourceName,
        "SklandRoleB",
      );
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const useSklandBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("使用森空岛数据")));
        assert.ok(useSklandBtn);
        useSklandBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.deepEqual(
        (renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[]).map((e) => e.name),
        ["银灰"],
      );
      assert.deepEqual(
        (renderer!.root.findByType(ManualSchedulePage).props.operbox as OperBoxEntry[]).map((e) => e.name),
        ["银灰"],
      );

      const persisted = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(persisted.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(persisted.boxSource, "maa");
      assert.equal(persisted.layout.template, "243");
      assert.equal(persisted.result?.diagnosticId, "calc-diag-skland-guard");
      assert.deepEqual(
        ((latestCtx as { calculator: { operbox: OperBoxEntry[] | null } }).calculator.operbox ?? []).map((e) => e.name),
        ["但书"],
      );
      assert.equal(
        ((latestCtx as { calculator: { result: { diagnosticId: string } | null } }).calculator.result)?.diagnosticId,
        "calc-diag-skland-guard",
      );
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("async delayed navigation out of /skland keeps personal layout/Box/result protected until route actually commits", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    ManualSchedulePage,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: makePersonalCalcResult("calc-diag-async-nav"),
      activeShift: 0,
    }));
    persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox));

    const sklandSuggestionLayout: BaseBlueprint = { ...layout, template: "252" };
    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "252", layoutSuggestion: sklandSuggestionLayout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "252", layoutSuggestion: sklandSuggestionLayout },
      },
    };
    const sessionB = {
      ...sessionA,
      accounts: [{ ...sessionA.accounts[0]!, selectedUid: "1002" }],
      scheduleSnapshot: {
        sourceName: "SklandRoleB",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorB", isDefault: false }],
        warnings: [],
        infrastructure: { storeTs: 1700000100, rooms: [], layoutLabel: "252", layoutSuggestion: sklandSuggestionLayout },
      },
      statusSnapshot: {
        ...sessionA.statusSnapshot,
        player: { ...sessionA.statusSnapshot.player, uid: "1002", nickname: "DoctorB" },
      },
    };
    let selectSklandRoleCalls = 0;
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
    (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = async () => {
      selectSklandRoleCalls += 1;
      return sessionB;
    };

    const posterBox: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const posterDraft = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBox),
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    const posterDoc = createPosterDocument(layout, posterDraft, posterBox);
    const posterCode = "aa11bb22cc33";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      if (pathname === "/calculator" || pathname === "/") {
        return React.createElement("div", { "data-calculator-page-mock": "true" });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const enterPosterSkland = async () => {
        await act(async () => {
          (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
          await Promise.resolve();
        });
        await act(async () => {
          const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
          if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
          await Promise.resolve();
        });
        await act(async () => {
          const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
          assert.ok(syncBtn);
          syncBtn.props.onClick();
          await new Promise((r) => setTimeout(r, 40));
        });
        assert.equal(navState.pathname, "/skland");
      };

      const assertPersonalProtected = () => {
        assert.equal((latestCtx as { calculator: { layout: BaseBlueprint } }).calculator.layout.template, "243");
        assert.deepEqual(
          ((latestCtx as { calculator: { operbox: OperBoxEntry[] | null } }).calculator.operbox ?? []).map((e) => e.name),
          ["但书"],
        );
        assert.equal(
          ((latestCtx as { calculator: { result: { diagnosticId: string } | null } }).calculator.result)?.diagnosticId,
          "calc-diag-async-nav",
        );
        const persisted = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
        assert.equal(persisted.layout.template, "243");
        assert.deepEqual(persisted.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
        assert.equal(persisted.result?.diagnosticId, "calc-diag-async-nav");
      };

      // Case 1: Delayed navigation for "继续设置" (onContinueSetup)
      await enterPosterSkland();
      const syncPush = navState.push;
      let commitNav!: () => void;
      navState.push = (href: string) => new Promise<void>((resolve) => {
        commitNav = () => {
          syncPush(href);
          resolve();
        };
      });

      await act(async () => {
        const continueBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("继续配置布局")));
        assert.ok(continueBtn);
        continueBtn.props.onClick();
        await Promise.resolve();
      });
      // Route has NOT committed yet -> still on /skland!
      assert.equal(navState.pathname, "/skland");
      const layoutSyncBox = renderer!.root.find((n) => n.props?.["data-slot"] === "skland-layout-sync");
      const applyBtnWhileLeaving = layoutSyncBox.findByType("button");
      assert.equal(applyBtnWhileLeaving.props.disabled, true);
      assert.equal(renderer!.root.findByType(SklandStatus).props.busy, true);
      const selectWhileLeavingSetup = renderer!.root.find((n) => n.props?.["data-skland-account-select-control"] === "true");
      assert.equal(selectWhileLeavingSetup.props.disabled, true);
      assert.equal(renderer!.root.find((n) => n.props?.["data-skland-logout"] !== undefined).props.disabled, true);
      assert.equal(renderer!.root.find((n) => n.props?.["data-skland-add-account"] !== undefined).props.disabled, true);
      await act(async () => {
        const sk = (latestCtx as { skland: { skland: { busy?: boolean; applyLayoutDisabled?: boolean; onApplyLayout: () => void; onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
        assert.equal(sk.busy, true);
        assert.equal(sk.applyLayoutDisabled, true);
        selectWhileLeavingSetup.props.onChange({ target: { value: "sk1:1002" } });
        sk.onApplyLayout();
        await sk.onRoleChange("sk1", "1002");
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(selectSklandRoleCalls, 0);
      assertPersonalProtected();

      // Commit delayed navigation to /manual?code=...
      navState.push = syncPush;
      await act(async () => {
        commitNav();
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");

      // Case 2: Delayed navigation for "生成排班" (onOpenCalculator)
      await enterPosterSkland();
      navState.push = (href: string) => new Promise<void>((resolve) => {
        commitNav = () => {
          syncPush(href);
          resolve();
        };
      });
      const generateScheduleLabel = (messages as { components_pages_SklandStatus: { generateSchedule: string } }).components_pages_SklandStatus.generateSchedule;
      await act(async () => {
        const calcBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes(generateScheduleLabel)));
        assert.ok(calcBtn);
        calcBtn.props.onClick();
        await Promise.resolve();
      });
      assert.equal(navState.pathname, "/skland");
      const applyBtnWhileLeavingCalc = renderer!.root.find((n) => n.props?.["data-slot"] === "skland-layout-sync").findByType("button");
      assert.equal(applyBtnWhileLeavingCalc.props.disabled, true);
      assert.equal(renderer!.root.findByType(SklandStatus).props.busy, true);
      const selectWhileLeavingCalc = renderer!.root.find((n) => n.props?.["data-skland-account-select-control"] === "true");
      assert.equal(selectWhileLeavingCalc.props.disabled, true);
      assert.equal(renderer!.root.find((n) => n.props?.["data-skland-logout"] !== undefined).props.disabled, true);
      assert.equal(renderer!.root.find((n) => n.props?.["data-skland-add-account"] !== undefined).props.disabled, true);
      await act(async () => {
        const sk = (latestCtx as { skland: { skland: { busy?: boolean; applyLayoutDisabled?: boolean; onApplyLayout: () => void; onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
        assert.equal(sk.busy, true);
        assert.equal(sk.applyLayoutDisabled, true);
        selectWhileLeavingCalc.props.onChange({ target: { value: "sk1:1002" } });
        sk.onApplyLayout();
        await sk.onRoleChange("sk1", "1002");
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(selectSklandRoleCalls, 0);
      assertPersonalProtected();

      navState.push = syncPush;
      await act(async () => {
        commitNav();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/");
      assert.equal(
        (latestCtx as { skland: { skland: { busy?: boolean; applyLayoutDisabled?: boolean } } }).skland.skland.busy,
        false,
      );
      assert.equal(
        (latestCtx as { skland: { skland: { applyLayoutDisabled?: boolean } } }).skland.skland.applyLayoutDisabled,
        false,
      );
      assertPersonalProtected();
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("poster working copy round-trip preserves newly assigned operator X after Box switch away from X and preserves custom poster metadata/presentation/efficiencyMode", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    PosterWorkbench,
    useWorkbench,
    useRenderedPathname,
    navState,
    messages,
  }) => {
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = {
      configured: true,
      authenticated: true,
      accounts: [{ accountId: "sk1", selectedUid: "1001", credentialExpiresAt: 9999999999 }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandSnapshot",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "Doctor", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, layoutLabel: "243", layoutSuggestion: layout },
      },
    };

    const initialPosterBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    let initialPosterDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, initialPosterBox);
    initialPosterDraft = assignManualOperator({ draft: initialPosterDraft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "巫恋" }).draft;
    const posterDoc = createPosterDocument(layout, initialPosterDraft, initialPosterBox);
    const posterCode = "778899aabbcc";

    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let latestCtx: Record<string, unknown> | null = null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        return React.createElement("div", { "data-skland-page-mock": "true" });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // 1) Add operator X ("星熊", NOT in initial externalOperatorNames) to poster Box, assign X to manu_1,
      //    then switch poster Box to [银灰] (without X)!
      const boxWithX: OperBoxEntry[] = [
        ...initialPosterBox,
        { id: "char_136_hsguma", name: "星熊", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
      ];
      const boxWithoutX: OperBoxEntry[] = [
        { id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
      ];
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onManualBox as (b: OperBoxEntry[]) => void)(boxWithX);
        await Promise.resolve();
      });
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onSkip as () => void)();
        await Promise.resolve();
      });

      const wbBefore = renderer!.root.findByType(PosterWorkbench);
      const currentDoc = wbBefore.props.document as ReturnType<typeof createPosterDocument>;
      const draftWithX = assignManualOperator({
        draft: currentDoc.draft,
        layout: currentDoc.layout,
        shiftIndex: 0,
        roomId: "manu_1",
        slotIndex: 0,
        operator: "星熊",
      }).draft;
      await act(async () => {
        (wbBefore.props.onChange as (doc: ReturnType<typeof createPosterDocument>) => void)({
          ...currentDoc,
          draft: draftWithX,
          efficiencyMode: "manual",
          meta: {
            ...currentDoc.meta,
            title: "我的定制海报标题",
            author: "作者测试",
            instructions: "定制说明内容",
          },
          presentation: {
            ...currentDoc.presentation,
            showInstructions: false,
            hiddenFacilities: ["training_room"],
            backgroundColor: "#112233",
          },
        });
        await new Promise((r) => setTimeout(r, 20));
      });

      // Switch Box away from X to [银灰]; X stays assigned before leaving.
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onManualBox as (b: OperBoxEntry[]) => void)(boxWithoutX);
        await Promise.resolve();
      });
      assert.equal(
        (renderer!.root.findByType(PosterWorkbench).props.document as ReturnType<typeof createPosterDocument>).draft.shifts[0]?.rooms.manu_1?.operators[0],
        "星熊",
      );

      // Round-trip: 重新同步 -> /skland -> 继续设置
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(navState.pathname, "/skland");

      await act(async () => {
        (latestCtx as { skland: { skland: { onContinueSetup: () => void } } }).skland.skland.onContinueSetup();
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");
      assert.equal(navState.search, `?code=${posterCode}`);

      const restoredWorkbench = renderer!.root.findByType(PosterWorkbench);
      const restoredDoc = restoredWorkbench.props.document as ReturnType<typeof createPosterDocument>;
      assert.equal(restoredDoc.draft.shifts[0]?.rooms.manu_1?.operators[0], "星熊");
      assert.equal(restoredDoc.draft.shifts[0]?.rooms.trade_1?.operators[0], "巫恋");
      assert.equal(restoredDoc.meta.title, "我的定制海报标题");
      assert.equal(restoredDoc.meta.author, "作者测试");
      assert.equal(restoredDoc.meta.instructions, "定制说明内容");
      assert.equal(restoredDoc.presentation.showInstructions, false);
      assert.deepEqual(restoredDoc.presentation.hiddenFacilities, ["training_room"]);
      assert.equal(restoredDoc.presentation.backgroundColor, "#112233");
      assert.equal(restoredDoc.efficiencyMode, "manual");
      assert.deepEqual((renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[]).map((e) => e.name), ["银灰"]);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("switching poster efficiencyMode mid-evaluation immediately releases pending and blocks stale response commit", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    PosterWorkbench,
    navState,
    messages,
  }) => {
    const posterBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    const posterDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBox);
    const posterDoc = createPosterDocument(layout, posterDraft, posterBox);
    const posterCode = "ef1234567890";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    const seenPayloads: ManualEvaluateRequest[] = [];
    const evalResolvers: ((res: ManualEvaluateResponse) => void)[] = [];
    (globalThis as Record<string, unknown>).__TEST_EVAL_MANUAL__ = (payload: ManualEvaluateRequest) => {
      seenPayloads.push(payload);
      return new Promise<ManualEvaluateResponse>((resolve) => {
        evalResolvers.push(resolve);
      });
    };

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(ManualScheduleRoute)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const getRecalcBtn = () => renderer!.root.findByType(PosterWorkbench).findAllByType("button").find((b) =>
        b.children.some((c) => String(c).includes("重新计算") || String(c).includes("正在计算")),
      )!;
      const getModeCombo = () => renderer!.root.findByType(PosterWorkbench).findAll((n) =>
        typeof n.props?.onValueChange === "function"
        && n.findAll((child) => child.type === "input" && child.props?.["aria-label"] === "产出计算").length > 0,
      )[0]!;

      // Start evaluation in "native" mode -> button becomes disabled (pending).
      await act(async () => {
        getRecalcBtn().props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(evalResolvers.length, 1);
      assert.equal(getRecalcBtn().props.disabled, true);
      assert.equal(renderer!.root.findByType(PosterWorkbench).props.pending, true);

      // Switch efficiencyMode from "native" to "manual" while evaluation #1 is still in flight -> pending MUST release immediately!
      await act(async () => {
        getModeCombo().props.onValueChange({ value: "manual", label: "干员 + 手填技能效率 → 自动产出" });
        await Promise.resolve();
      });
      assert.equal(renderer!.root.findByType(PosterWorkbench).props.pending, false);
      assert.equal(getRecalcBtn().props.disabled, false);

      // Resolve stale "native" evaluation #1 -> MUST NOT commit to posterResultState!
      await act(async () => {
        evalResolvers[0]!(makeBackendResponse("schedule"));
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(renderer!.root.find((n) => n.props["data-manual-summary-mode"] !== undefined).props["data-manual-summary-mode"], "none");
      assert.equal(renderer!.root.findByType(PosterWorkbench).props.result, null);

      // Now calculate in "manual" mode -> verify real request payload sends mode: "efficiency"!
      await act(async () => {
        getRecalcBtn().props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(evalResolvers.length, 2);
      assert.equal(seenPayloads[0]?.mode, "schedule");
      assert.equal(seenPayloads[1]?.mode, "efficiency");
      assert.equal(getRecalcBtn().props.disabled, true);
      await act(async () => {
        evalResolvers[1]!(makeBackendResponse("efficiency"));
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(getRecalcBtn().props.disabled, false);
      assert.equal(renderer!.root.find((n) => n.props["data-manual-summary-mode"] !== undefined).props["data-manual-summary-mode"], "efficiency");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("switching efficiencyMode discards stale 500 and 401 failures without polluting new mode UI", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    PosterWorkbench,
    StubApiClientError,
    navState,
    messages,
  }) => {
    const posterBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    const posterDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBox);
    const posterDoc = createPosterDocument(layout, posterDraft, posterBox);
    const posterCode = "fa1150040100";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    const seenModes: string[] = [];
    const evalRejectors: ((err: unknown) => void)[] = [];
    (globalThis as Record<string, unknown>).__TEST_EVAL_MANUAL__ = (payload: ManualEvaluateRequest) => {
      seenModes.push(payload.mode);
      return new Promise<ManualEvaluateResponse>((_resolve, reject) => {
        evalRejectors.push(reject);
      });
    };

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(ManualScheduleRoute)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const getRecalcBtn = () => renderer!.root.findByType(PosterWorkbench).findAllByType("button").find((b) =>
        b.children.some((c) => String(c).includes("重新计算") || String(c).includes("正在计算")),
      )!;
      const getModeCombo = () => renderer!.root.findByType(PosterWorkbench).findAll((n) =>
        typeof n.props?.onValueChange === "function"
        && n.findAll((child) => child.type === "input" && child.props?.["aria-label"] === "产出计算").length > 0,
      )[0]!;

      // 1) Start "native" request -> switch to "manual" -> old request rejects with 500 -> NO error banner!
      await act(async () => {
        getRecalcBtn().props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(seenModes, ["schedule"]);
      await act(async () => {
        getModeCombo().props.onValueChange({ value: "manual", label: "干员 + 手填技能效率 → 自动产出" });
        await Promise.resolve();
      });
      await act(async () => {
        evalRejectors[0]!(new StubApiClientError({ code: "AIC-SYS-5000", message: "HTTP 500 Internal Server Error", retryable: true }));
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(renderer!.root.findAll((n) => n.props?.["data-manual-calculation-error"] !== undefined).length, 0);
      assert.equal(renderer!.root.findAll((n) => n.props?.["data-manual-auth-signin"] !== undefined).length, 0);

      // 2) Start "manual" request -> switch back to "native" -> old request rejects with 401 AIC-AUTH-2008 -> NO error or sign-in prompt!
      await act(async () => {
        getRecalcBtn().props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(seenModes, ["schedule", "efficiency"]);
      await act(async () => {
        getModeCombo().props.onValueChange({ value: "native", label: "自动根据排班计算产出" });
        await Promise.resolve();
      });
      await act(async () => {
        evalRejectors[1]!(new StubApiClientError({ code: "AIC-AUTH-2008", message: "请先登录", retryable: false }));
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(renderer!.root.findAll((n) => n.props?.["data-manual-calculation-error"] !== undefined).length, 0);
      assert.equal(renderer!.root.findAll((n) => n.props?.["data-manual-auth-signin"] !== undefined).length, 0);

      // 3) Verify a non-stale 500 StubApiClientError DOES map to calculation error without sign-in button.
      await act(async () => {
        getRecalcBtn().props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.deepEqual(seenModes, ["schedule", "efficiency", "schedule"]);
      await act(async () => {
        evalRejectors[2]!(new StubApiClientError({ code: "AIC-SYS-5000", message: "HTTP 500 Internal Server Error", retryable: true }));
        await new Promise((r) => setTimeout(r, 30));
      });
      const errNode = renderer!.root.find((n) => n.props?.["data-manual-calculation-error"] !== undefined);
      assert.ok(errNode.findByType("span").children.join("").includes("HTTP 500 Internal Server Error"));
      assert.equal(renderer!.root.findAll((n) => n.props?.["data-manual-auth-signin"] !== undefined).length, 0);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("fiammettaTarget-only operator X and custom training levels survive initial ?code= load, Box switch, /skland round-trip, and evaluation payload", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    PosterWorkbench,
    useWorkbench,
    useRenderedPathname,
    navState,
    messages,
  }) => {
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = {
      configured: true,
      authenticated: true,
      accounts: [{ accountId: "sk1", selectedUid: "1001", credentialExpiresAt: 9999999999 }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandSnapshot",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "Doctor", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, layoutLabel: "243", layoutSuggestion: layout },
      },
    };

    const initialPosterBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
      { id: "char_fia", name: "菲亚梅塔", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
      { id: "char_144_red", name: "红", own: true, elite: 1, level: 55, potential: 4, rarity: 5 },
    ];
    let initialPosterDraft = reconcileManualScheduleDraft(
      { ...createManualScheduleDraft([12, 12]), fiammettaEnabled: true },
      layout,
      initialPosterBox,
    );
    initialPosterDraft = assignManualOperator({
      draft: initialPosterDraft,
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    initialPosterDraft = {
      ...initialPosterDraft,
      fiammettaEnabled: true,
      shifts: initialPosterDraft.shifts.map((shift, index) => (
        index === 0 ? { ...shift, fiammettaTarget: "红" } : shift
      )),
    };
    const posterDoc = createPosterDocument(layout, initialPosterDraft, initialPosterBox);
    const posterCode = "f1a000112233";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    const capturedPayloads: ManualEvaluateRequest[] = [];
    (globalThis as Record<string, unknown>).__TEST_EVAL_MANUAL__ = async (payload: ManualEvaluateRequest) => {
      capturedPayloads.push(payload);
      return makeBackendResponse(payload.mode);
    };

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let latestCtx: Record<string, unknown> | null = null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        return React.createElement("div", { "data-skland-page-mock": "true" });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // 1) Initial ?code= load preserves fiammettaTarget-only "红" and her author training levels!
      const docInitial = renderer!.root.findByType(PosterWorkbench).props.document as ReturnType<typeof createPosterDocument>;
      assert.equal(docInitial.draft.shifts[0]?.fiammettaTarget, "红");
      const redInitialDoc = docInitial.operators.find((entry) => entry.name === "红");
      assert.ok(redInitialDoc);
      assert.equal(redInitialDoc.elite, 1);
      assert.equal(redInitialDoc.level, 55);
      assert.equal(redInitialDoc.potential, 4);
      const pageOperboxInitial = renderer!.root.findByType(ManualSchedulePage).props.operbox as OperBoxEntry[];
      const redInitialPage = pageOperboxInitial.find((entry) => entry.name === "红");
      assert.ok(redInitialPage);
      assert.equal(redInitialPage.elite, 1);
      assert.equal(redInitialPage.level, 55);

      // 2) Switch poster Box away to [银灰] (without "红") -> fiammettaTarget and training levels still preserved!
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onManualBox as (b: OperBoxEntry[]) => void)([
          { id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
        ]);
        await Promise.resolve();
      });
      const docAfterBoxSwitch = renderer!.root.findByType(PosterWorkbench).props.document as ReturnType<typeof createPosterDocument>;
      assert.equal(docAfterBoxSwitch.draft.shifts[0]?.fiammettaTarget, "红");
      const redAfterSwitch = docAfterBoxSwitch.operators.find((entry) => entry.name === "红");
      assert.equal(redAfterSwitch?.elite, 1);
      assert.equal(redAfterSwitch?.level, 55);

      // 3) Round-trip through /skland -> 继续设置
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(navState.pathname, "/skland");
      await act(async () => {
        (latestCtx as { skland: { skland: { onContinueSetup: () => void } } }).skland.skland.onContinueSetup();
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");

      const docAfterRoundTrip = renderer!.root.findByType(PosterWorkbench).props.document as ReturnType<typeof createPosterDocument>;
      assert.equal(docAfterRoundTrip.draft.shifts[0]?.fiammettaTarget, "红");
      const redAfterRoundTrip = docAfterRoundTrip.operators.find((entry) => entry.name === "红");
      assert.ok(redAfterRoundTrip);
      assert.equal(redAfterRoundTrip.elite, 1);
      assert.equal(redAfterRoundTrip.level, 55);
      assert.equal(redAfterRoundTrip.potential, 4);

      // 4) Trigger evaluation and verify request payload keeps fiammetta_target: "红" and her training level!
      const recalcBtn = renderer!.root.findByType(PosterWorkbench).findAllByType("button").find((b) =>
        b.children.some((c) => String(c).includes("重新计算")),
      )!;
      await act(async () => {
        recalcBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(capturedPayloads.length, 1);
      assert.equal(capturedPayloads[0]!.shifts[0]?.fiammetta_target, "红");
      const redInPayload = capturedPayloads[0]!.operbox.find((entry) => entry.name === "红");
      assert.ok(redInPayload);
      assert.equal(redInPayload.elite, 1);
      assert.equal(redInPayload.level, 55);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("switching poster Box to explicit own:false keeps own:false in SetupDialog while preserving author training levels across /skland round-trip and evaluation", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    PosterWorkbench,
    useWorkbench,
    useRenderedPathname,
    navState,
    messages,
  }) => {
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = {
      configured: true,
      authenticated: true,
      accounts: [{ accountId: "sk1", selectedUid: "1001", credentialExpiresAt: 9999999999 }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandSnapshot",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "Doctor", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, layoutLabel: "243", layoutSuggestion: layout },
      },
    };

    const initialPosterBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 1, level: 60, potential: 3, rarity: 5 },
      { id: "char_fia", name: "菲亚梅塔", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
      { id: "char_144_red", name: "红", own: true, elite: 1, level: 55, potential: 4, rarity: 5 },
    ];
    let initialPosterDraft = reconcileManualScheduleDraft(
      { ...createManualScheduleDraft([12, 12]), fiammettaEnabled: true },
      layout,
      initialPosterBox,
    );
    initialPosterDraft = assignManualOperator({
      draft: initialPosterDraft,
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    initialPosterDraft = {
      ...initialPosterDraft,
      fiammettaEnabled: true,
      shifts: initialPosterDraft.shifts.map((shift, index) => (
        index === 0 ? { ...shift, fiammettaTarget: "红" } : shift
      )),
    };
    const posterDoc = createPosterDocument(layout, initialPosterDraft, initialPosterBox);
    const posterCode = "0a11fa15e001";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    const capturedPayloads: ManualEvaluateRequest[] = [];
    (globalThis as Record<string, unknown>).__TEST_EVAL_MANUAL__ = async (payload: ManualEvaluateRequest) => {
      capturedPayloads.push(payload);
      return makeBackendResponse(payload.mode);
    };

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let latestCtx: Record<string, unknown> | null = null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        return React.createElement("div", { "data-skland-page-mock": "true" });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // Switch poster Box to contain explicit own:false entries for both "红" (fiammettaTarget-only) and "巫恋" (room-assigned).
      const boxWithUnownedRed: OperBoxEntry[] = [
        { id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
        { id: "char_144_red", name: "红", own: false, elite: 0, level: 1, potential: 1, rarity: 5 },
        { id: "char_wulian", name: "巫恋", own: false, elite: 0, level: 1, potential: 1, rarity: 5 },
      ];
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onManualBox as (b: OperBoxEntry[]) => void)(boxWithUnownedRed);
        await Promise.resolve();
      });

      const setupBoxBeforeTrip = renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[];
      assert.equal(setupBoxBeforeTrip.find((e) => e.name === "红")?.own, false);
      assert.equal(setupBoxBeforeTrip.find((e) => e.name === "巫恋")?.own, false);

      // Round-trip: 重新同步 -> /skland -> 继续设置
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(navState.pathname, "/skland");
      await act(async () => {
        (latestCtx as { skland: { skland: { onContinueSetup: () => void } } }).skland.skland.onContinueSetup();
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");
      assert.equal(navState.search, `?code=${posterCode}`);

      // SetupDialog MUST preserve own:false from resumed.box!
      const setupBoxAfterTrip = renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[];
      assert.equal(setupBoxAfterTrip.find((e) => e.name === "红")?.own, false);
      assert.equal(setupBoxAfterTrip.find((e) => e.name === "巫恋")?.own, false);

      // PosterWorkbench and evaluation MUST keep author's training levels (not defaults or own:false 0/1)!
      const docAfterTrip = renderer!.root.findByType(PosterWorkbench).props.document as ReturnType<typeof createPosterDocument>;
      assert.equal(docAfterTrip.draft.shifts[0]?.fiammettaTarget, "红");
      const redInDoc = docAfterTrip.operators.find((e) => e.name === "红");
      assert.ok(redInDoc);
      assert.equal(redInDoc.own, true);
      assert.equal(redInDoc.elite, 1);
      assert.equal(redInDoc.level, 55);
      assert.equal(redInDoc.potential, 4);
      const wulianInDoc = docAfterTrip.operators.find((e) => e.name === "巫恋");
      assert.ok(wulianInDoc);
      assert.equal(wulianInDoc.own, true);
      assert.equal(wulianInDoc.elite, 1);
      assert.equal(wulianInDoc.level, 60);
      assert.equal(wulianInDoc.potential, 3);

      const recalcBtn = renderer!.root.findByType(PosterWorkbench).findAllByType("button").find((b) =>
        b.children.some((c) => String(c).includes("重新计算")),
      )!;
      await act(async () => {
        recalcBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(capturedPayloads.length, 1);
      assert.equal(capturedPayloads[0]!.shifts[0]?.fiammetta_target, "红");
      const redInPayload = capturedPayloads[0]!.operbox.find((e) => e.name === "红");
      assert.ok(redInPayload);
      assert.equal(redInPayload.own, true);
      assert.equal(redInPayload.elite, 1);
      assert.equal(redInPayload.level, 55);
      assert.equal(redInPayload.potential, 4);
      const wulianInPayload = capturedPayloads[0]!.operbox.find((e) => e.name === "巫恋");
      assert.ok(wulianInPayload);
      assert.equal(wulianInPayload.own, true);
      assert.equal(wulianInPayload.elite, 1);
      assert.equal(wulianInPayload.level, 60);
      assert.equal(wulianInPayload.potential, 3);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("poster-initiated role switch failure clears stale snapshot A across unauthenticated, missing scheduleSnapshot, and network failure", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: makePersonalCalcResult("calc-diag-role-fail"),
      activeShift: 0,
    }));
    persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox));

    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };

    let roleSwitchReject!: (err: unknown) => void;
    let followUpAccountsHandler: () => Promise<unknown> = async () => sessionA;
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
    (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = () => followUpAccountsHandler();
    (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = () => new Promise((_resolve, reject) => {
      roleSwitchReject = reject;
    });

    const posterBox: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const posterDraft = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBox),
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    const posterDoc = createPosterDocument(layout, posterDraft, posterBox);
    const posterCode = "fa1100a00001";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const runSwitchAndReturnToPoster = async (nextFollowUp: () => Promise<unknown>) => {
        followUpAccountsHandler = async () => sessionA;
        await act(async () => {
          (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
          await Promise.resolve();
        });
        await act(async () => {
          const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
          if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
          await Promise.resolve();
        });
        await act(async () => {
          const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
          assert.ok(syncBtn);
          syncBtn.props.onClick();
          await new Promise((r) => setTimeout(r, 40));
        });
        assert.equal(navState.pathname, "/skland");

        let rolePromise!: Promise<void>;
        await act(async () => {
          const sk = (latestCtx as { skland: { skland: { onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
          rolePromise = sk.onRoleChange("sk1", "1002");
          await Promise.resolve();
        });
        await act(async () => {
          const continueBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("继续配置布局")));
          assert.ok(continueBtn);
          continueBtn.props.onClick();
          await new Promise((r) => setTimeout(r, 40));
        });
        assert.equal(navState.pathname, "/manual");
        assert.equal(renderer!.root.findByType(SetupDialog).props.open, true);

        followUpAccountsHandler = nextFollowUp;
        await act(async () => {
          roleSwitchReject(new Error("switch failed"));
          await rolePromise;
          await new Promise((r) => setTimeout(r, 40));
        });

        // Old snapshot A MUST be cleared so SetupDialog cannot offer "使用森空岛数据" with unconfirmed A!
        assert.equal(renderer!.root.findByType(SetupDialog).props.sklandSnapshot, null);
        await act(async () => {
          const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
          if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
          await Promise.resolve();
        });
        const useSklandBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("使用森空岛数据")));
        assert.equal(useSklandBtn, undefined);
        // Even calling onUseSklandSnapshot directly MUST NOT overwrite poster Box with A!
        await act(async () => {
          (renderer!.root.findByType(SetupDialog).props.onUseSklandSnapshot as () => void)();
          await Promise.resolve();
        });
        assert.deepEqual((renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[]).map((e) => e.name), ["巫恋"]);
        await act(async () => {
          (renderer!.root.findByType(SetupDialog).props.onSkip as () => void)();
          await Promise.resolve();
        });
        assert.equal(renderer!.root.findByType(SetupDialog).props.open, false);

        // Reopening SetupDialog under the same failure condition MUST NOT replay cached snapshot A!
        for (let reopenRound = 0; reopenRound < 2; reopenRound += 1) {
          await act(async () => {
            (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
            await new Promise((r) => setTimeout(r, 40));
          });
          assert.equal(renderer!.root.findByType(SetupDialog).props.open, true);
          assert.equal(renderer!.root.findByType(SetupDialog).props.sklandSnapshot, null);
          await act(async () => {
            const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
            if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
            await Promise.resolve();
          });
          const reopenUseSklandBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("使用森空岛数据")));
          assert.equal(reopenUseSklandBtn, undefined);
          await act(async () => {
            (renderer!.root.findByType(SetupDialog).props.onUseSklandSnapshot as () => void)();
            await Promise.resolve();
          });
          assert.deepEqual((renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[]).map((e) => e.name), ["巫恋"]);
          await act(async () => {
            (renderer!.root.findByType(SetupDialog).props.onSkip as () => void)();
            await Promise.resolve();
          });
          assert.equal(renderer!.root.findByType(SetupDialog).props.open, false);
        }
      };

      // Case 1: follow-up getSklandAccounts returns authenticated: false
      await runSwitchAndReturnToPoster(async () => ({
        configured: true,
        authenticated: false,
        accounts: [],
        activeAccountId: null,
        bindingCount: 0,
      }));
      // Case 2: follow-up getSklandAccounts returns authenticated: true without scheduleSnapshot
      await runSwitchAndReturnToPoster(async () => ({
        ...sessionA,
        scheduleSnapshot: null,
      }));
      // Case 3: follow-up getSklandAccounts rejects (network offline)
      await runSwitchAndReturnToPoster(async () => {
        throw new Error("network down");
      });

      const persisted = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(persisted.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("switching ?code=A to ?code=B while role switch is in flight resets sklandBusy and clears stale snapshot A", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    navState,
    messages,
  }) => {
    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };
    const sessionB = {
      ...sessionA,
      accounts: [{ ...sessionA.accounts[0]!, selectedUid: "1002" }],
      scheduleSnapshot: {
        sourceName: "SklandRoleB",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorB", isDefault: false }],
        warnings: [],
        infrastructure: { storeTs: 1700000100, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        ...sessionA.statusSnapshot,
        player: { ...sessionA.statusSnapshot.player, uid: "1002", nickname: "DoctorB" },
      },
    };

    let resolveSlowSwitch!: (session: unknown) => void;
    let currentServerSession: unknown = sessionA;
    let holdAccountsOnPosterB = false;
    let releaseAccountsOnPosterB!: () => void;
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
    (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = async () => {
      if (holdAccountsOnPosterB) {
        await new Promise<void>((resolve) => {
          releaseAccountsOnPosterB = resolve;
        });
      }
      return currentServerSession;
    };
    (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = () => new Promise((resolve) => {
      resolveSlowSwitch = resolve;
    });

    const boxA: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const boxB: OperBoxEntry[] = [{ id: "char_fia", name: "菲亚梅塔", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }];
    const docA = createPosterDocument(layout, reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, boxA), boxA);
    const docB = createPosterDocument(layout, reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, boxB), boxB);
    const codeA = "aaaa11110001";
    const codeB = "bbbb22220002";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${codeA}`)) {
        return { ok: true, json: async () => ({ document: docA }) } as Response;
      }
      if (String(url).includes(`/api/schedule-posters?code=${codeB}`)) {
        return { ok: true, json: async () => ({ document: docB }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    navState.pathname = "/manual";
    navState.search = `?code=${codeA}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${codeA}`,
      href: `http://localhost/manual?code=${codeA}`,
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // Enter /skland from poster A, start slow role switch, return to poster A.
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      let slowPromise!: Promise<void>;
      await act(async () => {
        const sk = (latestCtx as { skland: { skland: { onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
        slowPromise = sk.onRoleChange("sk1", "1002");
        await Promise.resolve();
      });
      await act(async () => {
        const continueBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("继续配置布局")));
        assert.ok(continueBtn);
        continueBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/manual");

      // Switch ?code=A -> ?code=B while slowPromise is STILL pending!
      holdAccountsOnPosterB = true;
      await act(async () => {
        navState.push(`/manual?code=${codeB}`);
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.search, `?code=${codeB}`);

      // Opening SetupDialog on poster B must NOT expose stale A before fresh restore!
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      assert.equal(renderer!.root.findByType(SetupDialog).props.sklandSnapshot, null);
      holdAccountsOnPosterB = false;
      releaseAccountsOnPosterB?.();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });

      // Re-enter /skland from poster B: sklandBusy MUST be false and role selector MUST be enabled!
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/skland");
      assert.equal(renderer!.root.findByType(SklandStatus).props.busy, false);
      const accountSelect = renderer!.root.find((n) => n.props?.["data-skland-account-select-control"] === "true");
      assert.equal(accountSelect.props.disabled, false);

      // Resolving stale role switch from poster A MUST be ignored cleanly and not leave busy=true!
      currentServerSession = sessionB;
      await act(async () => {
        resolveSlowSwitch(sessionB);
        await slowPromise;
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(renderer!.root.findByType(SklandStatus).props.busy, false);
      assert.equal((renderer!.root.findByType(SklandStatus).props.snapshot as { player: { uid: string } }).player.uid, "1001");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("rejected onOpenCalculator navigation preserves posterSklandSyncEpoch so retrying role change and logout on /skland succeed without touching personal Box", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    ManualSchedulePage,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: makePersonalCalcResult("calc-diag-nav-reject"),
      activeShift: 0,
    }));
    persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox));

    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };
    const sessionB = {
      ...sessionA,
      accounts: [{ ...sessionA.accounts[0]!, selectedUid: "1002" }],
      scheduleSnapshot: {
        sourceName: "SklandRoleB",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorB", isDefault: false }],
        warnings: [],
        infrastructure: { storeTs: 1700000100, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        ...sessionA.statusSnapshot,
        player: { ...sessionA.statusSnapshot.player, uid: "1002", nickname: "DoctorB" },
      },
    };

    let selectCalls = 0;
    let logoutCalls = 0;
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
    (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = async () => {
      selectCalls += 1;
      return sessionB;
    };
    (globalThis as Record<string, unknown>).__TEST_DELETE_SKLAND_ACCOUNT__ = async () => {
      logoutCalls += 1;
      return { configured: true, accounts: [], activeAccountId: null, bindingCount: 0, authenticated: false };
    };

    const posterBox: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const posterDraft = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBox),
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    const posterDoc = createPosterDocument(layout, posterDraft, posterBox);
    const posterCode = "cc3344556677";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    navState.pathname = "/manual";
    navState.search = `?code=${posterCode}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${posterCode}`,
      href: `http://localhost/manual?code=${posterCode}`,
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/skland");

      // Force router.push for "生成排班" to reject!
      const syncPush = navState.push;
      const assertRetryRoleAndLogoutSucceed = async (label: string) => {
        const expectedSelectCalls = selectCalls + 1;
        const expectedLogoutCalls = logoutCalls + 1;
        assert.equal(navState.pathname, "/skland", label);
        assert.equal(renderer!.root.findByType(SklandStatus).props.busy, false, label);
        assert.equal(renderer!.root.findByType(SklandStatus).props.applyLayoutDisabled, true, label);

        const accountSelect = renderer!.root.find((n) => n.props?.["data-skland-account-select-control"] === "true");
        assert.equal(accountSelect.props.disabled, false, label);
        await act(async () => {
          accountSelect.props.onChange({ target: { value: "sk1:1002" } });
          await new Promise((r) => setTimeout(r, 40));
        });
        assert.equal(selectCalls, expectedSelectCalls, label);
        assert.equal((renderer!.root.findByType(SklandStatus).props.snapshot as { player: { uid: string } }).player.uid, "1002", label);
        assert.equal(
          ((latestCtx as { skland: { skland: { scheduleSnapshot: { sourceName: string } | null } } }).skland.skland.scheduleSnapshot)?.sourceName,
          "SklandRoleB",
          label,
        );

        const logoutBtn = renderer!.root.find((n) => n.props?.["data-skland-logout"] !== undefined);
        await act(async () => {
          logoutBtn.props.onClick();
          await new Promise((r) => setTimeout(r, 40));
        });
        assert.equal(logoutCalls, expectedLogoutCalls, label);
        assert.equal((latestCtx as { skland: { skland: { activeAccountId: string | null } } }).skland.skland.activeAccountId, null, label);
      };

      const generateScheduleLabel = (messages as { components_pages_SklandStatus: { generateSchedule: string } }).components_pages_SklandStatus.generateSchedule;
      navState.push = () => Promise.reject(new Error("navigation aborted"));
      await act(async () => {
        const calcBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes(generateScheduleLabel)));
        assert.ok(calcBtn);
        calcBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      navState.push = syncPush;
      await assertRetryRoleAndLogoutSucceed("onOpenCalculator reject");

      // Re-authenticate on /skland while poster sync is still active, then test synchronous throw on onOpenCalculator.
      await act(async () => {
        (latestCtx as { skland: { skland: { onAuthenticated: (s: unknown) => void } } }).skland.skland.onAuthenticated(sessionA);
        await new Promise((r) => setTimeout(r, 30));
      });
      navState.push = () => {
        throw new Error("sync nav throw (calculator)");
      };
      await act(async () => {
        const calcBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes(generateScheduleLabel)));
        assert.ok(calcBtn);
        calcBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      navState.push = syncPush;
      await assertRetryRoleAndLogoutSucceed("onOpenCalculator sync throw");

      // Re-authenticate on /skland while poster sync is still active, then test rejected onContinueSetup.
      await act(async () => {
        (latestCtx as { skland: { skland: { onAuthenticated: (s: unknown) => void } } }).skland.skland.onAuthenticated(sessionA);
        await new Promise((r) => setTimeout(r, 30));
      });
      navState.push = () => Promise.reject(new Error("continue setup aborted"));
      await act(async () => {
        const continueBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("继续配置布局")));
        assert.ok(continueBtn);
        continueBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      navState.push = syncPush;
      await assertRetryRoleAndLogoutSucceed("onContinueSetup reject");

      // Re-authenticate on /skland while poster sync is still active, then test synchronous throw on onContinueSetup.
      await act(async () => {
        (latestCtx as { skland: { skland: { onAuthenticated: (s: unknown) => void } } }).skland.skland.onAuthenticated(sessionA);
        await new Promise((r) => setTimeout(r, 30));
      });
      navState.push = () => {
        throw new Error("sync nav throw (continue setup)");
      };
      await act(async () => {
        const continueBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("继续配置布局")));
        assert.ok(continueBtn);
        continueBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      navState.push = syncPush;
      await assertRetryRoleAndLogoutSucceed("onContinueSetup sync throw");

      const persisted = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(persisted.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(persisted.result?.diagnosticId, "calc-diag-nav-reject");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("navigating directly from /skland to /manual?code=Q invalidates in-flight role switch initiated from poster P", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    PosterWorkbench,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: makePersonalCalcResult("calc-diag-direct-q"),
      activeShift: 0,
    }));
    persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox));

    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };
    const sessionB = {
      ...sessionA,
      accounts: [{ ...sessionA.accounts[0]!, selectedUid: "1002" }],
      scheduleSnapshot: {
        sourceName: "SklandRoleB",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorB", isDefault: false }],
        warnings: [],
        infrastructure: { storeTs: 1700000100, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        ...sessionA.statusSnapshot,
        player: { ...sessionA.statusSnapshot.player, uid: "1002", nickname: "DoctorB" },
      },
    };

    let resolveSlowSwitch!: (session: unknown) => void;
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
    (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = async () => sessionA;
    (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = () => new Promise((resolve) => {
      resolveSlowSwitch = resolve;
    });

    const boxP: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const boxQ: OperBoxEntry[] = [{ id: "char_fia", name: "菲亚梅塔", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }];
    const draftP = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, boxP),
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    const draftQ = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, boxQ),
      layout,
      shiftIndex: 0,
      roomId: "dorm_1",
      slotIndex: 0,
      operator: "菲亚梅塔",
    }).draft;
    const docP = createPosterDocument(layout, draftP, boxP);
    const docQ = createPosterDocument(layout, draftQ, boxQ);
    const codeP = "1111aaaa0001";
    const codeQ = "2222bbbb0002";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${codeP}`)) {
        return new Response(JSON.stringify({ document: docP }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (String(url).includes(`/api/schedule-posters?code=${codeQ}`)) {
        return new Response(JSON.stringify({ document: docQ }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    navState.pathname = "/manual";
    navState.search = `?code=${codeP}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${codeP}`,
      href: `http://localhost/manual?code=${codeP}`,
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // Enter /skland from poster P and start a slow role switch.
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/skland");

      let slowSwitchPromise!: Promise<void>;
      await act(async () => {
        const sk = (latestCtx as { skland: { skland: { onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
        slowSwitchPromise = sk.onRoleChange("sk1", "1002");
        await Promise.resolve();
      });

      // Navigate DIRECTLY from /skland to /manual?code=Q without returning to P first!
      await act(async () => {
        navState.push(`/manual?code=${codeQ}`);
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");
      assert.equal(navState.search, `?code=${codeQ}`);
      assert.equal((latestCtx as { skland: { skland: { busy?: boolean } } }).skland.skland.busy, false);
      const qDoc = renderer!.root.findByType(PosterWorkbench).props.document as ReturnType<typeof createPosterDocument>;
      assert.deepEqual(qDoc.operators.map((e) => e.name), ["菲亚梅塔"]);

      // Late role-switch response from P MUST NOT be accepted on poster Q!
      await act(async () => {
        resolveSlowSwitch(sessionB);
        await slowSwitchPromise;
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(
        (latestCtx as { skland: { skland: { scheduleSnapshot: { sourceName: string } | null } } }).skland.skland.scheduleSnapshot,
        null,
      );

      // Opening SetupDialog on poster Q MUST NOT expose P's late Role B snapshot!
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await new Promise((r) => setTimeout(r, 40));
      });
      const qSetupSnapshot = renderer!.root.findByType(SetupDialog).props.sklandSnapshot as { sourceName?: string } | null;
      assert.notEqual(qSetupSnapshot?.sourceName, "SklandRoleB");
      assert.deepEqual((renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[]).map((e) => e.name), ["菲亚梅塔"]);

      // Re-entering /skland from poster Q shows busy=false and original DoctorA (1001).
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/skland");
      assert.equal(renderer!.root.findByType(SklandStatus).props.busy, false);
      assert.equal((renderer!.root.findByType(SklandStatus).props.snapshot as { player: { uid: string } }).player.uid, "1001");
      const persisted = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(persisted.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("cancelled status refresh R1 does not clear R2 loading token so leaving R2 still releases sklandBusy", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    navState,
    messages,
  }) => {
    const baseAccount = {
      accountId: "sk1",
      selectedUid: "1001",
      credentialExpiresAt: 9999999999,
      roles: [{ uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" }],
    };
    const statusSnapshot = {
      player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
      progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
      operators: [],
      skins: [],
      operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
      warnings: [],
      infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
    };
    const initialSession = {
      configured: true,
      authenticated: true,
      accounts: [baseAccount],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: null,
    };

    const refreshResolvers: Array<(payload: unknown) => void> = [];
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = initialSession;
    (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = async () => initialSession;
    (globalThis as Record<string, unknown>).__TEST_REFRESH_SKLAND_STATUS__ = () => new Promise((resolve) => {
      refreshResolvers.push(resolve);
    });

    navState.pathname = "/skland";
    navState.search = "";
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/skland",
      search: "",
      href: "http://localhost/skland",
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement("div", { "data-other-page": "true" });
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // R1 is in flight on /skland.
      assert.equal(refreshResolvers.length, 1);
      assert.equal(renderer!.root.findByType(SklandStatus).props.busy, true);

      // Leave /skland -> R1 is cancelled, busy becomes false.
      await act(async () => {
        navState.push("/");
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal((latestCtx as { skland: { skland: { busy?: boolean } } }).skland.skland.busy, false);

      // Re-enter /skland before R1 resolves -> R2 starts, busy becomes true.
      await act(async () => {
        navState.push("/skland");
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(refreshResolvers.length, 2);
      assert.equal(renderer!.root.findByType(SklandStatus).props.busy, true);

      // R1 settles while cancelled -> MUST NOT clear R2's token or release R2's busy!
      await act(async () => {
        refreshResolvers[0]!({
          accounts: [baseAccount],
          activeAccountId: "sk1",
          snapshot: statusSnapshot,
        });
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(renderer!.root.findByType(SklandStatus).props.busy, true);
      assert.equal(renderer!.root.findByType(SklandStatus).props.snapshot, null);

      // Leave /skland before R2 settles -> R2 cleanup MUST still see its own token and release sklandBusy!
      await act(async () => {
        navState.push("/");
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal((latestCtx as { skland: { skland: { busy?: boolean } } }).skland.skland.busy, false);

      // R2 settles after cancellation -> stays not busy and does not apply stale snapshot.
      await act(async () => {
        refreshResolvers[1]!({
          accounts: [baseAccount],
          activeAccountId: "sk1",
          snapshot: statusSnapshot,
        });
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal((latestCtx as { skland: { skland: { busy?: boolean } } }).skland.skland.busy, false);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("unauthenticated, missing scheduleSnapshot, or rejected getSklandAccounts exits /skland LoadingState and does not replay stale snapshot", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    navState,
    messages,
  }) => {
    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };

    const posterBox: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const posterDraft = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, posterBox),
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    const posterDoc = createPosterDocument(layout, posterDraft, posterBox);
    const posterCode = "10ad11900001";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${posterCode}`)) {
        return { ok: true, json: async () => ({ document: posterDoc }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    const cases: Array<{
      label: string;
      handler: () => Promise<unknown>;
      expectErrorText?: string;
    }> = [
      {
        label: "authenticated: false",
        handler: async () => ({
          configured: true,
          authenticated: false,
          accounts: [],
          activeAccountId: null,
          bindingCount: 0,
        }),
      },
      {
        label: "missing scheduleSnapshot",
        handler: async () => ({
          ...sessionA,
          scheduleSnapshot: null,
        }),
      },
      {
        label: "rejected restore",
        handler: async () => {
          throw new Error("skland restore network offline");
        },
        expectErrorText: "skland restore network offline",
      },
    ];

    for (const testCase of cases) {
      let getAccountsCalls = 0;
      (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = {
        configured: true,
        authenticated: false,
        accounts: [],
        activeAccountId: null,
        bindingCount: 0,
      };
      (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = () => {
        getAccountsCalls += 1;
        return testCase.handler();
      };

      navState.pathname = "/skland";
      navState.search = "";
      (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
        pathname: "/skland",
        search: "",
        href: "http://localhost/skland",
      };

      let latestCtx = null as Record<string, unknown> | null;
      function RouteHost() {
        const pathname = useRenderedPathname();
        latestCtx = useWorkbench();
        if (pathname === "/skland") {
          const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
          return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
        }
        return React.createElement(ManualScheduleRoute);
      }

      let renderer: ReturnType<typeof create> | undefined;
      try {
        await act(async () => {
          renderer = create(
            React.createElement(
              IntlProvider,
              {
                locale: "zh-CN",
                messages,
                timeZone: "Asia/Shanghai",
                children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
              },
            ),
          );
          await new Promise((r) => setTimeout(r, 40));
        });

        // Must exit LoadingState and render the Skland authorization / error view!
        assert.equal(renderer!.root.findAll((n) => n.props?.["data-skland-loading"] !== undefined).length, 0, testCase.label);
        assert.equal(renderer!.root.findByType(SklandStatus).props.sessionLoading, false, testCase.label);
        assert.ok(renderer!.root.findAll((n) => n.props?.["data-skland-page"] !== undefined).length > 0, testCase.label);
        assert.ok(renderer!.root.findAll((n) => n.props?.["data-skland-login-copy"] !== undefined).length > 0, testCase.label);
        if (testCase.expectErrorText) {
          const skError = renderer!.root.findByType(SklandStatus).props.error as { message: string } | null;
          assert.ok(skError?.message.includes(testCase.expectErrorText), testCase.label);
        }

        // Navigate to poster and reopen SetupDialog twice: cache must remain invalidated (no stale replay).
        await act(async () => {
          navState.push(`/manual?code=${posterCode}`);
          await new Promise((r) => setTimeout(r, 40));
        });
        const callsBeforeSetup = getAccountsCalls;
        for (let round = 0; round < 2; round += 1) {
          await act(async () => {
            (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
            await new Promise((r) => setTimeout(r, 40));
          });
          assert.equal(renderer!.root.findByType(SetupDialog).props.sklandSnapshot, null, testCase.label);
          const useSklandBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("使用森空岛数据")));
          assert.equal(useSklandBtn, undefined, testCase.label);
          await act(async () => {
            (renderer!.root.findByType(SetupDialog).props.onSkip as () => void)();
            await Promise.resolve();
          });
        }
        assert.ok(getAccountsCalls > callsBeforeSetup, testCase.label);
      } finally {
        if (renderer) {
          await act(async () => {
            renderer!.unmount();
          });
        }
      }
    }
  });
});
test("direct navigation from /skland to /manual?code=Q blocks late role-switch and logout responses during commit-to-effect microtask window", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };
    const sessionB = {
      ...sessionA,
      accounts: [{ ...sessionA.accounts[0]!, selectedUid: "1002" }],
      scheduleSnapshot: {
        sourceName: "SklandRoleB",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorB", isDefault: false }],
        warnings: [],
        infrastructure: { storeTs: 1700000100, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        ...sessionA.statusSnapshot,
        player: { ...sessionA.statusSnapshot.player, uid: "1002", nickname: "DoctorB" },
      },
    };
    const loggedOutSession = {
      configured: true,
      authenticated: false,
      accounts: [],
      activeAccountId: null,
      bindingCount: 0,
    };

    const boxP: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const boxQ: OperBoxEntry[] = [{ id: "char_fia", name: "菲亚梅塔", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }];
    const draftP = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, boxP),
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    const draftQ = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, boxQ),
      layout,
      shiftIndex: 0,
      roomId: "dorm_1",
      slotIndex: 0,
      operator: "菲亚梅塔",
    }).draft;
    const docP = createPosterDocument(layout, draftP, boxP);
    const docQ = createPosterDocument(layout, draftQ, boxQ);
    const codeP = "aaaa11110001";
    const codeQ = "bbbb22220002";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${codeP}`)) {
        return new Response(JSON.stringify({ document: docP }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (String(url).includes(`/api/schedule-posters?code=${codeQ}`)) {
        return new Response(JSON.stringify({ document: docQ }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    for (const mode of ["role", "logout"] as const) {
      lsStore.set(SESSION_KEY_V5, JSON.stringify({
        version: 5,
        savedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        presetLabel: "243",
        layout,
        operbox: personalBox,
        sourceName: "PersonalMaa.json",
        boxSource: "maa",
        layoutDirty: false,
        layoutSource: "local",
        localLayoutBackup: null,
        rotationProfile: "abc_12_6_6",
        fiammettaEnabled: false,
        result: makePersonalCalcResult(`calc-diag-window-${mode}`),
        activeShift: 0,
      }));
      persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox));

      let resolveSlowMutation!: (session: unknown) => void;
      (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
      (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = async () => sessionA;
      (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = () => new Promise((resolve) => {
        resolveSlowMutation = resolve;
      });
      (globalThis as Record<string, unknown>).__TEST_DELETE_SKLAND_ACCOUNT__ = () => new Promise((resolve) => {
        resolveSlowMutation = resolve;
      });

      navState.pathname = "/manual";
      navState.search = `?code=${codeP}`;
      (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
        pathname: "/manual",
        search: `?code=${codeP}`,
        href: `http://localhost/manual?code=${codeP}`,
      };

      let onCommitToQ: (() => void) | null = null;
      let qPosterFetchStarted = false;
      let qPosterFetchCompleted = false;
      let passiveEffectRanForQ = false;
      let resolveQPosterFetch!: () => void;
      let resolveMicrotaskSampleReady!: () => void;
      const microtaskSampleReady = new Promise<void>((resolve) => {
        resolveMicrotaskSampleReady = resolve;
      });
      let slowPromise!: Promise<void>;
      let latestCtx = null as Record<string, unknown> | null;
      const observedSamplesAfterCommit: Array<{
        sourceName: string | null;
        busy: boolean;
        selectedUid: string | null;
        qPosterFetchStartedWhenSampled: boolean;
        qPosterFetchCompletedWhenSampled: boolean;
        passiveEffectRanAtLayoutCommit: boolean;
        passiveEffectRanWhenSampled: boolean;
      }> = [];
      function RouteHost() {
        const pathname = useRenderedPathname();
        latestCtx = useWorkbench();
        React.useEffect(() => {
          if (
            pathname === "/manual"
            && typeof window !== "undefined"
            && window.location.search === `?code=${codeQ}`
          ) {
            passiveEffectRanForQ = true;
          }
        });
        React.useLayoutEffect(() => {
          if (
            pathname === "/manual"
            && typeof window !== "undefined"
            && window.location.search === `?code=${codeQ}`
            && onCommitToQ
          ) {
            const cb = onCommitToQ;
            onCommitToQ = null;
            const passiveRanAtLayout = passiveEffectRanForQ;
            // Schedule microtask right after commit (useLayoutEffect) and yield multiple microtask turns
            // so the post-await continuation and finally block in handleSklandRole/handleSklandLogout actually execute.
            queueMicrotask(async () => {
              try {
                cb();
                await slowPromise;
                await Promise.resolve();
                await Promise.resolve();
                const sk = (latestCtx as {
                  skland: {
                    skland: {
                      scheduleSnapshot: { sourceName: string } | null;
                      busy?: boolean;
                      accounts?: Array<{ selectedUid?: string | null }>;
                    };
                  };
                }).skland.skland;
                observedSamplesAfterCommit.push({
                  sourceName: sk.scheduleSnapshot?.sourceName ?? null,
                  busy: Boolean(sk.busy),
                  selectedUid: sk.accounts?.[0]?.selectedUid ?? null,
                  qPosterFetchStartedWhenSampled: qPosterFetchStarted,
                  qPosterFetchCompletedWhenSampled: qPosterFetchCompleted,
                  passiveEffectRanAtLayoutCommit: passiveRanAtLayout,
                  passiveEffectRanWhenSampled: passiveEffectRanForQ,
                });
              } finally {
                resolveMicrotaskSampleReady();
              }
            });
          }
        });
        if (pathname === "/skland") {
          const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
          return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
        }
        return React.createElement(ManualScheduleRoute);
      }

      let renderer: ReturnType<typeof create> | undefined;
      try {
        await act(async () => {
          renderer = create(
            React.createElement(
              IntlProvider,
              {
                locale: "zh-CN",
                messages,
                timeZone: "Asia/Shanghai",
                children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
              },
            ),
          );
          await new Promise((r) => setTimeout(r, 40));
        });

        await act(async () => {
          (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
          await Promise.resolve();
        });
        await act(async () => {
          const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
          if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
          await Promise.resolve();
        });
        await act(async () => {
          const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
          assert.ok(syncBtn);
          syncBtn.props.onClick();
          await new Promise((r) => setTimeout(r, 40));
        });
        assert.equal(navState.pathname, "/skland");

        await act(async () => {
          const sk = (latestCtx as { skland: { skland: { onRoleChange: (a: string, u: string) => Promise<void>; onLogout: () => Promise<void> } } }).skland.skland;
          slowPromise = mode === "role" ? sk.onRoleChange("sk1", "1002") : sk.onLogout();
          await Promise.resolve();
        });

        onCommitToQ = () => {
          resolveSlowMutation(mode === "role" ? sessionB : loggedOutSession);
        };
        const prevFetch = globalThis.fetch;
        const qFetchPaused = new Promise<void>((resolve) => {
          resolveQPosterFetch = resolve;
        });
        globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
          if (String(url).includes(`/api/schedule-posters?code=${codeQ}`)) {
            qPosterFetchStarted = true;
            await qFetchPaused;
            qPosterFetchCompleted = true;
          }
          return prevFetch(url as RequestInfo | URL, init);
        }) as typeof fetch;

        await act(async () => {
          navState.push(`/manual?code=${codeQ}`);
        });
        await act(async () => {
          await microtaskSampleReady;
          await slowPromise;
        });
        assert.equal(observedSamplesAfterCommit.length, 1, mode);
        assert.equal(observedSamplesAfterCommit[0]!.passiveEffectRanAtLayoutCommit, false, mode);
        // App.tsx's useLayoutEffect triggers a synchronous state update (cancelPosterOwnedSklandMutation),
        // so React flushes passive effects before async microtasks resume, while Q's poster fetch is still paused.
        assert.equal(observedSamplesAfterCommit[0]!.passiveEffectRanWhenSampled, true, mode);
        assert.equal(observedSamplesAfterCommit[0]!.qPosterFetchStartedWhenSampled, true, mode);
        assert.equal(observedSamplesAfterCommit[0]!.qPosterFetchCompletedWhenSampled, false, mode);
        assert.equal(observedSamplesAfterCommit[0]!.busy, false, mode);
        assert.equal(observedSamplesAfterCommit[0]!.selectedUid, "1001", mode);
        resolveQPosterFetch();
        globalThis.fetch = prevFetch;
        await act(async () => {
          await new Promise((r) => setTimeout(r, 40));
        });
        assert.equal(passiveEffectRanForQ, true, mode);
        assert.equal(qPosterFetchStarted, true, mode);
        assert.equal(qPosterFetchCompleted, true, mode);
        if (mode === "role") {
          assert.equal(observedSamplesAfterCommit[0]!.sourceName, null, mode);
          assert.equal(
            (latestCtx as { skland: { skland: { scheduleSnapshot: { sourceName: string } | null } } }).skland.skland.scheduleSnapshot,
            null,
            mode,
          );
        } else {
          // Late logout response was rejected, so original account sessionA stays intact rather than being wiped to null.
          assert.equal(observedSamplesAfterCommit[0]!.sourceName, "SklandRoleA", mode);
          assert.equal(
            (latestCtx as { skland: { skland: { scheduleSnapshot: { sourceName: string } | null } } }).skland.skland.scheduleSnapshot?.sourceName,
            "SklandRoleA",
            mode,
          );
        }
        assert.equal((latestCtx as { skland: { skland: { busy?: boolean } } }).skland.skland.busy, false, mode);

        await act(async () => {
          (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
          await new Promise((r) => setTimeout(r, 40));
        });
        const setupSnapshot = renderer!.root.findByType(SetupDialog).props.sklandSnapshot as { sourceName?: string } | null;
        assert.notEqual(setupSnapshot?.sourceName, "SklandRoleB", mode);
        assert.deepEqual((renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[]).map((e) => e.name), ["菲亚梅塔"], mode);
      } finally {
        if (renderer) {
          await act(async () => {
            renderer!.unmount();
          });
        }
      }
    }
  });
});
test("in-place poster document import on same URL rejects late skland role-switch snapshot from previous poster P", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    PosterWorkbench,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: makePersonalCalcResult("calc-diag-inplace-q"),
      activeShift: 0,
    }));
    persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox));

    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };
    const sessionB = {
      ...sessionA,
      accounts: [{ ...sessionA.accounts[0]!, selectedUid: "1002" }],
      scheduleSnapshot: {
        sourceName: "SklandRoleB",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorB", isDefault: false }],
        warnings: [],
        infrastructure: { storeTs: 1700000100, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        ...sessionA.statusSnapshot,
        player: { ...sessionA.statusSnapshot.player, uid: "1002", nickname: "DoctorB" },
      },
    };

    const boxP: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const boxQ: OperBoxEntry[] = [{ id: "char_fia", name: "菲亚梅塔", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }];
    const draftP = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, boxP),
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    const draftQ = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, boxQ),
      layout,
      shiftIndex: 0,
      roomId: "dorm_1",
      slotIndex: 0,
      operator: "菲亚梅塔",
    }).draft;
    const docP = createPosterDocument(layout, draftP, boxP);
    const docQ = createPosterDocument(layout, draftQ, boxQ);
    const codeP = "1111cccc0001";
    const codeQ = "2222dddd0002";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${codeP}`)) {
        return new Response(JSON.stringify({ document: docP }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (String(url).includes(`/api/schedule-posters?code=${codeQ}`)) {
        return new Response(JSON.stringify({ document: docQ }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;

    let resolveSlowSwitch!: (session: unknown) => void;
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
    (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = async () => sessionA;
    (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = () => new Promise((resolve) => {
      resolveSlowSwitch = resolve;
    });

    navState.pathname = "/manual";
    navState.search = `?code=${codeP}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${codeP}`,
      href: `http://localhost/manual?code=${codeP}`,
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // 1) Open Setup on poster P -> 重新同步 -> /skland -> start slow role switch
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/skland");

      let slowSwitchPromise!: Promise<void>;
      await act(async () => {
        const sk = (latestCtx as { skland: { skland: { onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
        slowSwitchPromise = sk.onRoleChange("sk1", "1002");
        await Promise.resolve();
      });

      // 2) Return to poster P via "继续配置布局", close SetupDialog
      await act(async () => {
        const continueBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("继续配置布局")));
        assert.ok(continueBtn);
        continueBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 50));
      });
      assert.equal(navState.pathname, "/manual");
      assert.equal(navState.search, `?code=${codeP}`);
      assert.equal(renderer!.root.findByType(SetupDialog).props.open, true);
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onSkip as () => void)();
        await Promise.resolve();
      });
      assert.equal(renderer!.root.findByType(SetupDialog).props.open, false);

      // 3) Import poster Q IN PLACE through PosterWorkbench (same URL ?code=P!)
      const codeInput = renderer!.root.findByType(PosterWorkbench).findAllByType("input").find(
        (input) => input.props.placeholder === "12 位作业码",
      );
      assert.ok(codeInput);
      await act(async () => {
        codeInput.props.onChange({ target: { value: codeQ } });
        await Promise.resolve();
      });
      const openCodeBtn = renderer!.root.findByType(PosterWorkbench).findAllByType("button").find(
        (b) => b.children.some((c) => String(c).includes("读取作业")),
      );
      assert.ok(openCodeBtn);
      await act(async () => {
        openCodeBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 50));
      });

      // URL did not change, but document is now Q!
      assert.equal(navState.search, `?code=${codeP}`);
      const importedDoc = renderer!.root.findByType(PosterWorkbench).props.document as ReturnType<typeof createPosterDocument>;
      assert.deepEqual(importedDoc.operators.map((e) => e.name), ["菲亚梅塔"]);

      // 4) Late role-switch snapshot from P arrives -> MUST be rejected!
      await act(async () => {
        resolveSlowSwitch(sessionB);
        await slowSwitchPromise;
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(
        (latestCtx as { skland: { skland: { scheduleSnapshot: { sourceName: string } | null } } }).skland.skland.scheduleSnapshot,
        null,
      );

      // 5) Opening SetupDialog on in-place Q refreshes authoritative sessionA (SklandRoleA) and MUST NOT expose P's late Role B snapshot!
      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await new Promise((r) => setTimeout(r, 40));
      });
      const qSetupSnapshot = renderer!.root.findByType(SetupDialog).props.sklandSnapshot as { sourceName?: string } | null;
      assert.notEqual(qSetupSnapshot?.sourceName, "SklandRoleB");
      assert.equal(qSetupSnapshot?.sourceName, "SklandRoleA");
      assert.deepEqual((renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[]).map((e) => e.name), ["菲亚梅塔"]);

      // 6) Re-entering /skland shows busy=false and original DoctorA (1001), personal Box untouched.
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/skland");
      assert.equal(renderer!.root.findByType(SklandStatus).props.busy, false);
      assert.equal((renderer!.root.findByType(SklandStatus).props.snapshot as { player: { uid: string } }).player.uid, "1001");
      const persisted = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(persisted.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("real navigation.ts keeps useRenderedPathname and useSearchParams aligned with committed matches while TanStack Router publishes location first", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const tempDir = await mkdtemp(path.join(root, ".navigation-sync-test-"));
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalSelf = (globalThis as Record<string, unknown>).self;
  const originalScrollTo = (globalThis as Record<string, unknown>).scrollTo;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).document = {
    visibilityState: "visible",
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as Record<string, unknown>).window = {
    location: { pathname: "/manual", search: "?code=aaaa11110001", href: "http://localhost/manual?code=aaaa11110001" },
    addEventListener: () => {},
    removeEventListener: () => {},
    scrollTo: () => {},
  };
  (globalThis as Record<string, unknown>).self = globalThis.window;
  (globalThis as Record<string, unknown>).scrollTo = () => {};
  try {
    const entry = path.join(tempDir, "bundle.cjs");
    const isServerClientPath = path.join(root, "../../node_modules/@tanstack/router-core/dist/esm/isServer/client.js");
    await build({
      stdin: {
        contents: `
          export { usePathname, useRenderedPathname, useSearchParams, useRouter } from ${JSON.stringify(path.join(root, "src/navigation.ts"))};
          export { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
        `,
        resolveDir: root,
        loader: "ts",
      },
      outfile: entry,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["react", "react-dom", "react-test-renderer", "react/jsx-runtime", "react/jsx-dev-runtime"],
      jsx: "automatic",
      plugins: [
        {
          name: "tanstack-client-is-server",
          setup(builder) {
            builder.onResolve({ filter: /^@tanstack\/router-core\/isServer$/ }, () => ({
              path: isServerClientPath,
            }));
          },
        },
      ],
    });
    const {
      usePathname,
      useRenderedPathname,
      useSearchParams,
      useRouter,
      createMemoryHistory,
      createRootRoute,
      createRoute,
      createRouter,
      Outlet,
      RouterProvider,
    } = await import(pathToFileURL(entry).href);

    let resolveSklandLoader!: () => void;
    let sklandLoaderStarted = false;
    const snapshots: Array<{ renderedPathname: string; code: string | null; q: string | null; status: string | null; locationPathname: string }> = [];

    function Probe() {
      const renderedPathname = useRenderedPathname();
      const locationPathname = usePathname();
      const searchParams = useSearchParams();
      snapshots.push({
        renderedPathname,
        code: searchParams.get("code"),
        q: searchParams.get("q"),
        status: searchParams.get("status"),
        locationPathname,
      });
      return null;
    }

    const rootRoute = createRootRoute({
      component: () => React.createElement(React.Fragment, null, React.createElement(Probe), React.createElement(Outlet)),
    });
    const manualRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/manual",
      component: () => null,
    });
    const sklandRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/skland",
      loader: () => {
        sklandLoaderStarted = true;
        return new Promise<void>((resolve) => {
          resolveSklandLoader = resolve;
        });
      },
      component: () => null,
    });
    const issuesRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/admin/issues",
      validateSearch: (search: Record<string, unknown>) => ({
        q: typeof search.q === "string" ? search.q : undefined,
        status: typeof search.status === "string" ? search.status : undefined,
      }),
      component: () => null,
    });
    const routeTree = rootRoute.addChildren([manualRoute, sklandRoute, issuesRoute]);
    const history = createMemoryHistory({ initialEntries: ["/manual?code=aaaa11110001"] });
    const router = createRouter({ routeTree, history, defaultPreload: false });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        await router.load();
        renderer = create(React.createElement(RouterProvider, { router }));
        await Promise.resolve();
      });

      assert.equal(snapshots.at(-1)?.renderedPathname, "/manual");
      assert.equal(snapshots.at(-1)?.code, "aaaa11110001");

      let navPromise!: Promise<void>;
      await act(async () => {
        navPromise = router.navigate({ href: "/skland" });
        await new Promise((r) => setTimeout(r, 20));
      });

      // TanStack Router already updated router.state.location to /skland (searchStr=""),
      // while matches are still pending /manual?code=aaaa11110001.
      assert.equal(sklandLoaderStarted, true);
      assert.equal(router.state.location.pathname, "/skland");
      assert.equal(router.state.location.searchStr, "");
      assert.equal(snapshots.at(-1)?.locationPathname, "/skland");
      assert.equal(snapshots.at(-1)?.renderedPathname, "/manual");
      assert.equal(snapshots.at(-1)?.code, "aaaa11110001");
      assert.ok(!snapshots.some((s) => s.renderedPathname === "/manual" && s.code === null));

      await act(async () => {
        resolveSklandLoader();
        await navPromise;
        await Promise.resolve();
      });
      assert.equal(snapshots.at(-1)?.renderedPathname, "/skland");
      assert.equal(snapshots.at(-1)?.code, null);

      // Admin issues validateSearch keeps string query params; verify useSearchParams reflects them on navigation.
      await act(async () => {
        await router.navigate({ href: "/admin/issues?q=worker&status=fixed" });
        await Promise.resolve();
      });
      assert.equal(snapshots.at(-1)?.renderedPathname, "/admin/issues");
      assert.equal(snapshots.at(-1)?.q, "worker");
      assert.equal(snapshots.at(-1)?.status, "fixed");
      assert.equal(typeof useRouter, "function");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  } finally {
    (globalThis as Record<string, unknown>).scrollTo = originalScrollTo;
    (globalThis as Record<string, unknown>).self = originalSelf;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("slow navigation from /manual?code=P to /skland after '重新同步' preserves poster sync across location-before-matches render", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SetupDialog,
    ManualSchedulePage,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: makePersonalCalcResult("calc-diag-slow-sync"),
      activeShift: 0,
    }));
    persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, personalBox));

    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: [{ id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };
    const sessionB = {
      ...sessionA,
      accounts: [{ ...sessionA.accounts[0]!, selectedUid: "1002" }],
      scheduleSnapshot: {
        sourceName: "SklandRoleB",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorB", isDefault: false }],
        warnings: [],
        infrastructure: { storeTs: 1700000100, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        ...sessionA.statusSnapshot,
        player: { ...sessionA.statusSnapshot.player, uid: "1002", nickname: "DoctorB" },
      },
    };
    const boxP: OperBoxEntry[] = [{ id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    const draftP = assignManualOperator({
      draft: reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, boxP),
      layout,
      shiftIndex: 0,
      roomId: "trade_1",
      slotIndex: 0,
      operator: "巫恋",
    }).draft;
    const docP = createPosterDocument(layout, draftP, boxP);
    const codeP = "aaaa11119999";
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(`/api/schedule-posters?code=${codeP}`)) {
        return { ok: true, json: async () => ({ document: docP }) } as Response;
      }
      throw new Error(`Unexpected fetch: ${String(url)}`);
    }) as typeof fetch;
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
    (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = async () => sessionA;
    let resolveRoleSwitch!: (session: unknown) => void;
    (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = () => new Promise((resolve) => {
      resolveRoleSwitch = resolve;
    });

    navState.pathname = "/manual";
    navState.search = `?code=${codeP}`;
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: `?code=${codeP}`,
      href: `http://localhost/manual?code=${codeP}`,
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      await act(async () => {
        (renderer!.root.findByType(ManualSchedulePage).props.onOpenSetup as () => void)();
        await Promise.resolve();
      });
      await act(async () => {
        const changeBtn = renderer!.root.findAllByType("button").find((b) => b.props["aria-controls"] === "setup-import-options");
        if (changeBtn && changeBtn.props["aria-expanded"] !== true) changeBtn.props.onClick();
        await Promise.resolve();
      });

      // Delay matches commit so location updates to /skland (search="") before matches leaves /manual?code=P.
      navState.delayNextCommit = true;
      await act(async () => {
        const syncBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("重新同步")));
        assert.ok(syncBtn);
        syncBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal((globalThis.window as { location: { pathname: string } }).location.pathname, "/skland");
      assert.equal(navState.pathname, "/manual");
      assert.ok(navState.commitPending);

      await act(async () => {
        navState.commitPending!();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/skland");
      assert.equal(renderer!.root.findByType(SklandStatus).props.applyLayoutDisabled, true);

      let switchPromise!: Promise<void>;
      await act(async () => {
        const sk = (latestCtx as { skland: { skland: { onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
        switchPromise = sk.onRoleChange("sk1", "1002");
        await Promise.resolve();
      });

      // Continue setup must still return to /manual?code=P (not open personal SetupDialog on /skland).
      await act(async () => {
        const continueBtn = renderer!.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes("继续配置布局")));
        assert.ok(continueBtn);
        continueBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/manual");
      assert.equal(navState.search, `?code=${codeP}`);
      assert.equal(renderer!.root.findByType(SetupDialog).props.open, true);
      assert.deepEqual((renderer!.root.findByType(SetupDialog).props.operbox as OperBoxEntry[]).map((e) => e.name), ["巫恋"]);

      await act(async () => {
        resolveRoleSwitch(sessionB);
        await switchPromise;
        await new Promise((r) => setTimeout(r, 40));
      });
      const persisted = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(persisted.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(persisted.result.diagnosticId, "calc-diag-slow-sync");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("personal skland role switch in flight is not cancelled by plain /manual and updates personal Box to B", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const initialSklandBox: OperBoxEntry[] = [
      { id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: initialSklandBox,
      sourceName: "SklandRoleA",
      boxSource: "skland",
      layoutDirty: false,
      layoutSource: "skland",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: makePersonalCalcResult("calc-diag-personal-switch"),
      activeShift: 0,
    }));
    persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, initialSklandBox));

    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: initialSklandBox,
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: initialSklandBox,
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };
    const sessionB = {
      ...sessionA,
      accounts: [{ ...sessionA.accounts[0]!, selectedUid: "1002" }],
      scheduleSnapshot: {
        sourceName: "SklandRoleB",
        operbox: [{ id: "char_sa", name: "银灰", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }],
        roles: [{ nickname: "DoctorB", isDefault: false }],
        warnings: [],
        infrastructure: { storeTs: 1700000100, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        ...sessionA.statusSnapshot,
        player: { ...sessionA.statusSnapshot.player, uid: "1002", nickname: "DoctorB" },
      },
    };

    let resolveRoleSwitch!: (session: unknown) => void;
    (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
    (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = async () => sessionA;
    (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = () => new Promise((resolve) => {
      resolveRoleSwitch = resolve;
    });

    navState.pathname = "/skland";
    navState.search = "";
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/skland",
      search: "",
      href: "http://localhost/skland",
    };

    let latestCtx = null as Record<string, unknown> | null;
    function RouteHost() {
      const pathname = useRenderedPathname();
      latestCtx = useWorkbench();
      if (pathname === "/skland") {
        const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
        return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
      }
      return React.createElement(ManualScheduleRoute);
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      let switchPromise!: Promise<void>;
      await act(async () => {
        const sk = (latestCtx as { skland: { skland: { onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
        switchPromise = sk.onRoleChange("sk1", "1002");
        await Promise.resolve();
      });

      // Enter plain /manual (triggers ManualScheduleRoute -> onPosterTargetCleared) while personal switch is in flight.
      await act(async () => {
        navState.push("/manual");
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(navState.pathname, "/manual");

      await act(async () => {
        resolveRoleSwitch(sessionB);
        await switchPromise;
        await new Promise((r) => setTimeout(r, 40));
      });

      const skAfter = (latestCtx as { skland: { skland: { scheduleSnapshot: { sourceName: string } | null; busy?: boolean } } }).skland.skland;
      assert.equal(skAfter.scheduleSnapshot?.sourceName, "SklandRoleB");
      assert.equal(skAfter.busy, false);
      assert.deepEqual(
        ((latestCtx as { manual: { operbox: OperBoxEntry[] | null } }).manual.operbox ?? []).map((e) => e.name),
        ["银灰"],
      );
      const persisted = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.deepEqual(persisted.operbox.map((e: OperBoxEntry) => e.name), ["银灰"]);

      await act(async () => {
        navState.push("/skland");
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal((renderer!.root.findByType(SklandStatus).props.snapshot as { player: { uid: string } }).player.uid, "1002");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("concurrent sklandFullRestore during failing role switch and failing fallback getSklandAccounts exits LoadingState", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    SklandStatus,
    useWorkbench,
    useRenderedPathname,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const initialSklandBox: OperBoxEntry[] = [
      { id: "char_ex", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 },
    ];
    const sessionA = {
      configured: true,
      authenticated: true,
      accounts: [{
        accountId: "sk1",
        selectedUid: "1001",
        credentialExpiresAt: 9999999999,
        roles: [
          { uid: "1001", nickname: "DoctorA", isDefault: true, channelName: "官服" },
          { uid: "1002", nickname: "DoctorB", isDefault: false, channelName: "官服" },
        ],
      }],
      activeAccountId: "sk1",
      bindingCount: 1,
      scheduleSnapshot: {
        sourceName: "SklandRoleA",
        operbox: initialSklandBox,
        roles: [{ nickname: "DoctorA", isDefault: true }],
        warnings: [],
        infrastructure: { storeTs: 1700000000, rooms: [], layoutLabel: "243", layoutSuggestion: layout },
      },
      statusSnapshot: {
        player: { uid: "1001", nickname: "DoctorA", registerTs: 1600000000, mainStageProgress: "14-1", secretary: null, subscriptionEnd: null, resume: "", sanity: { current: 100, max: 135, completeRecoveryTime: 1700010000 }, counts: { operators: 10, skins: 1, furniture: 1 } },
        progress: { recruit: [], routine: null, campaign: null, tower: null, rogue: null, activities: [], bossRush: [] },
        operators: [],
        skins: [],
        operbox: initialSklandBox,
        warnings: [],
        infrastructure: { currentTs: 1700000000, storeTs: 1700000000, labor: { value: 100, maxValue: 200, remainSecs: 3600 }, tiredOperators: [], rooms: [], training: null, layoutLabel: "243", layoutSuggestion: layout },
      },
    };

    for (const restoreSettlesFirst of [false, true]) {
      lsStore.set(SESSION_KEY_V5, JSON.stringify({
        version: 5,
        savedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        presetLabel: "243",
        layout,
        operbox: initialSklandBox,
        sourceName: "SklandRoleA",
        boxSource: "skland",
        layoutDirty: false,
        layoutSource: "skland",
        localLayoutBackup: null,
        rotationProfile: "abc_12_6_6",
        fiammettaEnabled: false,
        result: makePersonalCalcResult(`calc-diag-double-fail-${restoreSettlesFirst}`),
        activeShift: 0,
      }));
      persistManualScheduleDraft(localStorageMock, reconcileManualScheduleDraft(createManualScheduleDraft([8, 8, 8]), layout, initialSklandBox));

      let rejectRoleSwitch!: (error: unknown) => void;
      let rejectConcurrentRestore!: (error: unknown) => void;
      let rejectFallbackAccounts!: (error: unknown) => void;
      let accountsCallCount = 0;

      (globalThis as Record<string, unknown>).__TEST_SKLAND_SESSION__ = sessionA;
      (globalThis as Record<string, unknown>).__TEST_GET_SKLAND_ACCOUNTS__ = (mode?: string) => {
        if (mode === "summary") return Promise.resolve(sessionA);
        accountsCallCount += 1;
        if (accountsCallCount === 1) return Promise.resolve(sessionA);
        if (accountsCallCount === 2) {
          return new Promise((_, reject) => {
            rejectConcurrentRestore = reject;
          });
        }
        return new Promise((_, reject) => {
          rejectFallbackAccounts = reject;
        });
      };
      (globalThis as Record<string, unknown>).__TEST_SELECT_SKLAND_ROLE__ = () => new Promise((_, reject) => {
        rejectRoleSwitch = reject;
      });

      navState.pathname = "/skland";
      navState.search = "";
      (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
        pathname: "/skland",
        search: "",
        href: "http://localhost/skland",
      };

      let latestCtx = null as Record<string, unknown> | null;
      function RouteHost() {
        const pathname = useRenderedPathname();
        latestCtx = useWorkbench();
        if (pathname === "/skland") {
          const sk = (latestCtx as { skland: { skland: Record<string, unknown>; bindingSummary: unknown } }).skland;
          return React.createElement(SklandStatus, { ...sk.skland, bindingSummary: sk.bindingSummary });
        }
        if (pathname === "/gacha") {
          return React.createElement("div", { "data-gacha-page": "true" });
        }
        return React.createElement(ManualScheduleRoute);
      }

      let renderer: ReturnType<typeof create> | undefined;
      try {
        await act(async () => {
          renderer = create(
            React.createElement(
              IntlProvider,
              {
                locale: "zh-CN",
                messages,
                timeZone: "Asia/Shanghai",
                children: React.createElement(WorkbenchApp, null, React.createElement(RouteHost)),
              },
            ),
          );
          await new Promise((r) => setTimeout(r, 40));
        });

        // 1) Start personal role switch.
        let switchPromise!: Promise<void>;
        await act(async () => {
          const sk = (latestCtx as { skland: { skland: { onRoleChange: (a: string, u: string) => Promise<void> } } }).skland.skland;
          switchPromise = sk.onRoleChange("sk1", "1002");
          await Promise.resolve();
        });

        // 2) Navigate /skland -> /gacha -> /skland to start a concurrent sklandFullRestore (call #2).
        await act(async () => {
          navState.push("/gacha");
          await Promise.resolve();
        });
        await act(async () => {
          navState.push("/skland");
          await new Promise((r) => setTimeout(r, 20));
        });
        assert.equal(accountsCallCount, 2);
        assert.ok(renderer!.root.findAll((n) => n.props?.["data-skland-loading"] !== undefined).length > 0);
        assert.equal(renderer!.root.findByType(SklandStatus).props.sessionLoading, true);

        // 3) Role switch fails -> clears sklandFullRestore.current and fires fallback getSklandAccounts (call #3).
        await act(async () => {
          rejectRoleSwitch(new Error("role switch failed"));
          await new Promise((r) => setTimeout(r, 20));
        });
        assert.equal(accountsCallCount, 3);

        if (restoreSettlesFirst) {
          await act(async () => {
            rejectConcurrentRestore(new Error("concurrent restore failed"));
            await new Promise((r) => setTimeout(r, 20));
          });
          await act(async () => {
            rejectFallbackAccounts(new Error("fallback getSklandAccounts failed"));
            await switchPromise;
            await new Promise((r) => setTimeout(r, 40));
          });
        } else {
          await act(async () => {
            rejectFallbackAccounts(new Error("fallback getSklandAccounts failed"));
            await switchPromise;
            await new Promise((r) => setTimeout(r, 40));
          });
          // Must already exit LoadingState even before the superseded restore settles!
          assert.equal(renderer!.root.findAll((n) => n.props?.["data-skland-loading"] !== undefined).length, 0);
          assert.equal(renderer!.root.findByType(SklandStatus).props.sessionLoading, false);

          await act(async () => {
            rejectConcurrentRestore(new Error("concurrent restore failed"));
            await new Promise((r) => setTimeout(r, 20));
          });
        }

        assert.equal(renderer!.root.findAll((n) => n.props?.["data-skland-loading"] !== undefined).length, 0);
        assert.equal(renderer!.root.findByType(SklandStatus).props.sessionLoading, false);
        assert.equal(renderer!.root.findByType(SklandStatus).props.busy, false);
        assert.ok(renderer!.root.findByType(SklandStatus).props.error);
        assert.ok(renderer!.root.findAll((n) => n.props?.["data-skland-page"] !== undefined).length > 0);
      } finally {
        if (renderer) {
          await act(async () => {
            renderer!.unmount();
          });
        }
      }
    }
  });
});

test("real router.tsx getRouter() preserves scientific-notation hex code 1234567890e2 and numeric search strings without JSON.parse coercion", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const tempDir = await mkdtemp(path.join(root, ".router-search-test-"));
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalSelf = (globalThis as Record<string, unknown>).self;
  const originalScrollTo = (globalThis as Record<string, unknown>).scrollTo;
  const originalHistory = (globalThis as Record<string, unknown>).history;
  const originalAddEventListener = (globalThis as Record<string, unknown>).addEventListener;
  const originalRemoveEventListener = (globalThis as Record<string, unknown>).removeEventListener;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).document = {
    visibilityState: "visible",
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as Record<string, unknown>).window = {
    location: { pathname: "/manual", search: "?code=1234567890e2", href: "http://localhost/manual?code=1234567890e2" },
    history: { state: null, length: 1, pushState: () => {}, replaceState: () => {}, go: () => {}, back: () => {}, forward: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    scrollTo: () => {},
  };
  (globalThis as Record<string, unknown>).self = globalThis.window;
  (globalThis as Record<string, unknown>).history = (globalThis.window as { history: unknown }).history;
  (globalThis as Record<string, unknown>).addEventListener = () => {};
  (globalThis as Record<string, unknown>).removeEventListener = () => {};
  (globalThis as Record<string, unknown>).scrollTo = () => {};
  try {
    const entry = path.join(tempDir, "router-bundle.cjs");
    const isServerClientPath = path.join(root, "../../node_modules/@tanstack/router-core/dist/esm/isServer/client.js");
    const routeTreeStubPath = path.join(tempDir, "routeTree.stub.ts");
    const navPath = JSON.stringify(path.join(root, "src/navigation.ts"));
    await writeFile(
      routeTreeStubPath,
      `
        import React from "react";
        import { createRootRoute, createRoute, Outlet } from "@tanstack/react-router";
        import { useRenderedPathname, useSearchParams } from ${navPath};
        export const capturedSnapshots: Array<{
          pathname: string;
          code: string | null;
          q: string | null;
          offset: string | null;
          draft: string | null;
          validatedIssues?: { q?: string; offset?: string };
          validatedQuality?: { draft?: string };
        }> = [];
        let latestIssuesValidated: { q?: string; offset?: string } | undefined;
        let latestQualityValidated: { draft?: string } | undefined;
        function Probe() {
          const pathname = useRenderedPathname();
          const searchParams = useSearchParams();
          capturedSnapshots.push({
            pathname,
            code: searchParams.get("code"),
            q: searchParams.get("q"),
            offset: searchParams.get("offset"),
            draft: searchParams.get("draft"),
            validatedIssues: latestIssuesValidated,
            validatedQuality: latestQualityValidated,
          });
          return null;
        }
        const rootRoute = createRootRoute({
          component: () => React.createElement(React.Fragment, null, React.createElement(Probe), React.createElement(Outlet)),
        });
        const manualRoute = createRoute({
          getParentRoute: () => rootRoute,
          path: "/manual",
          component: () => null,
        });
        const issuesRoute = createRoute({
          getParentRoute: () => rootRoute,
          path: "/admin/issues",
          validateSearch: (search: Record<string, unknown>) => {
            latestIssuesValidated = {
              q: typeof search.q === "string" ? search.q : undefined,
              offset: typeof search.offset === "string" ? search.offset : undefined,
            };
            return latestIssuesValidated;
          },
          component: () => null,
        });
        const qualityRoute = createRoute({
          getParentRoute: () => rootRoute,
          path: "/admin/quality",
          validateSearch: (search: Record<string, unknown>) => {
            latestQualityValidated = {
              draft: typeof search.draft === "string" ? search.draft : undefined,
            };
            return latestQualityValidated;
          },
          component: () => null,
        });
        export const routeTree = rootRoute.addChildren([manualRoute, issuesRoute, qualityRoute]);
      `,
      "utf8",
    );
    await build({
      stdin: {
        contents: `
          export { getRouter } from ${JSON.stringify(path.join(root, "src/router.tsx"))};
          export { capturedSnapshots } from ${JSON.stringify(routeTreeStubPath)};
          export { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
        `,
        resolveDir: root,
        loader: "ts",
      },
      outfile: entry,
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["react", "react-dom", "react-test-renderer", "react/jsx-runtime", "react/jsx-dev-runtime"],
      jsx: "automatic",
      plugins: [
        {
          name: "tanstack-client-is-server",
          setup(builder) {
            builder.onResolve({ filter: /^@tanstack\/router-core\/isServer$/ }, () => ({
              path: isServerClientPath,
            }));
            builder.onResolve({ filter: /^\.\/routeTree\.gen$/ }, () => ({
              path: routeTreeStubPath,
            }));
          },
        },
      ],
    });
    const {
      getRouter,
      capturedSnapshots,
      createMemoryHistory,
      RouterProvider,
    } = await import(pathToFileURL(entry).href);

    const router = getRouter();
    router.update({ history: createMemoryHistory({ initialEntries: ["/manual?code=1234567890e2"] }) });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        await router.load();
        renderer = create(React.createElement(RouterProvider, { router }));
        await Promise.resolve();
      });

      const initialSnap = capturedSnapshots.at(-1);
      assert.equal(initialSnap?.pathname, "/manual");
      assert.equal(initialSnap?.code, "1234567890e2");
      assert.notEqual(initialSnap?.code, "123456789000");
      assert.equal(/^[a-f0-9]{12}$/.test(initialSnap?.code ?? ""), true);

      await act(async () => {
        await router.navigate({ href: "/admin/issues?q=12345&offset=10" });
        await Promise.resolve();
      });
      const issuesSnap = capturedSnapshots.at(-1);
      assert.equal(issuesSnap?.pathname, "/admin/issues");
      assert.equal(issuesSnap?.q, "12345");
      assert.equal(issuesSnap?.offset, "10");
      assert.deepEqual(issuesSnap?.validatedIssues, { q: "12345", offset: "10" });

      await act(async () => {
        await router.navigate({ href: "/admin/quality?draft=1234567890e2" });
        await Promise.resolve();
      });
      const qualitySnap = capturedSnapshots.at(-1);
      assert.equal(qualitySnap?.pathname, "/admin/quality");
      assert.equal(qualitySnap?.draft, "1234567890e2");
      assert.deepEqual(qualitySnap?.validatedQuality, { draft: "1234567890e2" });
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  } finally {
    (globalThis as Record<string, unknown>).scrollTo = originalScrollTo;
    (globalThis as Record<string, unknown>).addEventListener = originalAddEventListener;
    (globalThis as Record<string, unknown>).removeEventListener = originalRemoveEventListener;
    (globalThis as Record<string, unknown>).history = originalHistory;
    (globalThis as Record<string, unknown>).self = originalSelf;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("ManualSchedulePage applyDormBatch sets autofill=false and clears stale autofillSlots on draft and rows", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    ManualScheduleRoute,
    ManualSchedulePage,
    lsStore,
    localStorageMock,
    navState,
    messages,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
      { id: "char_danshu", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: personalBox,
      sourceName: "PersonalMaa.json",
      boxSource: "maa",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: null,
      activeShift: 0,
    }));
    const seededDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, personalBox);
    seededDraft.shifts[0]!.rooms.dorm_1 = {
      operators: ["巫恋", null, null, null, null],
      autofill: true,
      autofillSlots: [1, 3],
    };
    persistManualScheduleDraft(localStorageMock, seededDraft);

    navState.pathname = "/manual";
    navState.search = "";
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/manual",
      search: "",
      href: "http://localhost/manual",
    };

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(ManualScheduleRoute)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const page = renderer!.root.findByType(ManualSchedulePage);
      const boardBefore = page.find((n) => n.props?.["data-schedule-board"] === "true");
      const dormRowBefore = (boardBefore.props.rows as Array<{ roomId: string; autofill?: boolean; autofillSlotIndices?: number[] }>)
        .find((row) => row.roomId === "dorm_1");
      assert.equal(dormRowBefore?.autofill, true);
      assert.deepEqual(dormRowBefore?.autofillSlotIndices, [1, 3]);

      const batchBtn = page.findAllByType("button").find((b) =>
        b.children.some((c) => String(c).includes("宿舍安排")),
      );
      assert.ok(batchBtn);
      await act(async () => {
        batchBtn.props.onClick();
        await Promise.resolve();
      });

      const applyBtn = page.findAllByType("button").find((b) =>
        b.children.some((c) => String(c).includes("应用宿舍安排")),
      );
      assert.ok(applyBtn);
      await act(async () => {
        applyBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 30));
      });

      const boardAfter = page.find((n) => n.props?.["data-schedule-board"] === "true");
      const dormRowAfter = (boardAfter.props.rows as Array<{ roomId: string; autofill?: boolean; autofillSlotIndices?: number[] }>)
        .find((row) => row.roomId === "dorm_1");
      assert.equal(dormRowAfter?.autofill, false);
      assert.equal(dormRowAfter?.autofillSlotIndices, undefined);

      const persistedDraft = JSON.parse(localStorageMock.getItem(MANUAL_SCHEDULE_STORAGE_KEY)!) as {
        shifts: Array<{ rooms: Record<string, { autofill?: boolean; autofillSlots?: number[] }> }>;
      };
      assert.equal(persistedDraft.shifts[0]?.rooms.dorm_1?.autofill, false);
      assert.equal("autofillSlots" in (persistedDraft.shifts[0]?.rooms.dorm_1 ?? {}), false);
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    }
  });
});

test("R19 #3: ManualSchedulePage exportMaa surfaces backend ApiClientError, offline prompt, and non-Mower fallback without triggering download", async () => {
  const messagesByLocale = {
    en: await loadMessages("en"),
    "zh-TW": await loadMessages("zh-TW"),
    "zh-CN": await loadMessages("zh-CN"),
  } as const;

  await withWorkbenchAppHarness(async ({
    ManualSchedulePage,
    StubApiClientError,
  }) => {
    const personalBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    const cleanDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, personalBox);

    let downloadCalls = 0;
    const globalHooks = globalThis as Record<string, unknown>;
    const originalDownloadHook = globalHooks.__TEST_DOWNLOAD_JSON__;
    const originalExportHook = globalHooks.__TEST_EXPORT_SCHEDULE__;

    const baseProps = (
      draftOverride: ReturnType<typeof createManualScheduleDraft>,
      pageLayout: BaseBlueprint,
      resultOverride: ManualPlanResult | null = null,
    ) => ({
      persistDraft: false,
      layout: pageLayout,
      operbox: personalBox,
      authenticated: true,
      authPending: false,
      sourceName: "Personal Box",
      shiftDurations: [12, 12],
      shiftStartTime: "08:00",
      scheduleMode: "sequential",
      fiammettaEnabled: false,
      initialDraft: draftOverride,
      restorationReady: true,
      onInitialDraftConsumed: () => {},
      result: resultOverride,
      evaluationPending: false,
      onEvaluate: async () => undefined,
      onPaperEvaluate: async () => undefined,
      onRestoreEvaluation: () => {},
      onOpenCalculator: () => {},
      onShiftDurationsChange: () => {},
      onShiftStartTimeChange: () => {},
      onScheduleModeChange: () => {},
      onImportedLayoutChange: () => {},
      onFiammettaEnabledChange: () => {},
      onOpenSetup: () => {},
      strictMaaOperatorOrder: true,
      allowReplacementOperatorSort: false,
    });

    const getAlertText = (renderer: ReturnType<typeof create>) => {
      const alerts = renderer.root.findAll((node) => node.type === "p" && node.props?.role === "alert");
      return alerts.map((node) => node.children.map((c) => String(c)).join("")).join("\n");
    };

    try {
      for (const locale of ["en", "zh-TW", "zh-CN"] as const) {
        downloadCalls = 0;
        globalHooks.__TEST_DOWNLOAD_JSON__ = () => {
          downloadCalls += 1;
        };

        // 1. Online backend ApiClientError (422) surfaces exact backend message without triggering download or "offline" message.
        globalHooks.__TEST_EXPORT_SCHEDULE__ = async () => {
          throw new StubApiClientError({ code: "SCHEDULE_EXPORT_ERROR", message: "Shift 1 export conflict", retryable: false });
        };
        let backendErrorRenderer: ReturnType<typeof create> | undefined;
        try {
          await act(async () => {
            backendErrorRenderer = create(
              React.createElement(
                IntlProvider,
                {
                  locale,
                  messages: messagesByLocale[locale],
                  timeZone: "Asia/Shanghai",
                  children: React.createElement(ManualSchedulePage, baseProps(cleanDraft, layout)),
                },
              ),
            );
            await new Promise((r) => setTimeout(r, 20));
          });
          const exportLabel = (messagesByLocale[locale].components_pages_ManualSchedulePage as Record<string, string>).exportMaa!;
          const exportBtn = backendErrorRenderer!.root.findAllByType("button").find((b) =>
            b.children.some((c) => String(c).includes(exportLabel)),
          );
          assert.ok(exportBtn, `missing export button for ${locale}`);
          await act(async () => {
            exportBtn.props.onClick();
            await new Promise((r) => setTimeout(r, 10));
          });
          assert.equal(downloadCalls, 0);
          const backendAlert = getAlertText(backendErrorRenderer!);
          assert.match(backendAlert, /Shift 1 export conflict/);
          assert.doesNotMatch(backendAlert, /离线/);
        } finally {
          if (backendErrorRenderer) {
            await act(async () => { backendErrorRenderer!.unmount(); });
          }
        }

        // 2. Network TypeError offline failure surfaces offline prompt without downloading or falling back.
        globalHooks.__TEST_EXPORT_SCHEDULE__ = async () => {
          throw new TypeError("Failed to fetch");
        };
        let offlineRenderer: ReturnType<typeof create> | undefined;
        try {
          await act(async () => {
            offlineRenderer = create(
              React.createElement(
                IntlProvider,
                {
                  locale,
                  messages: messagesByLocale[locale],
                  timeZone: "Asia/Shanghai",
                  children: React.createElement(ManualSchedulePage, baseProps(cleanDraft, layout)),
                },
              ),
            );
            await new Promise((r) => setTimeout(r, 20));
          });
          const exportLabel = (messagesByLocale[locale].components_pages_ManualSchedulePage as Record<string, string>).exportMaa!;
          const exportBtn = offlineRenderer!.root.findAllByType("button").find((b) =>
            b.children.some((c) => String(c).includes(exportLabel)),
          );
          assert.ok(exportBtn);
          await act(async () => {
            exportBtn.props.onClick();
            await new Promise((r) => setTimeout(r, 10));
          });
          assert.equal(downloadCalls, 0);
          const expectedOffline = (messagesByLocale[locale].components_pages_ManualSchedulePage as Record<string, string>).offlineExportFailed!;
          assert.ok(getAlertText(offlineRenderer!).includes(expectedOffline), `expected localized offline error for ${locale}`);
        } finally {
          if (offlineRenderer) {
            await act(async () => { offlineRenderer!.unmount(); });
          }
        }

        // 3. Non-Error exception fallback renders MAA export failure in active locale, never Mower's facility/product copy.
        globalHooks.__TEST_EXPORT_SCHEDULE__ = async () => ({ maa_document: { plans: [] } });
        globalHooks.__TEST_DOWNLOAD_JSON__ = () => {
          throw "non-error-export-failure";
        };
        let fallbackRenderer: ReturnType<typeof create> | undefined;
        try {
          await act(async () => {
            fallbackRenderer = create(
              React.createElement(
                IntlProvider,
                {
                  locale,
                  messages: messagesByLocale[locale],
                  timeZone: "Asia/Shanghai",
                  children: React.createElement(ManualSchedulePage, baseProps(cleanDraft, layout)),
                },
              ),
            );
            await new Promise((r) => setTimeout(r, 20));
          });
          const exportLabel = (messagesByLocale[locale].components_pages_ManualSchedulePage as Record<string, string>).exportMaa!;
          const exportBtn = fallbackRenderer!.root.findAllByType("button").find((b) =>
            b.children.some((c) => String(c).includes(exportLabel)),
          );
          assert.ok(exportBtn);
          await act(async () => {
            exportBtn.props.onClick();
            await new Promise((r) => setTimeout(r, 10));
          });
          const fallbackAlert = getAlertText(fallbackRenderer!);
          assert.ok(fallbackAlert.length > 0);
          assert.doesNotMatch(fallbackAlert, /9 间|4 间|9 間|4 間|产物|產物|9 production rooms|4 dormitories|every factory/);
          if (locale === "en") {
            assert.match(fallbackAlert, /Could not export the MAA schedule/);
          } else if (locale === "zh-TW") {
            assert.match(fallbackAlert, /MAA 匯出失敗/);
          } else {
            assert.match(fallbackAlert, /MAA 导出失败/);
          }
        } finally {
          if (fallbackRenderer) {
            await act(async () => { fallbackRenderer!.unmount(); });
          }
        }
      }
    } finally {
      globalHooks.__TEST_DOWNLOAD_JSON__ = originalDownloadHook;
      globalHooks.__TEST_EXPORT_SCHEDULE__ = originalExportHook;
    }
  });
});

test("Wave 2 UI integrations: MoodSimulationPanel (#822/#830), ManualScheduleRoute (R4.2 inherit), CloudDataPanel (#828 pending/syncing guard), and useAccountCloudWorkspace (rotationSelection)", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tempDir = await mkdtemp(path.join(root, ".wave2-ui-test-"));
  const originalWindow = (globalThis as Record<string, unknown>).window;
  const originalLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  const originalActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const entry = path.join(tempDir, "bundle.mjs");
    await build({
      stdin: {
        contents: `
          export { default as MoodSimulationPanel } from ${JSON.stringify(path.join(root, "src/components/manual-mood/MoodSimulationPanel.tsx"))};
          export { ManualScheduleRoute } from ${JSON.stringify(path.join(root, "src/components/workbench/ManualScheduleRoute.tsx"))};
          export { WorkbenchContext } from ${JSON.stringify(path.join(root, "src/workbench-context.tsx"))};
          export { CloudDataPanel } from ${JSON.stringify(path.join(root, "src/components/cloud/CloudDataPanel.tsx"))};
          export { useAccountCloudWorkspace } from ${JSON.stringify(path.join(root, "src/components/cloud/useAccountCloudWorkspace.tsx"))};
        `,
        resolveDir: root,
        loader: "ts",
      },
      outfile: entry,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      jsx: "automatic",
      plugins: [
        {
          name: "wave2-ui-test-stubs",
          setup(builder) {
            builder.onResolve({ filter: /^react$/, namespace: "stub" }, (args) => ({ path: args.path, external: true }));
            builder.onResolve({ filter: /^@riic\/arknights-domain\/(.*)$/ }, (args) => {
              const sub = args.path.slice("@riic/arknights-domain/".length);
              if (sub === "i18n/localize") return { path: args.path, external: true };
              if (sub.startsWith("messages/")) return { path: path.join(root, "../../packages/arknights-domain", sub) };
              return { path: path.join(root, "../../packages/arknights-domain/src", sub.endsWith(".json") ? sub : `${sub}.ts`) };
            });
            builder.onResolve({ filter: /^@\/(.*)$/ }, (args) => {
              const sub = args.path.slice(2);
              const real = new Set([
                "manual-schedule",
                "manual-schedule-config",
                "manual-plan-result",
                "manual-evaluation-cache",
                "mood-view-store",
                "workbench-context",
                "schedule-poster-document",
                "schedule-poster-dorm",
                "schedule-poster-operators",
                "schedule-poster-storage",
                "poster-resource",
                "recycling-room",
                "schedule",
                "schedule-presentation",
                "agent-page-context",
                "agent-page-context-shared",
                "building-rooms",
                "cloud-sync",
                "mood-simulation/playback",
                "mood-simulation/presentation",
                "mood-simulation/settings",
                "mood-simulation/types",
                "manual-dorm-locks",
                "components/manual-mood/MoodSimulationPanel",
                "components/pages/ManualSchedulePage",
                "components/workbench/ManualScheduleRoute",
                "components/cloud/CloudDataPanel",
                "components/cloud/useAccountCloudWorkspace",
              ]);
              if (real.has(sub)) {
                const isTsx = sub.startsWith("components/") || sub === "workbench-context";
                return { path: path.join(root, "src", `${sub}.${isTsx ? "tsx" : "ts"}`) };
              }
              return { path: args.path, namespace: "stub" };
            });
            builder.onResolve({ filter: /^\.\/CloudDataSync$/ }, () => ({ path: "./CloudDataSync", namespace: "stub" }));
            builder.onResolve({ filter: /^(lucide-react|recharts|motion\/react)$/ }, (args) => ({ path: args.path, namespace: "stub" }));
            builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
              if (args.path === "@/i18n/features-client") {
                return { contents: `import { lazy } from "react"; export const lazyWithMessages = (loader) => lazy(loader);` };
              }
              if (args.path === "@/i18n/game-data-client") {
                return { contents: `export const useGameCatalog = () => ({ operators: {}, buildingSkills: {}, rooms: {} });` };
              }
              if (args.path === "@/i18n/game-data") {
                return { contents: `export const localizedOperatorName = (n) => n; export const localizedRoomTitle = (t) => t; export const localizedBuildingSkill = (_i,_l,f) => f;` };
              }
              if (args.path === "@/operatorPortraits") {
                return { contents: `export const BUILDING_SKILL_CATALOG = {}; export const OPERATOR_CATALOG = [{ id: "op_0", name: "但书", rarity: 5 }, { id: "op_3", name: "菲亚梅塔", rarity: 6 }]; export const operatorPortraitFor = () => null; export const operatorPresentationFor = () => ({ portrait: null, operator: null });` };
              }
              if (args.path === "@/hooks/use-mobile") return { contents: `export const useIsMobile = () => false;` };
              if (args.path === "@/download") return { contents: `export const downloadJson = () => {}; export const downloadText = () => {};` };
              if (args.path === "@/operation-error-presentation") return { contents: `export const localizedOperationError = (e) => e;` };
              if (args.path === "@/navigation") {
                return { contents: `export const useSearchParams = () => new URLSearchParams(globalThis.window?.location?.search ?? "");` };
              }
              if (args.path === "@/api") {
                return {
                  contents: `
                    export class ApiClientError extends Error {}
                    export const simulateMood = async () => { throw new Error("unused"); };
                    export const importSchedule = async () => { throw new Error("unused"); };
                    export const exportSchedule = async () => { throw new Error("unused"); };
                    export const getAccountDataConsent = async () => ({ current: true, cloudSyncEnabled: true, termsVersion: "1", privacyVersion: "1", acceptedAt: "2026-01-01T00:00:00Z", revokedAt: null });
                    export const getAccountSavedPlans = async () => globalThis.__TEST_SAVED_PLANS__ ?? { plans: [] };
                    export const deleteAccountSavedPlan = async () => {};
                    export const updateAccountSavedPlan = async () => {};
                    export const revokeAccountDataConsent = async () => {};
                  `,
                };
              }
              if (args.path === "./CloudDataSync") {
                return {
                  contents: `
                    import { createElement } from "react";
                    export const CloudDataSync = (props) => {
                      globalThis.__TEST_CLOUD_SYNC_PROPS__ = props;
                      return createElement("div", { "data-cloud-sync-stub": "true" });
                    };
                  `,
                };
              }
              return {
                contents: `
                  import { createElement } from "react";
                  const passthrough = ({ children, ...props }) => createElement("div", props, typeof children === "function" ? null : (children ?? null));
                  export default passthrough;
                  export const Button = ({ children, ...props }) => createElement("button", props, children ?? null);
                  export const Input = (props) => createElement("input", props);
                  export const Label = ({ children, ...props }) => createElement("label", props, children ?? null);
                  export const Switch = (props) => createElement("input", { type: "checkbox", ...props });
                  export const Skeleton = () => null;
                  export const SkeletonSuspense = ({ children }) => createElement("div", null, children ?? null);
                  export const ScrollArea = passthrough;
                  export const TooltipProvider = passthrough;
                  export const Dialog = ({ open, children }) => open ? createElement("div", null, children ?? null) : null;
                  export const DialogBody = passthrough;
                  export const DialogContent = passthrough;
                  export const DialogDescription = passthrough;
                  export const DialogFooter = passthrough;
                  export const DialogHeader = passthrough;
                  export const DialogTitle = passthrough;
                  export const Accordion = passthrough;
                  export const AccordionItem = passthrough;
                  export const AccordionPanel = passthrough;
                  export const AccordionTrigger = passthrough;
                  export const Alert = passthrough;
                  export const AlertDescription = passthrough;
                  export const HoldToConfirm = ({ children, ...props }) => createElement("div", props, children ?? null);
                  export const InfraTechnicalCard = passthrough;
                  export const InfraTechnicalHeading = passthrough;
                  export const Combobox = ({ value, inputValue, children }) => createElement("div", { "data-combobox-value": value && typeof value === "object" ? value.value : (value ?? ""), "data-combobox-label": inputValue ?? "" }, children ?? null);
                  export const ComboboxContent = passthrough;
                  export const ComboboxEmpty = passthrough;
                  export const ComboboxInput = (props) => createElement("input", props);
                  export const ComboboxItem = passthrough;
                  export const ComboboxList = passthrough;
                  export const Tabs = passthrough;
                  export const TabsList = passthrough;
                  export const TabsTrigger = ({ children, ...props }) => createElement("button", props, children ?? null);
                  export const ChartContainer = passthrough;
                  export const ChartLegend = () => null;
                  export const ChartLegendContent = () => null;
                  export const ChartTooltip = () => null;
                  export const ChartTooltipContent = () => null;
                  export const CartesianGrid = () => null;
                  export const Line = () => null;
                  export const LineChart = passthrough;
                  export const ReferenceArea = () => null;
                  export const ReferenceLine = () => null;
                  export const XAxis = () => null;
                  export const YAxis = () => null;
                  export const OperatorSlot = () => null;
                  export const ScheduleBoard = passthrough;
                  export const ShiftTabs = () => null;
                  export const FiammettaTargetChip = () => null;
                  export const DroneTargetPicker = () => null;
                  export const FileUploadDialog = ({ trigger }) => trigger ?? null;
                  export const ManualProductionSummary = passthrough;
                  export const PlanSupportSummary = () => null;
                  export const ManualScheduleRoomActions = () => null;
                  export const OperatorRarityFilter = () => null;
                  export const OperatorSearch = () => null;
                  export const Pagination = () => null;
                  export const SkillFilterRow = passthrough;
                  export const SkillRoomTagBar = () => null;
                  export const SkillTagBar = () => null;
                  export const MaaImportDialog = () => null;
                  export const PosterWorkbench = passthrough;
                  export const Cloud = () => null;
                  export const Pause = () => null;
                  export const Play = () => null;
                  export const RotateCcw = () => null;
                  export const ArrowLeft = () => null;
                  export const Download = () => null;
                  export const Ellipsis = () => null;
                  export const Lock = () => null;
                  export const LockOpen = () => null;
                  export const Search = () => null;
                  export const Settings2 = () => null;
                  export const Sparkles = () => null;
                  export const Trash2 = () => null;
                  export const Upload = () => null;
                  export const X = () => null;
                `,
              };
            });
          },
        },
      ],
    });

    const { MoodSimulationPanel, ManualScheduleRoute, WorkbenchContext, CloudDataPanel, useAccountCloudWorkspace } = await import(pathToFileURL(entry).href);
    const messages = await loadMessages("zh-CN");

    const lsStore = new Map<string, string>();
    const ssStore = new Map<string, string>();
    const makeStorage = (map: Map<string, string>) => ({
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, String(value)); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => { map.clear(); },
    });
    const localStorageMock = makeStorage(lsStore);
    const sessionStorageMock = makeStorage(ssStore);
    (globalThis as Record<string, unknown>).localStorage = localStorageMock;
    (globalThis as Record<string, unknown>).window = {
      location: { search: "", href: "http://localhost/manual" },
      localStorage: localStorageMock,
      sessionStorage: sessionStorageMock,
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
      matchMedia: () => ({ matches: false }),
    };

    // 1. MoodSimulationPanel: 36h draft shows 36:00 fallback total, and specified without target disables switch + shows noNamedTarget.
    const draft36 = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12, 12]), layout, operbox);
    let moodRenderer!: ReturnType<typeof create>;
    await act(async () => {
      moodRenderer = create(
        React.createElement(
          IntlProvider,
          {
            locale: "zh-CN",
            messages,
            timeZone: "Asia/Shanghai",
            children: React.createElement(MoodSimulationPanel, {
              layout,
              operbox,
              draft: draft36,
              fiammettaEnabled: true,
              onFiammettaEnabledChange: () => {},
              onTargetChange: () => {},
              renderBoard: () => null,
              settingsOpen: true,
              onSettingsOpenChange: () => {},
              authenticated: true,
              authPending: false,
              persistSettings: false,
              simulateRunner: () => new Promise(() => {}),
            }),
          },
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    const timeOutput = moodRenderer.root.find((n) => n.props["data-mood-time"] !== undefined);
    assert.match(timeOutput.children.join(""), /\+1d 20:00$/);
    const shift0Switch = moodRenderer.root.find((n) => n.type === "input" && n.props.type === "checkbox" && String(n.props.id).endsWith("-shift-0"));
    assert.equal(shift0Switch.props.checked, false);
    assert.equal(shift0Switch.props.disabled, true);
    const targetComboboxes = moodRenderer.root.findAll((n) => n.props["data-combobox-value"] === "");
    assert.ok(targetComboboxes.length >= 1);
    assert.ok(JSON.stringify(moodRenderer.toJSON()).includes("未指定干员"));
    await act(async () => { moodRenderer.unmount(); });

    // 2. ManualScheduleRoute R4.2 onInheritPersonalBox merges personal box training levels while keeping schedule & dormLocks.
    const posterDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
    posterDraft.dormLocks = ["0:夜莺"];
    const posterDoc = createPosterDocument(
      layout,
      assignManualOperator({ draft: posterDraft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "但书" }).draft,
      [{ id: "op_0", name: "但书", own: true, elite: 1, level: 30, potential: 1, rarity: 5 }],
    );
    const personalBox: OperBoxEntry[] = [{ id: "op_0", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 }];
    let workingBox: OperBoxEntry[] | null = null;
    ssStore.set(`${POSTER_HANDOFF_KEY}.manual`, JSON.stringify(posterDoc));
    let routeRenderer!: ReturnType<typeof create>;
    await act(async () => {
      routeRenderer = create(
        React.createElement(
          IntlProvider,
          {
            locale: "zh-CN",
            messages,
            timeZone: "Asia/Shanghai",
            children: React.createElement(
              WorkbenchContext.Provider,
              {
                value: {
                  inventory: { identityKey: "u1", pending: false },
                  healthOperators: [],
                  calculator: {},
                  training: {},
                  trainingPlanner: { operbox: personalBox, operators: [], identityKey: "u1" },
                  mastery: {},
                  recruitment: {},
                  account: { authenticated: true, pending: false },
                  settings: { value: {}, onChange: () => {} },
                  skland: null,
                  agent: { onPageContextChange: () => {} },
                  manual: {
                    layout,
                    operbox: workingBox ?? personalBox,
                    personalOperbox: personalBox,
                    authenticated: true,
                    authPending: false,
                    sourceName: "Personal",
                    shiftDurations: [12, 12],
                    shiftStartTime: "08:00",
                    scheduleMode: "sequential",
                    fiammettaEnabled: false,
                    initialDraft: null,
                    restorationReady: true,
                    onInitialDraftConsumed: () => {},
                    result: null,
                    evaluationPending: false,
                    onEvaluate: async () => undefined,
                    onPaperEvaluate: async () => undefined,
                    onRestoreEvaluation: () => {},
                    onOpenCalculator: () => {},
                    onShiftDurationsChange: () => {},
                    onShiftStartTimeChange: () => {},
                    onScheduleModeChange: () => {},
                    onImportedLayoutChange: () => {},
                    onFiammettaEnabledChange: () => {},
                    onOpenSetup: () => {},
                    onPosterWorkingBoxChange: (next: OperBoxEntry[] | null) => { workingBox = next; },
                    strictMaaOperatorOrder: false,
                    allowReplacementOperatorSort: false,
                  },
                } as never,
                children: React.createElement(React.Suspense, { fallback: null }, React.createElement(ManualScheduleRoute)),
              },
            ),
          },
        ),
      );
      await new Promise((r) => setTimeout(r, 80));
    });
    const inheritBtns = routeRenderer.root.findAll((n) => n.type === "button" && n.props["data-poster-inherit-personal-box"] !== undefined);
    assert.equal(inheritBtns.length, 1, `buttons=${routeRenderer.root.findAllByType("button").map(b => Object.keys(b.props).join(",")).join(" | ")} alerts=${routeRenderer.root.findAll(n => n.props?.role === "alert").map(a => a.children.join("")).join(";")} loading=${routeRenderer.root.findAll(n => n.props?.["data-manual-schedule-loading"] !== undefined).length}`);
    const inheritBtn = inheritBtns[0]!;
    await act(async () => {
      inheritBtn.props.onClick();
      await Promise.resolve();
    });
    const updatedWorkingBox = workingBox as OperBoxEntry[] | null;
    assert.ok(updatedWorkingBox);
    assert.equal(updatedWorkingBox.find((e) => e.name === "但书")?.elite, 2);
    assert.equal(updatedWorkingBox.find((e) => e.name === "但书")?.level, 80);
    await act(async () => { routeRenderer.unmount(); });

    // 3. CloudDataPanel disables "恢复" while syncStatus is "pending" or "syncing".
    (globalThis as Record<string, unknown>).__TEST_SAVED_PLANS__ = {
      plans: [{
        id: "plan-1",
        title: "Plan 1",
        pinned: false,
        updatedAt: "2026-01-01T00:00:00Z",
        result: { diagnosticId: "d1" },
        boxMatchesWorkspace: true,
        calculationContext: { presetLabel: "243", layout, rotationProfile: "abc_12_6_6", fiammettaEnabled: false },
      }],
    };
    for (const status of ["pending", "syncing", "synced"] as const) {
      let cloudRenderer!: ReturnType<typeof create>;
      await act(async () => {
        cloudRenderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(CloudDataPanel, {
                userId: "u1",
                syncStatus: status,
                onRestorePlan: () => {},
              }),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      const restoreBtn = cloudRenderer.root.find((n) => n.type === "button" && String(n.props["aria-label"] ?? "").includes("Plan 1") && n.children.some((c) => String(c).includes("恢复")));
      assert.equal(Boolean(restoreBtn.props.disabled), status !== "synced");
      await act(async () => { cloudRenderer.unmount(); });
    }

    // 4. useAccountCloudWorkspace passes rotationSelection to workspace & restores custom rotation through setRotationSelection.
    let latestSelection = "custom_zb_16_8";
    function HookProbe() {
      const [rotationSelection, setRotationSelection] = React.useState("custom_zb_16_8");
      latestSelection = rotationSelection;
      const ws = useAccountCloudWorkspace({
        userId: "u1",
        hasRestoredSession: true,
        hasLocalSession: false,
        preset: { label: "243", defaultRooms: {} } as never,
        setPreset: () => {},
        layout,
        setLayout: () => {},
        operbox: null,
        setOperbox: () => {},
        fileName: null,
        setFileName: () => {},
        boxSource: "sample",
        setBoxSource: () => {},
        layoutDirty: false,
        setLayoutDirty: () => {},
        layoutSource: "local",
        setLayoutSource: () => {},
        localLayoutBackup: null,
        setLocalLayoutBackup: () => {},
        rotationProfile: "abc_12_6_6",
        setRotationProfile: () => {},
        rotationSelection,
        setRotationSelection,
        fiammettaEnabled: false,
        setFiammettaEnabled: () => {},
        result: null,
        setResult: () => {},
        activeShift: 0,
        setActiveShift: () => {},
      });
      return ws.syncElement;
    }
    let hookRenderer!: ReturnType<typeof create>;
    await act(async () => {
      hookRenderer = create(React.createElement(HookProbe));
      await Promise.resolve();
    });
    const syncProps = (globalThis as Record<string, unknown>).__TEST_CLOUD_SYNC_PROPS__ as {
      workspace: { state: { rotationProfile: string } };
      onApply: (cloud: unknown) => void;
    };
    assert.equal(syncProps.workspace.state.rotationProfile, "custom_zb_16_8");
    await act(async () => {
      syncProps.onApply({
        exists: true,
        revision: 2,
        updatedAt: "2026-01-01T00:00:00Z",
        state: {
          presetLabel: "243",
          layout,
          sourceName: null,
          boxSource: "sample",
          layoutDirty: false,
          layoutSource: "local",
          localLayoutBackup: null,
          rotationProfile: "custom_zb_12_12",
          fiammettaEnabled: false,
          activeShift: 0,
        },
        operbox: null,
        result: null,
      });
      await Promise.resolve();
    });
    assert.equal(latestSelection, "custom_zb_12_12");
    await act(async () => { hookRenderer.unmount(); });
  } finally {
    (globalThis as Record<string, unknown>).window = originalWindow;
    (globalThis as Record<string, unknown>).localStorage = originalLocalStorage;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = originalActEnv;
    delete (globalThis as Record<string, unknown>).__TEST_SAVED_PLANS__;
    delete (globalThis as Record<string, unknown>).__TEST_CLOUD_SYNC_PROPS__;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("#828: App keeps canonicalResult pure under withDefaultDormAutofill/swaps, atomically promotes trial upgrades, and discards stale in-flight upgrade simulations", async () => {
  await withWorkbenchAppHarness(async ({
    WorkbenchApp,
    SetupDialog,
    useWorkbench,
    lsStore,
    navState,
    messages,
  }) => {
    const baseResult = makePersonalCalcResult("calc-baseline-sample");
    baseResult.schedule.shifts[0]!.rooms = [
      {
        room_id: "dorm_1",
        facility: "dormitory",
        level: 5,
        slots: [{ operator: "夜莺" }],
        candidates: ["砾"],
        autofill: false,
      },
    ];
    const trialResult = makePersonalCalcResult("calc-trial-promoted");
    const staleTrialResult = makePersonalCalcResult("calc-trial-stale");

    const sampleBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 1, level: 50, potential: 1, rarity: 5 },
    ];
    const trialBox: OperBoxEntry[] = [
      { id: "char_personal", name: "但书", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];
    const staleBox: OperBoxEntry[] = [
      { id: "char_stale", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
    ];

    lsStore.set(SESSION_KEY_V5, JSON.stringify({
      version: 5,
      savedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      presetLabel: "243",
      layout,
      operbox: sampleBox,
      sourceName: "sample.json",
      boxSource: "sample",
      layoutDirty: false,
      layoutSource: "local",
      localLayoutBackup: null,
      rotationProfile: "abc_12_6_6",
      fiammettaEnabled: false,
      result: baseResult,
      activeShift: 0,
    }));
    navState.pathname = "/calculator";
    navState.search = "";
    (globalThis.window as { location: { pathname: string; search: string; href: string } }).location = {
      pathname: "/calculator",
      search: "",
      href: "http://localhost/calculator",
    };

    let latestCtx: Record<string, unknown> | null = null;
    function CalcHost() {
      latestCtx = useWorkbench();
      return null;
    }

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "zh-CN",
              messages,
              timeZone: "Asia/Shanghai",
              children: React.createElement(WorkbenchApp, null, React.createElement(CalcHost)),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const calc = () => (latestCtx as {
        calculator: {
          result: { diagnosticId: string; schedule: ContractScheduleModel } | null;
          scheduleResult: { diagnosticId: string } | null;
          upgradeComparison: { trial: { diagnosticId: string } } | null;
          scheduleVariant: "baseline" | "trial";
          onScheduleVariantChange: (variant: "baseline" | "trial") => void;
          onSimulateUpgrades: (box: OperBoxEntry[]) => Promise<unknown>;
          onOpenSetup: () => void;
        };
      });

      // 1) Display result has withDefaultDormAutofill, while persisted canonicalResult preserves original candidates & autofill=false.
      assert.equal(calc().calculator.result?.schedule.shifts[0]?.rooms.find((r) => r.facility === "dormitory")?.autofill, true);
      const persistedBefore = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.equal(persistedBefore.result?.diagnosticId, "calc-baseline-sample");
      const persistedDorm = persistedBefore.result?.schedule?.shifts?.[0]?.rooms?.find((r: { facility: string }) => r.facility === "dormitory");
      assert.equal(persistedDorm?.autofill, false);
      assert.deepEqual(persistedDorm?.candidates, ["砾"]);

      // 2) Atomic upgrade simulation promotes trial result -> canonicalResult, demotes baseline -> memory-only comparisonBaseline, and upgrades boxSource "sample" -> "maa".
      (globalThis as Record<string, unknown>).__TEST_COMPUTE_PLAN__ = async () => trialResult;
      await act(async () => {
        await calc().calculator.onSimulateUpgrades(trialBox);
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(calc().calculator.scheduleVariant, "trial");
      assert.equal(calc().calculator.upgradeComparison?.trial.diagnosticId, "calc-trial-promoted");
      assert.equal(calc().calculator.scheduleResult?.diagnosticId, "calc-trial-promoted");
      const persistedAfterPromote = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.equal(persistedAfterPromote.boxSource, "maa");
      assert.deepEqual(persistedAfterPromote.operbox.map((e: OperBoxEntry) => e.name), ["但书"]);
      assert.equal(persistedAfterPromote.operbox[0]?.elite, 2);
      assert.equal(persistedAfterPromote.result?.diagnosticId, "calc-trial-promoted");

      // Switching UI variant to "baseline" shows demoted baseline in memory without overwriting persisted canonicalResult.
      await act(async () => {
        calc().calculator.onScheduleVariantChange("baseline");
        await Promise.resolve();
      });
      assert.equal(calc().calculator.scheduleResult?.diagnosticId, "calc-baseline-sample");
      assert.equal(JSON.parse(lsStore.get(SESSION_KEY_V5)!).result?.diagnosticId, "calc-trial-promoted");

      // 3) Stale in-flight upgrade simulation must NOT overwrite workspace after a workspace mutation (workspaceMutationEpochRef guard).
      let resolveStale!: (value: unknown) => void;
      (globalThis as Record<string, unknown>).__TEST_COMPUTE_PLAN__ = () => new Promise((resolve) => {
        resolveStale = resolve;
      });
      let stalePromise!: Promise<unknown>;
      await act(async () => {
        stalePromise = calc().calculator.onSimulateUpgrades(staleBox);
        await Promise.resolve();
      });
      await act(async () => {
        calc().calculator.onOpenSetup();
        await new Promise((r) => setTimeout(r, 20));
      });
      await act(async () => {
        (renderer!.root.findByType(SetupDialog).props.onFiammettaEnabledChange as (enabled: boolean) => void)(true);
        await Promise.resolve();
      });
      await act(async () => {
        resolveStale(staleTrialResult);
        await stalePromise;
        await new Promise((r) => setTimeout(r, 20));
      });
      const persistedAfterRace = JSON.parse(lsStore.get(SESSION_KEY_V5)!);
      assert.equal(persistedAfterRace.result, null);
      assert.equal(persistedAfterRace.operbox[0]?.name, "但书");
      assert.equal(persistedAfterRace.fiammettaEnabled, true);
    } finally {
      delete (globalThis as Record<string, unknown>).__TEST_COMPUTE_PLAN__;
      if (renderer) {
        await act(async () => { renderer!.unmount(); });
      }
    }
  });
});

test("mood playback restores the cached A result when switching back during B", async () => {
  const { createMoodPlayback, moodPlaybackReducer } = await import("./mood-simulation/playback.ts");
  const inputA = { calculationKey: "A", scheduleKey: "same-schedule", activeShift: 0 };
  const resultA = { total: 24, segments: [] };
  const ready = moodPlaybackReducer(createMoodPlayback(inputA), { type: "result", calculationKey: "A", result: resultA });
  const inputB = { ...inputA, calculationKey: "B" };
  const pending = moodPlaybackReducer(ready, { type: "input", input: inputB });
  assert.equal(pending.status, "pending");
  const queued = moodPlaybackReducer(pending, { type: "toggle", fromEditor: true });
  assert.equal(queued.pendingAutoPlay, true);
  const restored = moodPlaybackReducer(queued, { type: "input", input: inputA });
  assert.equal(restored.status, "ready");
  assert.equal(restored.result, resultA);
  assert.equal(restored.pendingAutoPlay, false);
  assert.equal(moodPlaybackReducer(restored, { type: "result", calculationKey: "B", result: { total: 48, segments: [] } }), restored);

  const idle = moodPlaybackReducer(restored, { type: "idle" });
  assert.equal(idle.status, "idle");
  assert.equal(moodPlaybackReducer(idle, { type: "reuse", calculationKey: "B" }), idle);
  assert.equal(moodPlaybackReducer(idle, { type: "reuse", calculationKey: "A" }).status, "ready");
});

test("mood playback clears an idle editor auth block after login", async () => {
  const { createMoodPlayback, moodPlaybackReducer } = await import("./mood-simulation/playback.ts");
  const input = { calculationKey: "editor", scheduleKey: "editor", activeShift: 0 };
  const state = createMoodPlayback(input, { deferred: true });
  const blocked = moodPlaybackReducer(state, { type: "blocked", calculationKey: "editor", reason: "auth" });
  const idle = moodPlaybackReducer(blocked, { type: "idle", clearAuthBlock: false });
  assert.equal(idle.blockedReason, "auth");
  assert.equal(idle.error, "@mood:auth");
  const loggedIn = moodPlaybackReducer(idle, { type: "idle", clearAuthBlock: true });
  assert.equal(loggedIn.status, "idle");
  assert.equal(loggedIn.blockedReason, null);
  assert.equal(loggedIn.error, null);

  const offline = moodPlaybackReducer(state, { type: "blocked", calculationKey: "editor", reason: "offline" });
  assert.equal(moodPlaybackReducer(offline, { type: "idle", clearAuthBlock: true }).blockedReason, "offline");
});

test("MoodSimulationPanel keeps both shift layers mounted and swaps their visibility on timeline seek", { timeout: 10_000 }, async () => {
  const messages = await loadMessages("zh-CN");
  const draft = reconcileManualScheduleDraft(createManualScheduleDraft([1, 1]), layout, operbox);

  await withWorkbenchAppHarness(async ({ MoodSimulationPanel }) => {
    let notifyRequest!: () => void;
    const requested = new Promise<void>((resolve) => { notifyRequest = resolve; });
    const simulateRunner = async ({ input_version }: { input_version: string }): Promise<MoodSimulateV2Response> => {
      notifyRequest();
      return {
        ...makeMoodRes(input_version, 2),
        room_segments: [
          { start: 0, end: 1, cycle: 0, shift: 0, rooms: [] },
          { start: 1, end: 2, cycle: 0, shift: 1, rooms: [] },
        ],
      };
    };
    const slider = {
      value: "0",
      get valueAsNumber() { return Number(this.value); },
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        React.createElement(IntlProvider, {
          locale: "zh-CN",
          messages,
          timeZone: "Asia/Shanghai",
          children: React.createElement(MoodSimulationPanel, {
            layout,
            operbox,
            draft,
            fiammettaEnabled: false,
            onFiammettaEnabledChange: () => {},
            onTargetChange: () => {},
            renderBoard: (simulation: { shift: number } | null) => simulation
              ? React.createElement("div", { "data-mood-test-shift": simulation.shift })
              : null,
            settingsOpen: false,
            onSettingsOpenChange: () => {},
            authenticated: true,
            authPending: false,
            persistSettings: false,
            simulateRunner,
          }),
        }),
        {
          createNodeMock: (element) => {
            if (element.type !== "input") return null;
            const props = element.props as React.InputHTMLAttributes<HTMLInputElement>;
            return props.type === "range" ? slider : null;
          },
        },
      );
    });

    try {
      const tabs = renderer.root.find((node) => node.type === "div" && node.props.value === "edit" && typeof node.props.onValueChange === "function");
      await act(async () => { tabs.props.onValueChange("simulation"); });
      await act(async () => { await requested; });

      const boards = () => renderer.root.findAll((node) => node.props["data-mood-test-shift"] !== undefined);
      const initialBoards = boards();
      assert.deepEqual(initialBoards.map((board) => board.props["data-mood-test-shift"]), [0, 1]);
      const [firstBoard, secondBoard] = initialBoards;
      const firstLayer = firstBoard.parent;
      const secondLayer = secondBoard.parent;
      assert.ok(firstLayer && secondLayer);
      assert.equal(firstLayer.parent, secondLayer.parent);

      const assertVisibility = (layer: typeof firstLayer, active: boolean) => {
        assert.equal(Boolean(layer.props.hidden), !active);
        assert.equal(layer.props["aria-hidden"], !active);
        if (active) assert.notEqual(layer.props.style?.display, "none");
        else assert.equal(layer.props.style?.display, "none");
      };
      assertVisibility(firstLayer, true);
      assertVisibility(secondLayer, false);

      const timeline = renderer.root.find((node) => node.type === "input" && node.props.type === "range");
      assert.equal(timeline.props.disabled, false);
      await act(async () => {
        for (let step = 0; step < 4; step += 1) {
          timeline.props.onKeyDown({ key: "ArrowRight", currentTarget: slider, preventDefault: () => {} });
        }
      });
      assert.equal(slider.valueAsNumber, 1);

      const currentBoards = boards();
      assert.equal(currentBoards.length, 2);
      assert.equal(currentBoards[0], firstBoard);
      assert.equal(currentBoards[1], secondBoard);
      assert.equal(currentBoards[0].parent, firstLayer);
      assert.equal(currentBoards[1].parent, secondLayer);
      assertVisibility(firstLayer, false);
      assertVisibility(secondLayer, true);
    } finally {
      await act(async () => { renderer.unmount(); });
    }
  });
});

test("mood playback reducer, MoodSimulationPanel, Fiammetta picker scope, multi-cycle sync, prepareMaaImport errors, and POSTER_WORKING_COPY_KEY F5 restore", async () => {
  const {
    createMoodPlayback,
    moodPlaybackInput,
    moodPlaybackReducer,
  } = await import("./mood-simulation/playback.ts");
  const { MOOD_STORAGE_KEY } = await import("./mood-simulation/settings.ts");
  const { POSTER_WORKING_COPY_KEY } = await import("./schedule-poster-storage.ts");
  const { createPosterDocument } = await import("./schedule-poster-document.ts");

  // 1. Pure playback reducer: enters at activeShift, keeps cursor on non-schedule recalc, preserves result on pending & offline.
  const twoShiftDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, operbox);
  twoShiftDraft.activeShift = 1;
  const baseInput = moodPlaybackInput({
    layout,
    operbox,
    draft: twoShiftDraft,
    settings: defaultMoodSettings(),
    fiammettaEnabled: false,
  });
  let pb = createMoodPlayback(baseInput);
  const simResult = {
    total: 24,
    segments: [
      { start: 0, end: 12, cycle: 0, shift: 0, rooms: {} },
      { start: 12, end: 24, cycle: 0, shift: 1, rooms: {} },
    ],
  };
  pb = moodPlaybackReducer(pb, { type: "result", calculationKey: baseInput.calculationKey, result: simResult });
  assert.equal(pb.cursor, 12);

  // Seek inside shift 1, then trigger non-schedule settings change (cycles 1 -> 2): cursor stays at 15 while pending and after result.
  pb = moodPlaybackReducer(pb, { type: "seek", time: 15 });
  assert.equal(pb.cursor, 15);
  const nextInput = moodPlaybackInput({
    layout,
    operbox,
    draft: twoShiftDraft,
    settings: { ...defaultMoodSettings(), cycles: 2 },
    fiammettaEnabled: false,
  });
  pb = moodPlaybackReducer(pb, { type: "input", input: nextInput });
  assert.equal(pb.status, "pending");
  assert.equal(pb.result, simResult);
  assert.equal(pb.cursor, 15);
  const simResult2 = {
    total: 48,
    segments: [
      ...simResult.segments,
      { start: 24, end: 36, cycle: 1, shift: 0, rooms: {} },
      { start: 36, end: 48, cycle: 1, shift: 1, rooms: {} },
    ],
  };
  pb = moodPlaybackReducer(pb, { type: "result", calculationKey: nextInput.calculationKey, result: simResult2 });
  assert.equal(pb.cursor, 15);

  // Offline keeps existing result; auth clears result.
  const offlinePb = moodPlaybackReducer(pb, { type: "blocked", calculationKey: nextInput.calculationKey, reason: "offline" });
  assert.equal(offlinePb.result, simResult2);
  const authPb = moodPlaybackReducer(pb, { type: "blocked", calculationKey: nextInput.calculationKey, reason: "auth" });
  assert.equal(authPb.result, null);

  // 2. UI integration inside withWorkbenchAppHarness.
  const messagesEn = await loadMessages("en");
  const messagesZh = await loadMessages("zh-CN");
  await withWorkbenchAppHarness(async ({
    ManualSchedulePage,
    MoodSimulationPanel,
    StubApiClientError,
  }) => {
    const fullBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
      { id: "char_nightingale", name: "夜莺", own: true, elite: 2, level: 80, potential: 1, rarity: 6 },
      { id: "char_fiammetta", name: "菲亚梅塔", own: true, elite: 2, level: 80, potential: 1, rarity: 6 },
      { id: "char_gravel", name: "砾", own: true, elite: 2, level: 60, potential: 1, rarity: 4 },
    ];
    let lockedDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12]), layout, fullBox);
    lockedDraft = assignManualOperator({ draft: lockedDraft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "巫恋" }).draft;
    lockedDraft = assignManualOperator({ draft: lockedDraft, layout, shiftIndex: 0, roomId: "dorm_1", slotIndex: 0, operator: "夜莺" }).draft;
    lockedDraft = {
      ...lockedDraft,
      fiammettaEnabled: true,
      dormLocks: ["0:0:夜莺"],
      dormSlotLocks: [{ roomId: "dorm_1", slotIndex: 0, fromShift: 0, operator: "夜莺" }],
    };
    lockedDraft = reconcileManualScheduleDraft(lockedDraft, layout, fullBox);
    // 2a. MoodSimulationPanel: keep result during pending, render readable effectiveDormLocks & general warnings, and reset Fiammetta enabled on mode switch (#822).
    let resolveSecond!: (res: MoodSimulateV2Response) => void;
    let resolveThird!: (res: MoodSimulateV2Response) => void;
    let thirdSignal: AbortSignal | undefined;
    let simCall = 0;
    const makeMoodResponse = (inputVersion: string, warnings: string[]): MoodSimulateV2Response => ({
      ...makeMoodRes(inputVersion, 24),
      elapsed_ms: 1,
      operators: ["巫恋", "夜莺", "菲亚梅塔"],
      rooms: ["trade_1", "dorm_1"],
      room_segments: [
        { start: 0, end: 12, cycle: 0, shift: 0, rooms: [[0, [0]], [1, [1]]] },
        { start: 12, end: 24, cycle: 0, shift: 1, rooms: [] },
      ],
      tracks: [{ op: 0, pieces: [[0, 12, 24, 12, 0], [12, 24, 12, 12, 0]] }],
      effective_dorm_locks: ["0:0:夜莺"],
      warnings,
    });
    let resolveFirstCalled!: () => void;
    const firstCalled = new Promise<void>((resolve) => { resolveFirstCalled = resolve; });
    let resolveSecondCalled!: () => void;
    const secondCalled = new Promise<void>((resolve) => { resolveSecondCalled = resolve; });
    let lastInputVersion = "v1:2";
    let resolveThirdCalled!: () => void;
    const thirdCalled = new Promise<void>((resolve) => { resolveThirdCalled = resolve; });
    const simRunner = async (payload: { input_version: string }, options?: { signal?: AbortSignal }): Promise<MoodSimulateV2Response> => {
      simCall += 1;
      lastInputVersion = payload.input_version;
      if (simCall === 1) {
        resolveFirstCalled();
        return makeMoodResponse(payload.input_version, ["砾", "第 1 班菲亚梅塔未找到目标"]);
      }
      if (simCall === 2) {
        resolveSecondCalled();
        return await new Promise((resolve) => { resolveSecond = resolve; });
      }
      thirdSignal = options?.signal;
      resolveThirdCalled();
      return await new Promise((resolve) => { resolveThird = resolve; });
    };
    let moodPanel!: ReturnType<typeof create>;
    const renderPanel = (shift0Target: string | null, open = false, view?: string) => React.createElement(
      IntlProvider,
      {
        locale: "zh-CN",
        messages: messagesZh,
        timeZone: "Asia/Shanghai",
        children: React.createElement(MoodSimulationPanel, {
          layout,
          operbox: fullBox,
          draft: {
            ...lockedDraft,
            shifts: lockedDraft.shifts.map((s, idx) => idx === 0 ? { ...s, fiammettaTarget: shift0Target } : s),
          },
          fiammettaEnabled: true,
          onFiammettaEnabledChange: () => {},
          onTargetChange: () => {},
          renderBoard: () => null,
          settingsOpen: open,
          onSettingsOpenChange: () => {},
          view,
          authenticated: true,
          authPending: false,
          persistSettings: false,
          simulateRunner: simRunner,
        }),
      },
    );
    await act(async () => {
      moodPanel = create(renderPanel("巫恋", true, "poster"));
    });
    const toolbarButton = (label: string) => moodPanel.root.find(
      (node) => node.type === "button" && node.children.includes(label),
    );
    const waitPastDebounce = () => new Promise<void>((resolve) => setTimeout(resolve, 300));
    await act(waitPastDebounce);
    assert.equal(simCall, 0, "poster never requests simulation, including while settingsOpen is true");
    await act(async () => { moodPanel.update(renderPanel("巫恋")); });
    await act(waitPastDebounce);
    assert.equal(simCall, 0, "idle editor never requests simulation");
    assert.equal(toolbarButton("开始播放").props.disabled, false);
    assert.equal(toolbarButton("回到起点").props.disabled, true);
    await act(async () => { toolbarButton("开始播放").props.onClick(); });
    await act(async () => {
      await firstCalled;
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.equal(toolbarButton("暂停").props.disabled, false);
    await act(async () => { toolbarButton("暂停").props.onClick(); });
    await act(async () => { moodPanel.update(renderPanel("巫恋", true)); });
    const serialized1 = JSON.stringify(moodPanel.toJSON());
    assert.ok(serialized1.includes("第 1 周期 · 第 1 班 · 夜莺"), "effectiveDormLocks must be human-readable");
    assert.ok(!serialized1.includes("0:0:夜莺"), "must not expose raw 0:0:夜莺");
    assert.ok(serialized1.includes("缺失练度"), "missing training operator warning rendered");
    assert.ok(serialized1.includes("第 1 班菲亚梅塔未找到目标"), "general backend warning rendered");
    const warningsList = moodPanel.root.findAll((n) => n.props["data-mood-simulation-warnings"] !== undefined);
    assert.equal(warningsList.length, 1);

    // Switch shift 0 Fiammetta target mode from "specified" to "previous": switch resets to enabled:false (#822).
    const modeInput = moodPanel.root.find((n) => n.props["aria-label"] === "第 1 班目标模式");
    const modeCombobox = modeInput.parent;
    assert.ok(modeCombobox && typeof modeCombobox.props.onValueChange === "function");
    await act(async () => {
      modeCombobox.props.onValueChange({ value: "previous", label: "同宿舍前一位" });
      await new Promise((r) => setTimeout(r, 20));
    });
    const shift0SwitchAfter = moodPanel.root.find((n) => n.type === "input" && n.props.type === "checkbox" && String(n.props.id).endsWith("-shift-0"));
    assert.equal(shift0SwitchAfter.props.checked, false);

    // Trigger pending recalculation -> result remains inspectable (no skeleton flash while result exists).
    await act(async () => {
      moodPanel.update(renderPanel("夜莺", false));
    });
    await act(async () => {
      await secondCalled;
      await new Promise((r) => setTimeout(r, 20));
    });
    const effectiveLocksStillVisible = moodPanel.root.findAll((n) => n.props["data-mood-effective-dorm-locks"] !== undefined);
    assert.equal(effectiveLocksStillVisible.length, 1, "existing result remains visible while pending");
    if (typeof resolveSecond === "function") {
      await act(async () => {
        resolveSecond(makeMoodResponse(lastInputVersion, []));
        await Promise.resolve();
      });
    }
    await act(async () => { moodPanel.update(renderPanel("巫恋", false)); });
    await act(async () => { await thirdCalled; });
    await act(async () => { moodPanel.update(renderPanel("巫恋", false, "poster")); });
    assert.equal(thirdSignal?.aborted, true);
    await act(async () => { resolveThird(makeMoodResponse(lastInputVersion, ["unexpected late warning"])); });
    await act(async () => { moodPanel.update(renderPanel("夜莺", false)); });
    assert.equal(JSON.stringify(moodPanel.toJSON()).includes("unexpected late warning"), false);
    await act(async () => { moodPanel.unmount(); });

    // 2b. ManualSchedulePage: resting Fiammetta picker excludes Fiammetta & includes resting Gravel;
    // readable toolbar locks; prepareMaaImport preserves 429 error under showMower + en; multi-cycle sync avoids resultOutdated flicker.
    const globalHooks = globalThis as Record<string, unknown>;
    const originalImportHook = globalHooks.__TEST_IMPORT_SCHEDULE__;
    const originalExportHook = globalHooks.__TEST_EXPORT_SCHEDULE__;
    const originalDownloadHook = globalHooks.__TEST_DOWNLOAD_JSON__;

    globalHooks.__TEST_IMPORT_SCHEDULE__ = async () => {
      throw new StubApiClientError({ code: "AIC-RATE-4290", message: "Too many import requests", retryable: true });
    };
    const downloadedFiles: string[] = [];
    globalHooks.__TEST_DOWNLOAD_JSON__ = (filename: string) => { downloadedFiles.push(filename); };
    globalHooks.__TEST_EXPORT_SCHEDULE__ = async () => ({
      maa_documents_by_cycle: [{ plans: [{ name: "c1" }] }, { plans: [{ name: "c2" }] }],
      lossy_notes: [],
    });

    // Prepare synchronous localStorage restore with cycles: 2 and cached evaluation for cycles: 2.
    const lsMap = new Map<string, string>();
    const ssMap = new Map<string, string>();
    const origWindow = (globalThis as Record<string, unknown>).window as Record<string, unknown>;
    const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    const makeStore = (m: Map<string, string>) => ({
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => { m.set(k, String(v)); },
      removeItem: (k: string) => { m.delete(k); },
      clear: () => { m.clear(); },
    });
    const lsMock = makeStore(lsMap);
    const ssMock = makeStore(ssMap);
    (globalThis as Record<string, unknown>).localStorage = lsMock;
    (globalThis as Record<string, unknown>).window = { ...origWindow, localStorage: lsMock, sessionStorage: ssMock };

    const sig = JSON.stringify(lockedDraft.shifts.map((s) => s.rooms));
    lsMap.set(MOOD_STORAGE_KEY, JSON.stringify({ signature: sig, settings: { ...defaultMoodSettings(), cycles: 2 } }));
    const twoCycleKey = buildManualEvaluationKey({ layout, draft: lockedDraft, operbox: fullBox, mode: "schedule", cycles: 2 });
    const cachedEvalResult = await assembleNativeManualPlanResult({
      draft: lockedDraft,
      layout,
      operbox: fullBox,
      evaluationKey: twoCycleKey,
      evaluator: async () => {
        const base = makeBackendResponse("schedule");
        return {
          ...base,
          schedule: {
            ...base.schedule,
            dorm_locks: ["0:0:夜莺"],
            shifts: base.schedule.shifts.map((s, idx) => idx === 0
              ? { ...s, rooms: [...s.rooms, { room_id: "dorm_1", facility: "dormitory" as const, level: 5, slots: [{ operator: "夜莺" }] }] }
              : s),
          },
        };
      },
    });

    let pageRenderer!: ReturnType<typeof create>;
    try {
      await act(async () => {
        pageRenderer = create(
          React.createElement(
            IntlProvider,
            {
              locale: "en",
              messages: messagesEn,
              timeZone: "Asia/Shanghai",
              children: React.createElement(ManualSchedulePage, {
                persistDraft: true,
                initialPosterDocument: createPosterDocument(layout, lockedDraft, fullBox),
                layout,
                operbox: fullBox,
                authenticated: true,
                authPending: false,
                sourceName: "Personal Box",
                shiftDurations: [12, 12],
                shiftStartTime: "08:00",
                scheduleMode: "sequential",
                fiammettaEnabled: true,
                initialDraft: lockedDraft,
                restorationReady: true,
                onInitialDraftConsumed: () => {},
                result: cachedEvalResult,
                evaluationPending: false,
                onEvaluate: async () => undefined,
                onPaperEvaluate: async () => undefined,
                onRestoreEvaluation: () => {},
                onOpenCalculator: () => {},
                onShiftDurationsChange: () => {},
                onShiftStartTimeChange: () => {},
                onScheduleModeChange: () => {},
                onImportedLayoutChange: () => {},
                onFiammettaEnabledChange: () => {},
                onOpenSetup: () => {},
                strictMaaOperatorOrder: true,
                allowReplacementOperatorSort: false,
                showMower: true,
              }),
            },
          ),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // Multi-cycle evaluation does NOT falsely flash resultOutdated, and POSTER_WORKING_COPY_KEY is persisted in sessionStorage!
      assert.equal(pageRenderer.root.findAll((n) => n.props["data-manual-result-outdated"] !== undefined).length, 0);
      assert.ok(ssMap.get(POSTER_WORKING_COPY_KEY)?.includes("夜莺"), "POSTER_WORKING_COPY_KEY persisted to sessionStorage");

      // Switch from poster tab to edit tab so ScheduleBoard & toolbar render.
      const boardModeTabs = pageRenderer.root.find((n) => n.props.value === "poster" && typeof n.props.onValueChange === "function");
      await act(async () => {
        boardModeTabs.props.onValueChange("edit");
        await new Promise((r) => setTimeout(r, 20));
      });

      // Readable dorm locks in toolbar (no raw 0:0:夜莺).
      const draftLocksEl = pageRenderer.root.find((n) => n.props["data-draft-dorm-locks"] !== undefined);
      const effLocksEl = pageRenderer.root.find((n) => n.props["data-effective-dorm-locks"] !== undefined);
      assert.ok(!draftLocksEl.children.join("").includes("0:0:夜莺"));
      assert.ok(!effLocksEl.children.join("").includes("0:0:夜莺"));

      // Open Fiammetta picker via ScheduleBoard shiftTabsSlot: resting Gravel IS available, Fiammetta herself is excluded!
      const boardDiv = pageRenderer.root
        .find((n) => n.props["data-manual-editor-board"] !== undefined)
        .find((n) => n.props["data-schedule-board"] !== undefined);
      const boardProps = (boardDiv.parent?.props ?? boardDiv.props) as Record<string, unknown>;
      assert.deepEqual((boardDiv.props.rows as Array<{ roomId: string; lockedSlotIndices?: number[] }>).find((r) => r.roomId === "dorm_1")?.lockedSlotIndices, [0]);
      const shiftTabsSlotEl = boardProps.shiftTabsSlot as { props?: { children?: Array<{ props?: { onClick?: () => void } } | null> } } | undefined;
      const shiftTabsChildren = shiftTabsSlotEl?.props?.children;
      const fiammettaChipEl = shiftTabsChildren?.find((child) => child && typeof child.props?.onClick === "function");
      assert.ok(fiammettaChipEl, "expected FiammettaTargetChip in shiftTabsSlot");
      await act(async () => {
        fiammettaChipEl!.props!.onClick!();
        await new Promise((r) => setTimeout(r, 20));
      });
      const choiceNames = pageRenderer.root
        .findAll((n) => n.props["data-manual-operator-choice"] !== undefined)
        .map((n) => n.parent?.props?.operator?.name as string)
        .filter(Boolean);
      assert.ok(choiceNames.includes("砾"), `resting owned operator 砾 must appear in Fiammetta picker, got: ${choiceNames.join(",")}`);
      assert.ok(!choiceNames.includes("菲亚梅塔"), "Fiammetta herself must be excluded");

      // Toggle an empty bed lock on dorm_1 slot 2 via onDormLockToggle: toolbar renders readable empty bed lock without raw strings.
      await act(async () => {
        (boardProps.onDormLockToggle as (roomId: string, slotIndex: number) => void)("dorm_1", 2);
        await new Promise((r) => setTimeout(r, 20));
      });
      const updatedDraftLocksText = pageRenderer.root.find((n) => n.props["data-draft-dorm-locks"] !== undefined).children.join("");
      assert.match(updatedDraftLocksText, /empty bed #3/i);

      // Multi-cycle MAA export triggers notice & downloads both cycle files.
      const exportLabel = (messagesEn.components_pages_ManualSchedulePage as Record<string, string>).exportMaa!;
      const exportBtn = pageRenderer.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes(exportLabel)))!;
      await act(async () => {
        exportBtn.props.onClick();
        await new Promise((r) => setTimeout(r, 200));
      });
      assert.deepEqual(downloadedFiles, [
        "arknights-infra-schedule-maa-cycle-1.json",
        "arknights-infra-schedule-maa-cycle-2.json",
      ]);
      const notice = pageRenderer.root.findAll((n) => n.props["data-maa-multi-cycle-notice"] !== undefined);
      assert.equal(notice.length, 1);

      // prepareMaaImport preserves 429 error even under showMower=true and en="en"!
      const uploader = pageRenderer.root.findAll((n) => typeof n.props.onTriggerUpload === "function")[0]!;
      await assert.rejects(
        () => uploader.props.onTriggerUpload({ name: "plan.json", size: 10, text: async () => "{\"plans\":[]}" }),
        /Too many import requests/,
      );
    } finally {
      globalHooks.__TEST_IMPORT_SCHEDULE__ = originalImportHook;
      globalHooks.__TEST_EXPORT_SCHEDULE__ = originalExportHook;
      globalHooks.__TEST_DOWNLOAD_JSON__ = originalDownloadHook;
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).localStorage = origLocalStorage;
      if (pageRenderer) {
        await act(async () => { pageRenderer.unmount(); });
      }
    }
  });
});

test("ManualSchedulePage hides outdated notice before first evaluation and shows it after an evaluated schedule changes", async () => {
  const messagesEn = await loadMessages("en");
  await withWorkbenchAppHarness(async ({ ManualSchedulePage }) => {
    const posterBox: OperBoxEntry[] = [
      { id: "char_wulian", name: "巫恋", own: true, elite: 2, level: 80, potential: 1, rarity: 5 },
      { id: "char_nightingale", name: "夜莺", own: true, elite: 2, level: 80, potential: 1, rarity: 6 },
    ];
    let posterDraft = reconcileManualScheduleDraft(createManualScheduleDraft([12, 12], "08:00", "period"), layout, posterBox);
    posterDraft = assignManualOperator({ draft: posterDraft, layout, shiftIndex: 0, roomId: "trade_1", slotIndex: 0, operator: "巫恋" }).draft;
    const posterDoc = createPosterDocument(layout, posterDraft, posterBox);

    const lsMap = new Map<string, string>();
    const ssMap = new Map<string, string>();
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    const localStorageStub = {
      getItem: (k: string) => lsMap.get(k) ?? null,
      setItem: (k: string, v: string) => { lsMap.set(k, String(v)); },
      removeItem: (k: string) => { lsMap.delete(k); },
    };
    const sessionStorageStub = {
      getItem: (k: string) => ssMap.get(k) ?? null,
      setItem: (k: string, v: string) => { ssMap.set(k, String(v)); },
      removeItem: (k: string) => { ssMap.delete(k); },
    };
    (globalThis as Record<string, unknown>).localStorage = localStorageStub;
    (globalThis as Record<string, unknown>).window = {
      ...(typeof origWindow === "object" && origWindow ? origWindow : {}),
      location: { search: "?tab=poster" },
      localStorage: localStorageStub,
      sessionStorage: sessionStorageStub,
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout,
      clearTimeout,
    };

    let currentResult: ManualPlanResult | null = null;
    let currentDurations = [12, 12];
    const renderPage = () => React.createElement(
      IntlProvider,
      {
        locale: "en",
        messages: messagesEn,
        timeZone: "Asia/Shanghai",
        children: React.createElement(ManualSchedulePage, {
          persistDraft: false,
          initialPosterDocument: posterDoc,
          layout,
          operbox: posterBox,
          authenticated: true,
          authPending: false,
          sourceName: "Schedule copy",
          shiftDurations: currentDurations,
          shiftStartTime: "08:00",
          scheduleMode: "period",
          fiammettaEnabled: false,
          initialDraft: posterDraft,
          restorationReady: true,
          onInitialDraftConsumed: () => {},
          result: currentResult,
          evaluationPending: false,
          onEvaluate: async (input: {
            draft: ManualScheduleDraft;
            layout?: BaseBlueprint;
            operbox?: OperBoxEntry[];
            evaluationKey?: string;
          }) => {
            const evaluated = await assembleNativeManualPlanResult({
              draft: input.draft,
              layout: input.layout ?? layout,
              operbox: input.operbox ?? posterBox,
              evaluationKey: input.evaluationKey,
              evaluator: async () => makeBackendResponse("schedule"),
            });
            currentResult = evaluated;
            return evaluated;
          },
          onPaperEvaluate: async () => undefined,
          onRestoreEvaluation: () => {},
          onOpenCalculator: () => {},
          onShiftDurationsChange: () => {},
          onShiftStartTimeChange: () => {},
          onScheduleModeChange: () => {},
          onImportedLayoutChange: () => {},
          onFiammettaEnabledChange: () => {},
          onOpenSetup: () => {},
          strictMaaOperatorOrder: true,
          allowReplacementOperatorSort: false,
          showMower: false,
        }),
      },
    );

    let renderer!: ReturnType<typeof create>;
    try {
      await act(async () => {
        renderer = create(renderPage());
        await new Promise((r) => setTimeout(r, 40));
      });

      // 1. Fresh uncalculated poster copy (result === null) must NOT show "Result is out of date".
      assert.equal(
        renderer.root.findAll((n) => n.props["data-manual-result-outdated"] !== undefined).length,
        0,
      );

      // 2. After calculating, result matches current inputs and outdated notice remains hidden.
      const calcLabel = (messagesEn.components_pages_ManualSchedulePage as Record<string, string>).calculateBasedOnSchedule!;
      const calcBtn = renderer.root.findAllByType("button").find((b) => b.children.some((c) => String(c).includes(calcLabel)))!;
      await act(async () => {
        await calcBtn.props.onClick();
        renderer.update(renderPage());
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.ok(currentResult);
      assert.equal(
        renderer.root.findAll((n) => n.props["data-manual-result-outdated"] !== undefined).length,
        0,
      );

      // 3. Changing shift count clears poster result (null) after an evaluation: outdated notice MUST appear.
      currentResult = null;
      currentDurations = [8, 8, 8];
      await act(async () => {
        renderer.update(renderPage());
        await new Promise((r) => setTimeout(r, 40));
      });
      assert.equal(
        renderer.root.findAll((n) => n.props["data-manual-result-outdated"] !== undefined).length,
        1,
      );
    } finally {
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).localStorage = origLocalStorage;
      if (renderer) {
        await act(async () => { renderer.unmount(); });
      }
    }
  });
});
