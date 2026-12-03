import type {
  DebugBundle,
  BaseBlueprint,
  MaaJson,
  PlanApiResponse,
  PublicPlanData,
  RotationJson,
  UserProfile,
} from "@riic/arknights-domain/types";
import type {
  ContractDailyTotals,
  ManualDroneAccounting,
  ManualEvaluateResponse,
  ManualEvaluationWarning,
  ManualRoomEvaluation,
  ManualShiftDroneSummary,
  ManualShiftSummary,
  MoodEventKind,
  MoodIdleCandidate,
  MoodOperatorRateLedger,
  MoodRateItem,
  MoodSimulateResponse,
  MoodTimelineEvent,
  MoodTimelinePoint,
  MoodTimelineSegment,
} from "@riic/contracts/solver-http";
import { stripInternalFields } from "@riic/arknights-domain/internal-field-safety";
import { sanitizeMaaJson } from "@riic/arknights-domain/maa-safety";
import { DEFAULT_ROTATION_PROFILE, decodeRotationKey } from "@riic/arknights-domain/rotation-settings";
import { isDebugToolsEnabled, PublicApiError } from "./api-contract.ts";
import { normalizeRotationResult, rotationFallbackProfile } from "@riic/arknights-domain/rotation-result";
import { parseTrainingAdviceReport } from "@riic/arknights-domain/training-advice-contract";
import { parseTrainingRoomSchedule } from "@riic/arknights-domain/training-room-contract";
import { applyDroneAllocationsToMaa, droneProductionForRotation, equivalentGoldForRotation } from "./drone-production.ts";

const PATH_SEPARATOR = /[/\\]+/g;
const SOLVER_DIAGNOSTIC_FIELDS = new Set([
  "solver",
  "plan_contract_sha256",
  "solver_executable_sha256",
]);

type PublicPlanOptions = {
  includeDebug?: boolean;
};

function safeDuration(value: unknown): number {
  const duration = Number(value);
  return Number.isFinite(duration) ? Math.max(0, duration) : 0;
}

export function safeDisplayName(value: unknown, fallback: string, maxLength = 80): string {
  const normalized = String(value ?? "")
    .split("")
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .replace(PATH_SEPARATOR, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
  return normalized || fallback;
}

function sanitizeProfile(
  profile: UserProfile,
  layoutLabel: string,
  sourceName: string,
  normalizedRotationProfile?: UserProfile["rotation_profile"],
): UserProfile {
  const publicDomains = stripInternalFields(structuredClone(profile.domains));
  return {
    ...stripInternalFields(structuredClone(profile)),
    ...(normalizedRotationProfile ? { rotation_profile: normalizedRotationProfile } : {}),
    layout_label: safeDisplayName(layoutLabel, "当前布局"),
    operbox_label: safeDisplayName(sourceName, "已导入的干员数据"),
    baseline_label: "产品推荐基准",
    domains: publicDomains.map((domain) => ({
      ...domain,
      label: safeDisplayName(domain.label, "效率指标", 120),
    })),
  };
}

function sanitizePublicCommand(command: string | undefined): string | undefined {
  if (typeof command !== "string") return undefined;
  return command
    .replace(/(?:https?|postgres(?:ql)?):\/\/\S+/gi, "[solver-backend]")
    .replace(/[A-Za-z]:\\[^\s]+/g, "[path]")
    .replace(/\/(?:home|root|srv|opt|var|usr|etc|mnt|Users|Project)[^\s]*/g, "[path]");
}

function stripSolverDiagnostics<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripSolverDiagnostics(item)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !SOLVER_DIAGNOSTIC_FIELDS.has(key.toLowerCase()))
        .map(([key, child]) => [key, stripSolverDiagnostics(child)])
    ) as T;
  }
  return value;
}

function sanitizeMaa(maa: MaaJson, layoutLabel: string): MaaJson {
  return {
    ...sanitizeMaaJson(maa),
    title: `可露希尔基建终端 · ${safeDisplayName(layoutLabel, "当前布局")}`,
  };
}

