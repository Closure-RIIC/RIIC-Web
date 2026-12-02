import "./i18n/test-setup.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type {
  ManualEvaluateRequest,
  ManualEvaluateResponse,
  MoodOperatorRateLedger,
  MoodSimulateResponse,
} from "@riic/contracts/solver-http";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import { ApiClientError } from "./api.ts";
import {
  MANUAL_EVALUATION_CACHE_STORAGE_KEY,
  loadManualEvaluationCache,
  persistManualEvaluationCache,
} from "./manual-evaluation-cache.ts";
import {
  assembleNativeManualPlanResult,
  assemblePaperManualPlanResult,
  buildManualEvaluateRequest,
} from "./manual-plan-result.ts";
import {
  assignManualOperator,
  createManualScheduleDraft,
  reconcileManualScheduleDraft,
  setManualRoomSkillEfficiency,
  toggleDormOperatorLock,
} from "./manual-schedule.ts";
import { detailAt, pointAt, simulate } from "./mood-simulation/engine.ts";
import { defaultMoodSettings, type MoodSimulationInput, type MoodSimulationResult } from "./mood-simulation/types.ts";
import {
  MoodDetailStore,
  MoodPlaybackStore,
  MoodViewStore,
  adaptMoodSimulateResponse,
  buildMoodSimulateRequest,
  createMoodSimulationSchedulerState,
  detailAtBackend,
  moodAtBackend,
  pointAtBackend,
  scheduleMoodSimulationRequest,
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

const operbox: OperBoxEntry[] = ["但书", "巫恋", "夜莺", "菲亚梅塔", "银灰", "杜宾", "砾", "红"].map((name, index) => ({
  id: `op_${index}`,
  name,
  own: true,
  elite: 2,
  level: 80,
  potential: 1,
  rarity: 6,
}));

function makeBackendResponse(mode: "schedule" | "efficiency"): ManualEvaluateResponse {
  return {
    mode,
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
    effective_dorm_locks: ["1:夜莺"],
    elapsed_ms: 14,
    maa_lossy_notes: ["训练室助理位仅保留主排班名称"],
    maa_plan: {
      title: "手动排班",
      description: "backend",
      plans: [
        {
          name: "第 1 班",
          description: "",
          duration: 720,
          period: [["08:00", "20:00"]],
          Fiammetta: { enable: true, target: "夜莺", order: "pre" },
          drones: { enable: true, room: "manufacture", index: 1, order: "pre" },
          rooms: {},
        },
        {
          name: "第 2 班",
          description: "",
          duration: 720,
          period: [["20:00", "08:00"]],
          Fiammetta: { enable: false, target: "", order: "pre" },
          rooms: {},
        },
      ],
    },
    maa_plans_by_cycle: [],
    rooms_by_shift: [
      [
        {
          room_id: "trade_1",
          facility: "trade_post",
          members: ["但书", "巫恋"],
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
      ],
      [],
    ],
    shifts: [
      { index: 0, duration_hours: 12, trade_efficiency: 1.85, manufacture_efficiency: 1.9, power_efficiency: 1.15, weighted_trade: 0.925, weighted_manufacture: 0.95, weighted_power: 0.575 },
      { index: 1, duration_hours: 12, trade_efficiency: 1.85, manufacture_efficiency: 1.9, power_efficiency: 1.15, weighted_trade: 0.925, weighted_manufacture: 0.95, weighted_power: 0.575 },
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
  assert.equal(directReq.shifts[0]!.rooms!.trade_1!.manual_skill_efficiency_pct, 0);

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
  assert.equal(seenRequests[0]!.shifts[0]!.rooms!.trade_1!.manual_skill_efficiency_pct, undefined);
  assert.equal(seenRequests[0]!.shifts[0]!.training_assist, "杜宾");
  assert.deepEqual(seenRequests[0]!.dorm_locks, ["1:夜莺"]);

  assert.equal(seenRequests[1]!.mode, "efficiency");
  assert.equal(seenRequests[1]!.shifts[0]!.rooms!.trade_1!.manual_skill_efficiency_pct, 0);

  assert.equal(nativeResult.mode, "schedule");
  assert.deepEqual(nativeResult.effectiveDormLocks, ["1:夜莺"]);
  assert.deepEqual(nativeResult.maaLossyNotes, ["训练室助理位仅保留主排班名称"]);
  assert.equal(nativeResult.maa.plans[0]!.duration, 720);
  assert.equal(nativeResult.warnings[0]!.code, "unsupported-special-trade");
  assert.equal(paperResult.mode, "efficiency");
  assert.equal(paperResult.roomsByShift[0]![0]!.skillEfficiency, 0);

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
  assert.deepEqual(restored?.effectiveDormLocks, ["1:夜莺"]);
});

function rateLedger(consume: number, recover: number, label: string): MoodOperatorRateLedger {
  return {
    consume,
    recover,
    net: consume - recover,
    items: [
      ...(consume > 0 ? [{ applied: true, delta: consume, label, owner: null, rule_id: "base", scope: "facility", side: "consume" as const, skill: null }] : []),
      ...(recover > 0 ? [{ applied: true, delta: recover, label, owner: null, rule_id: "dorm", scope: "dorm", side: "recover" as const, skill: null }] : []),
    ],
  };
}

test("mood-view-store reconstructs pre-event left limits from events[i].moods_before and keeps t-ε / t / t+ε / total_hours local with 0 backend calls", () => {
  const backendPayload: MoodSimulateResponse = {
    input_version: "v1:9",
    names: ["砾", "夜莺"],
    total_hours: 24,
    breakpoints: [0, 12, 24],
    // Backend `points` only emits post-event right limit at t = 12 (`砾: 24`, swapped with `夜莺: 12`).
    points: [
      {
        time: 0,
        moods: { 砾: 24, 夜莺: 24 },
        rates: { 砾: rateLedger(1.0, 0, "work"), 夜莺: rateLedger(1.0, 0, "dorm_or_wait") },
      },
      {
        time: 12,
        moods: { 砾: 24, 夜莺: 12 },
        rates: { 砾: rateLedger(0, 3.0, "dorm_recover"), 夜莺: rateLedger(1.0, 0, "work_shift2") },
      },
      {
        time: 24,
        moods: { 砾: 24, 夜莺: 0 },
        rates: { 砾: rateLedger(0, 0, "full"), 夜莺: rateLedger(1.0, 0, "work_shift2") },
      },
    ],
    events: [
      {
        seq: 1,
        time: 12,
        cycle: 0,
        shift: 1,
        kind: "entry",
        operator: "菲亚梅塔",
        target: "砾",
        moods_before: { 砾: 12, 夜莺: 24 },
        moods_after: { 砾: 24, 夜莺: 12 },
        rooms_before: { trade_1: ["砾"] },
        rooms_after: { dorm_1: ["砾"], trade_1: ["夜莺"] },
      },
    ],
    segments: [
      {
        start: 0,
        end: 12,
        cycle: 0,
        shift: 0,
        rooms: { trade_1: ["砾"], dorm_1: [] },
        rates: { 砾: rateLedger(1.0, 0, "work"), 夜莺: rateLedger(0, 0, "idle") },
      },
      {
        start: 12,
        end: 24,
        cycle: 0,
        shift: 1,
        rooms: { dorm_1: ["砾"], trade_1: ["夜莺"] },
        rates: { 砾: rateLedger(0, 3.0, "dorm_recover"), 夜莺: rateLedger(1.0, 0, "work_shift2") },
      },
    ],
    idle_candidates: [],
    cycle_ends: [{ 砾: 24, 夜莺: 0 }],
    effective_dorm_locks: ["1:夜莺"],
    warnings: [],
    elapsed_ms: 8,
  };

  const adapted = adaptMoodSimulateResponse(backendPayload);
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

  // Convert reference output into MoodSimulateResponse shape using segment-resolved rates from detailAt.
  const simRatesAt = (t: number): Record<string, MoodOperatorRateLedger> => Object.fromEntries(
    ref.names.map((name) => {
      const r = detailAt(simInput, ref, t, name);
      return [name, {
        consume: r.consume,
        recover: r.recover,
        net: r.net,
        items: r.items.map((item) => ({
          applied: item.applied,
          delta: item.value,
          label: item.label,
          owner: item.owner ?? null,
          rule_id: item.group,
          scope: item.group,
          side: item.side,
          skill: item.skill ?? null,
        })),
      }];
    }),
  );

  // Collapse duplicate timestamps into right-limit-only points just like the Rust backend contract.
  const rightLimitPoints = new Map<number, MoodSimulationResult["points"][number]>();
  for (const pt of ref.points) rightLimitPoints.set(pt.time, pt);

  const wire: MoodSimulateResponse = {
    input_version: "v1:parity",
    names: ref.names,
    total_hours: ref.total,
    breakpoints: [...rightLimitPoints.keys()],
    points: [...rightLimitPoints.values()].map((pt) => ({
      time: pt.time,
      moods: pt.moods,
      rates: simRatesAt(pt.time),
    })),
    events: ref.events.map((ev, seq) => ({
      seq,
      time: ev.time,
      cycle: 0,
      shift: 0,
      kind: ev.kind,
      operator: ev.operator,
      target: ev.target ?? null,
      room: ev.room ?? null,
      reason: ev.reason ?? null,
      moods_before: pointAt(ref, Math.max(0, ev.time - 1e-6)),
      moods_after: pointAt(ref, ev.time),
      rooms_before: {},
      rooms_after: {},
    })),
    segments: ref.segments.map((seg) => ({
      start: seg.start,
      end: seg.end,
      cycle: seg.cycle,
      shift: seg.shift,
      rooms: seg.rooms,
      rates: simRatesAt(seg.start),
    })),
    idle_candidates: [],
    cycle_ends: ref.cycleEnds,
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
  assert.deepEqual(req.dorm_locks, ["1:1:夜莺", "2:1:夜莺"]);
  assert.deepEqual(req.fiammetta_rules?.["0"], { enabled: true, mode: "auto", wait: true });
  assert.deepEqual(req.idle_rules?.["0:1:砾"], { enabled: false, dorm: "dorm_1" });
});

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
  const resolvers: Array<(res: MoodSimulateResponse) => void> = [];
  const appliedVersions: string[] = [];

  const cleanup1 = scheduleMoodSimulationRequest({
    state,
    authenticated: true,
    debounceMs: 25,
    buildPayload: (inputVersion) => buildMoodSimulateRequest({ layout, operbox, draft, settings, fiammettaEnabled: false, inputVersion }),
    runner: (payload, opts) => {
      sentVersions.push(payload.input_version);
      if (opts?.signal) signals.push(opts.signal);
      return new Promise<MoodSimulateResponse>((resolve) => resolvers.push(resolve));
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
      sentVersions.push(payload.input_version);
      if (opts?.signal) signals.push(opts.signal);
      return new Promise<MoodSimulateResponse>((resolve) => resolvers.push(resolve));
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
      sentVersions.push(payload.input_version);
      if (opts?.signal) signals.push(opts.signal);
      return new Promise<MoodSimulateResponse>((resolve) => resolvers.push(resolve));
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

  const makeMoodRes = (input_version: string, total_hours: number): MoodSimulateResponse => ({
    input_version,
    names: ["砾"],
    total_hours,
    breakpoints: [0, total_hours],
    points: [
      { time: 0, moods: { 砾: 24 }, rates: {} },
      { time: total_hours, moods: { 砾: 12 }, rates: {} },
    ],
    events: [],
    segments: [{ start: 0, end: total_hours, cycle: 0, shift: 0, rooms: {}, rates: {} }],
    idle_candidates: [],
    cycle_ends: [{ 砾: 12 }],
    effective_dorm_locks: [],
    warnings: [],
    elapsed_ms: 2,
  });

  // Resolve newer run first, then resolve older stale run out-of-order.
  resolvers[1]!(makeMoodRes(sentVersions[1]!, 24));
  resolvers[0]!(makeMoodRes(sentVersions[0]!, 48));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(appliedVersions, [sentVersions[1]!]);
});