function sanitizePublicDebugBundle(
  debugBundle: DebugBundle | undefined
): Omit<DebugBundle, "solver"> | undefined {
  if (!debugBundle) return undefined;
  return stripSolverDiagnostics(structuredClone(debugBundle)) as Omit<DebugBundle, "solver">;
}

export function toPublicPlanData(
  result: PlanApiResponse & {
    rotation_mode?: RotationJson["rotation_mode"];
    daily_is_estimate?: boolean;
    maa_execution_complete?: boolean;
  },
  input: { layoutLabel: string; sourceName: string; layout?: BaseBlueprint; rotationKey?: string },
  requestId: string,
  options: PublicPlanOptions = {}
): PublicPlanData {
  if (!result.success || !result.profileJson || !result.maaJson || !result.rotationJson) {
    const message = result.error?.toLowerCase() ?? "";
    if (message.includes("timeout") || message.includes("超时")) {
      throw new PublicApiError("AIC-PLAN-3003");
    }
    if (message.includes("没有找到可运行") || message.includes("未找到可运行")) {
      throw new PublicApiError("AIC-PLAN-3001");
    }
    throw new PublicApiError("AIC-PLAN-3004");
  }

  let trainingAdvice: PublicPlanData["trainingAdvice"];
  if (result.trainingAdviceJson !== undefined) {
    try {
      trainingAdvice = parseTrainingAdviceReport(result.trainingAdviceJson);
    } catch (error) {
      throw new PublicApiError("AIC-PLAN-3004", { cause: error });
    }
  }

  let trainingRoom: PublicPlanData["trainingRoom"];
  if (result.trainingRoomJson !== undefined) {
    try {
      trainingRoom = parseTrainingRoomSchedule(result.trainingRoomJson, result.maaJson);
    } catch (error) {
      throw new PublicApiError("AIC-PLAN-3004", { cause: error });
    }
  }

  const decodedKey = input.rotationKey ? decodeRotationKey(input.rotationKey) : null;
  const fallbackDurations = decodedKey && typeof decodedKey !== "string" ? [...decodedKey.shift_hours] : undefined;
  const requestedProfile = decodedKey === "auto" || (decodedKey && typeof decodedKey !== "string" && decodedKey.topology === "auto")
    ? "auto"
    : typeof decodedKey === "string"
      ? decodedKey
      : undefined;
  const rawRotationSource = result.rotationJson as unknown as Record<string, unknown>;
  const enrichedRotationSource = {
    ...rawRotationSource,
    ...(rawRotationSource.rotation_mode === undefined && result.rotation_mode !== undefined
      ? { rotation_mode: result.rotation_mode }
      : {}),
    ...(rawRotationSource.daily_is_estimate === undefined && result.daily_is_estimate !== undefined
      ? { daily_is_estimate: result.daily_is_estimate }
      : {}),
    ...(rawRotationSource.maa_execution_complete === undefined && result.maa_execution_complete !== undefined
      ? { maa_execution_complete: result.maa_execution_complete }
      : {}),
  };

  const normalizedRotation = normalizeRotationResult({
    source: enrichedRotationSource,
    profile: result.profileJson,
    fallbackProfile: requestedProfile ?? rotationFallbackProfile(result.profileJson, DEFAULT_ROTATION_PROFILE),
    fallbackDurations,
  });
  if (input.layout && normalizedRotation.daily.production) {
    normalizedRotation.daily.production.equivalent_gold = equivalentGoldForRotation(normalizedRotation);
    normalizedRotation.daily.drone_production = droneProductionForRotation({
      layout: input.layout,
      maa: result.maaJson,
      rotation: normalizedRotation,
    });
  }
  const maaWithDrones = input.layout
    ? applyDroneAllocationsToMaa({ layout: input.layout, maa: result.maaJson, rotation: normalizedRotation })
    : result.maaJson;
  const data: PublicPlanData = {
    profile: sanitizeProfile(result.profileJson, input.layoutLabel, input.sourceName, normalizedRotation.profile),
    maa: sanitizeMaa(maaWithDrones, input.layoutLabel),
    ...(trainingRoom ? { trainingRoom } : {}),
    ...(trainingAdvice ? { trainingAdvice } : {}),
    rotation: normalizedRotation,
    durationMs: safeDuration(result.durationMs),
    diagnosticId: result.runId ?? requestId,
  };

  if (options.includeDebug && isDebugToolsEnabled()) {
    data.debug = {
      command: sanitizePublicCommand(result.command),
      stdout: result.stdout,
      stderr: result.stderr,
      debugBundle: sanitizePublicDebugBundle(result.debugBundle),
    };
  }
  return data;
}

function projectNumberRecord(value: Record<string, number> | undefined): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => typeof entry === "number" && Number.isFinite(entry)),
  );
}

function projectStringArrayRecord(value: Record<string, string[]> | undefined): Record<string, string[]> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, list]) => Array.isArray(list))
      .map(([roomId, list]) => [roomId, list.filter((item): item is string => typeof item === "string")]),
  );
}

function projectDailyTotals(daily: ContractDailyTotals): ContractDailyTotals {
  return {
    manufacture: daily.manufacture,
    power: daily.power,
    trade: daily.trade,
    production: {
      battle_records: daily.production.battle_records,
      lmd: daily.production.lmd,
      originium_shards: daily.production.originium_shards,
      orundum: daily.production.orundum,
      pure_gold: daily.production.pure_gold,
      ...(typeof daily.production.equivalent_gold === "number" && Number.isFinite(daily.production.equivalent_gold)
        ? { equivalent_gold: daily.production.equivalent_gold }
        : {}),
    },
    ...(daily.drone_production
      ? {
          drone_production: {
            battle_records: daily.drone_production.battle_records,
            lmd: daily.drone_production.lmd,
            pure_gold: daily.drone_production.pure_gold,
          },
        }
      : {}),
  };
}

function projectDroneAccounting(accounting: ManualDroneAccounting): ManualDroneAccounting {
  return {
    per_shift: accounting.per_shift.map((item): ManualShiftDroneSummary => ({
      battle_records_per_day: item.battle_records_per_day,
      lmd_per_day: item.lmd_per_day,
      pure_gold_per_day: item.pure_gold_per_day,
      shift_index: item.shift_index,
      ...(item.target_facility !== undefined ? { target_facility: item.target_facility } : {}),
      ...(item.target_room_id !== undefined ? { target_room_id: item.target_room_id } : {}),
    })),
    total_battle_records_per_day: accounting.total_battle_records_per_day,
    total_lmd_per_day: accounting.total_lmd_per_day,
    total_pure_gold_per_day: accounting.total_pure_gold_per_day,
  };
}

function projectRoomEvaluation(room: ManualRoomEvaluation): ManualRoomEvaluation {
  return {
    base_efficiency: room.base_efficiency,
    ...(room.daily_output !== undefined ? { daily_output: room.daily_output } : {}),
    facility: room.facility,
    final_efficiency: room.final_efficiency,
    global_efficiency: room.global_efficiency,
    gold_equivalent_efficiency: room.gold_equivalent_efficiency,
    ...(room.gold_output_multiplier !== undefined ? { gold_output_multiplier: room.gold_output_multiplier } : {}),
    members: room.members.filter((member): member is string => typeof member === "string"),
    order_multiplier: room.order_multiplier,
    ...(room.output_kind !== undefined ? { output_kind: room.output_kind } : {}),
    room_id: room.room_id,
    ...(room.rule_id !== undefined ? { rule_id: room.rule_id } : {}),
    skill_efficiency: room.skill_efficiency,
    total_efficiency: room.total_efficiency,
    ...(room.trade_equivalent_efficiency !== undefined ? { trade_equivalent_efficiency: room.trade_equivalent_efficiency } : {}),
  };
}

function projectManualShiftSummary(shift: ManualShiftSummary): ManualShiftSummary {
  return {
    duration_hours: shift.duration_hours,
    index: shift.index,
    manufacture_efficiency: shift.manufacture_efficiency,
    power_efficiency: shift.power_efficiency,
    trade_efficiency: shift.trade_efficiency,
    weighted_manufacture: shift.weighted_manufacture,
    weighted_power: shift.weighted_power,
    weighted_trade: shift.weighted_trade,
  };
}

function projectManualWarning(warning: ManualEvaluationWarning): ManualEvaluationWarning {
  return {
    code: warning.code,
    message: warning.message,
    ...(warning.operator !== undefined ? { operator: warning.operator } : {}),
    ...(Array.isArray(warning.operators)
      ? { operators: warning.operators.filter((op): op is string => typeof op === "string") }
      : {}),
    ...(warning.room_id !== undefined ? { room_id: warning.room_id } : {}),
    ...(warning.shift_index !== undefined ? { shift_index: warning.shift_index } : {}),
  };
}

function projectMoodRateLedger(ledger: MoodOperatorRateLedger): MoodOperatorRateLedger {
  return {
    consume: ledger.consume,
    net: ledger.net,
    recover: ledger.recover,
    items: Array.isArray(ledger.items)
      ? ledger.items.map((item): MoodRateItem => ({
          applied: Boolean(item.applied),
          delta: item.delta,
          label: item.label,
          ...(item.owner !== undefined ? { owner: item.owner } : {}),
          rule_id: item.rule_id,
          scope: item.scope,
          side: item.side,
          ...(item.skill !== undefined ? { skill: item.skill } : {}),
        }))
      : [],
  };
}

function projectMoodRatesRecord(value: Record<string, MoodOperatorRateLedger> | undefined): Record<string, MoodOperatorRateLedger> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, ledger]) => ledger && typeof ledger === "object")
      .map(([operator, ledger]) => [operator, projectMoodRateLedger(ledger)]),
  );
}

function projectManualMaaPlan(maa: ManualEvaluateResponse["maa_plan"]): ManualEvaluateResponse["maa_plan"] {
  const sanitized = sanitizeMaaJson(maa as unknown as MaaJson);
  return {
    ...(sanitized.author !== undefined ? { author: sanitized.author } : {}),
    ...(sanitized.id !== undefined ? { id: sanitized.id } : {}),
    title: sanitized.title,
    ...(sanitized.description !== undefined ? { description: sanitized.description } : {}),
    ...(sanitized.planTimes !== undefined ? { planTimes: sanitized.planTimes } : {}),
    ...(sanitized.scheduleType !== undefined ? { scheduleType: sanitized.scheduleType } : {}),
    plans: sanitized.plans.map((plan) => ({
      name: plan.name,
      ...(plan.description !== undefined ? { description: plan.description } : {}),
      ...(plan.description_post !== undefined ? { description_post: plan.description_post } : {}),
      ...(plan.period !== undefined ? { period: plan.period } : {}),
      ...(plan.duration !== undefined ? { duration: plan.duration } : {}),
      ...(plan.groups !== undefined ? { groups: plan.groups } : {}),
      rooms: {
        ...(plan.rooms.trading !== undefined ? { trading: plan.rooms.trading } : {}),
        ...(plan.rooms.manufacture !== undefined ? { manufacture: plan.rooms.manufacture } : {}),
        ...(plan.rooms.power !== undefined ? { power: plan.rooms.power } : {}),
        ...(plan.rooms.control !== undefined ? { control: plan.rooms.control } : {}),
        ...(plan.rooms.dormitory !== undefined ? { dormitory: plan.rooms.dormitory } : {}),
        ...(plan.rooms.meeting !== undefined ? { meeting: plan.rooms.meeting } : {}),
        ...(plan.rooms.hire !== undefined ? { hire: plan.rooms.hire } : {}),
        ...(plan.rooms.processing !== undefined ? { processing: plan.rooms.processing } : {}),
        ...(plan.rooms.recycle !== undefined ? { recycle: plan.rooms.recycle } : {}),
        ...(plan.rooms.training !== undefined ? { training: plan.rooms.training } : {}),
      },
      ...(plan.Fiammetta !== undefined ? { Fiammetta: plan.Fiammetta } : {}),
      ...(plan.drones !== undefined ? { drones: plan.drones } : {}),
    })),
  } as unknown as ManualEvaluateResponse["maa_plan"];
}

export function toPublicManualEvaluateData(response: ManualEvaluateResponse): ManualEvaluateResponse {
  return {
    daily: projectDailyTotals(response.daily),
    drone_accounting: projectDroneAccounting(response.drone_accounting),
    effective_dorm_locks: Array.isArray(response.effective_dorm_locks)
      ? response.effective_dorm_locks.filter((item): item is string => typeof item === "string")
      : [],
    elapsed_ms: safeDuration(response.elapsed_ms),
    maa_lossy_notes: Array.isArray(response.maa_lossy_notes)
      ? response.maa_lossy_notes.filter((item): item is string => typeof item === "string")
      : [],
    maa_plan: projectManualMaaPlan(response.maa_plan),
    ...(Array.isArray(response.maa_plans_by_cycle)
      ? {
          maa_plans_by_cycle: response.maa_plans_by_cycle.map((plan) => projectManualMaaPlan(plan)),
        }
      : {}),
    mode: response.mode,
    rooms_by_shift: response.rooms_by_shift.map((rooms) => rooms.map(projectRoomEvaluation)),
    shifts: response.shifts.map(projectManualShiftSummary),
    warnings: Array.isArray(response.warnings) ? response.warnings.map(projectManualWarning) : [],
  };
}

export function toPublicMoodSimulateData(response: MoodSimulateResponse): MoodSimulateResponse {
  return {
    breakpoints: Array.isArray(response.breakpoints)
      ? response.breakpoints.filter((item): item is number => typeof item === "number" && Number.isFinite(item))
      : [],
    cycle_ends: Array.isArray(response.cycle_ends)
      ? response.cycle_ends.map((entry) => projectNumberRecord(entry))
      : [],
    effective_dorm_locks: Array.isArray(response.effective_dorm_locks)
      ? response.effective_dorm_locks.filter((item): item is string => typeof item === "string")
      : [],
    elapsed_ms: safeDuration(response.elapsed_ms),
    events: Array.isArray(response.events)
      ? response.events.map((event): MoodTimelineEvent => ({
          cycle: event.cycle,
          kind: event.kind as MoodEventKind,
          moods_after: projectNumberRecord(event.moods_after),
          moods_before: projectNumberRecord(event.moods_before),
          operator: event.operator,
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
          ...(event.room !== undefined ? { room: event.room } : {}),
          rooms_after: projectStringArrayRecord(event.rooms_after),
          rooms_before: projectStringArrayRecord(event.rooms_before),
          seq: event.seq,
          shift: event.shift,
          ...(event.target !== undefined ? { target: event.target } : {}),
          time: event.time,
        }))
      : [],
    idle_candidates: Array.isArray(response.idle_candidates)
      ? response.idle_candidates.map((candidate): MoodIdleCandidate => ({
          cycle: candidate.cycle,
          mood: candidate.mood,
          operator: candidate.operator,
          options: Array.isArray(candidate.options)
            ? candidate.options.map((option) => ({
                free: Boolean(option.free),
                room: option.room,
                operators: Array.isArray(option.operators)
                  ? option.operators.map((op) => ({ mood: op.mood, name: op.name }))
                  : [],
              }))
            : [],
          ...(candidate.room !== undefined ? { room: candidate.room } : {}),
          shift: candidate.shift,
        }))
      : [],
    input_version: response.input_version,
    names: Array.isArray(response.names)
      ? response.names.filter((item): item is string => typeof item === "string")
      : [],
    points: Array.isArray(response.points)
      ? response.points.map((point): MoodTimelinePoint => ({
          moods: projectNumberRecord(point.moods),
          rates: projectMoodRatesRecord(point.rates),
          time: point.time,
        }))
      : [],
    segments: Array.isArray(response.segments)
      ? response.segments.map((segment): MoodTimelineSegment => ({
          cycle: segment.cycle,
          end: segment.end,
          rates: projectMoodRatesRecord(segment.rates),
          rooms: projectStringArrayRecord(segment.rooms),
          shift: segment.shift,
          start: segment.start,
        }))
      : [],
    total_hours: response.total_hours,
    warnings: Array.isArray(response.warnings)
      ? response.warnings.filter((item): item is string => typeof item === "string")
      : [],
  };
}
