import type { ContractAutoRotationMetadata, ContractRotationMode } from "@riic/contracts/solver-http";
import { normalizeServeRoomEfficiency } from "./efficiency.ts";
import { stripInternalFields } from "./internal-field-safety.ts";
import { isRotationProfile, rotationOption } from "./rotation-settings.ts";
import type {
  BaseBlueprint,
  RoomEfficiency,
  RotationJson,
  RotationProfile,
  RotationRoomLine,
  RotationShift,
  UserProfile,
} from "./types.ts";

type JsonRecord = Record<string, unknown>;

const AUTO_ROTATION_FACILITY_KINDS = new Set([
  "control_center",
  "trade_post",
  "factory",
  "power_plant",
  "dormitory",
  "office",
  "meeting_room",
  "training_room",
  "workshop",
  "recycle",
]);

export function isValidAutoRotationShape(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (!isObject(value)) return false;
  if (typeof value.mode !== "string" || value.mode.trim().length === 0) return false;
  if (value.complete !== undefined && typeof value.complete !== "boolean") return false;
  if (value.maa_execution_complete !== undefined && typeof value.maa_execution_complete !== "boolean") return false;
  if (value.fiammetta !== undefined && value.fiammetta !== null && !isObject(value.fiammetta)) return false;
  if (value.timing !== undefined) {
    if (!isObject(value.timing)) return false;
    if (
      value.timing.shift_hours !== undefined
      && (
        !Array.isArray(value.timing.shift_hours)
        || value.timing.shift_hours.length !== 2
        || !value.timing.shift_hours.every((hour) => typeof hour === "number" && Number.isFinite(hour) && hour > 0)
      )
    ) {
      return false;
    }
  }
  if (value.constant_dorm_support !== undefined) {
    if (
      !Array.isArray(value.constant_dorm_support)
      || !value.constant_dorm_support.every(
        (entry) =>
          Array.isArray(entry)
          && entry.length === 2
          && typeof entry[0] === "string"
          && Array.isArray(entry[1])
          && entry[1].every((op) => typeof op === "string"),
      )
    ) {
      return false;
    }
  }
  if (value.assignment_plans !== undefined && !Array.isArray(value.assignment_plans)) return false;
  if (!Array.isArray(value.rooms)) return false;
  for (const room of value.rooms) {
    if (!isObject(room)) return false;
    if (typeof room.room_id !== "string") return false;
    if (typeof room.facility !== "string" || !AUTO_ROTATION_FACILITY_KINDS.has(room.facility)) return false;
    if (room.main_complete !== undefined && typeof room.main_complete !== "boolean") return false;
    if (room.backup_complete !== undefined && typeof room.backup_complete !== "boolean") return false;
    if (
      room.main_missing_seats !== undefined
      && (typeof room.main_missing_seats !== "number" || !Number.isFinite(room.main_missing_seats) || room.main_missing_seats < 0)
    ) {
      return false;
    }
    if (
      room.backup_missing_seats !== undefined
      && (typeof room.backup_missing_seats !== "number" || !Number.isFinite(room.backup_missing_seats) || room.backup_missing_seats < 0)
    ) {
      return false;
    }
    if (room.main !== undefined && room.main !== null && !isObject(room.main)) return false;
    if (room.backup !== undefined && room.backup !== null && !isObject(room.backup)) return false;
  }
  return true;
}

const ROOM_EFFICIENCY_FIELDS = [
  "final_efficiency",
  "gold_equivalent_efficiency",
  "trade_score",
  "trade_pct",
  "trade_skill_pct",
  "trade_display_pct",
  "trade_gold_pct",
  "manu_score",
  "manu_prod_total",
  "manu_prod_skill",
  "manu_display_pct",
  "manu_storage_limit",
  "power_score",
  "power_skill_pct",
  "power_display_pct",
  "power_charge_speed_pct",
] as const satisfies readonly (keyof RoomEfficiency)[];

function isObject(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nullableNumber(value: unknown): number | null {
  return finiteNumber(value) ?? null;
}

function normalizedDailyProduction(value: unknown): RotationJson["daily"]["production"] | undefined {
  if (!isObject(value)) return undefined;
  const lmd = finiteNumber(value.lmd);
  const pureGold = finiteNumber(value.pure_gold);
  const battleRecords = finiteNumber(value.battle_records);
  const originiumShards = finiteNumber(value.originium_shards);
  const orundum = finiteNumber(value.orundum);
  const equivalentGold = finiteNumber(value.equivalent_gold);
  if (
    lmd === undefined || lmd < 0
    || pureGold === undefined || pureGold < 0
    || battleRecords === undefined || battleRecords < 0
    || originiumShards === undefined || originiumShards < 0
    || orundum === undefined || orundum < 0
  ) return undefined;
  return {
    lmd,
    pure_gold: pureGold,
    battle_records: battleRecords,
    originium_shards: originiumShards,
    orundum,
    ...(equivalentGold !== undefined && equivalentGold >= 0 ? { equivalent_gold: equivalentGold } : {}),
  };
}

function normalizedDroneProduction(value: unknown): RotationJson["daily"]["drone_production"] | undefined {
  if (!isObject(value)) return undefined;
  const lmd = finiteNumber(value.lmd);
  const pureGold = finiteNumber(value.pure_gold);
  const battleRecords = finiteNumber(value.battle_records);
  if (lmd === undefined || lmd < 0 || pureGold === undefined || pureGold < 0 || battleRecords === undefined || battleRecords < 0) return undefined;
  return { lmd, pure_gold: pureGold, battle_records: battleRecords };
}

function normalizedRoomLine(value: unknown, facility?: string): RotationRoomLine {
  if (!isObject(value)) return { room_id: "" };

  const usesWorkerFields = [
    "total_efficiency",
    "order_multiplier",
    "base_efficiency",
    "equivalent_efficiency",
    "gold_equivalent_efficiency",
    "global_efficiency",
    "trade_equivalent_efficiency",
    "trade_efficiency",
    "trade_skill_efficiency",
    "trade_display_efficiency",
    "manufacture_efficiency",
    "manufacture_skill_efficiency",
    "manufacture_display_efficiency",
    "power_efficiency",
    "power_skill_efficiency",
    "power_display_efficiency",
  ].some((field) => field in value);
  if (usesWorkerFields) {
    const normalized = normalizeServeRoomEfficiency(value, facility) as unknown as Record<string, unknown>;
    // 幂等：行可能已被归一化过一次（worker 字段已转成 score/pct 旧字段），
    // 二次归一化时把这些旧字段原样保留，避免把 power_skill_pct / trade_skill_pct /
    // manu_prod_skill / power_score 等吞掉。
    for (const field of ROOM_EFFICIENCY_FIELDS) {
      const number = finiteNumber(value[field]);
      if (number !== undefined) (normalized as Record<string, unknown>)[field] = number;
    }
    return normalized as unknown as RotationRoomLine;
  }

  const line: RotationRoomLine = {
    room_id: typeof value.room_id === "string" ? value.room_id : "",
  };
  for (const field of ROOM_EFFICIENCY_FIELDS) {
    const number = finiteNumber(value[field]);
    if (number !== undefined) line[field] = number;
  }
  if (line.final_efficiency === undefined) {
    const tradeBonus = finiteNumber(value.trade_pct) ?? finiteNumber(value.trade_display_pct);
    const manufactureScore = finiteNumber(value.manu_score);
    const manufactureBonus = finiteNumber(value.manu_prod_total);
    const powerScore = finiteNumber(value.power_score);
    const powerBonus = finiteNumber(value.power_charge_speed_pct) ?? finiteNumber(value.power_display_pct);
    const migratedFinal = finiteNumber(value.trade_score)
      ?? (tradeBonus !== undefined ? 1 + tradeBonus / 100 : undefined)
      ?? (manufactureScore !== undefined ? manufactureScore / 100 : undefined)
      ?? (manufactureBonus !== undefined ? 1 + manufactureBonus / 100 : undefined)
      ?? (powerScore !== undefined ? powerScore / 100 : undefined)
      ?? (powerBonus !== undefined ? 1 + powerBonus / 100 : undefined);
    if (migratedFinal !== undefined) line.final_efficiency = migratedFinal;
  }
  return line;
}

function normalizedShift(
  value: unknown,
  fallbackIndex: number,
  fallbackDuration: number,
  facilityByRoomId?: ReadonlyMap<string, string>,
): RotationShift {
  const shift = isObject(value) ? value : {};
  const efficiencies = isObject(shift.efficiencies) ? shift.efficiencies : {};
  const scores = isObject(shift.scores) ? shift.scores : {};
  const roomLines = Array.isArray(efficiencies.room_lines)
    ? efficiencies.room_lines
    : Array.isArray(scores.room_lines)
      ? scores.room_lines
      : [];
  const durationHours = finiteNumber(shift.duration_hours);

  return {
    index: Number.isInteger(shift.index) && Number(shift.index) >= 0 ? Number(shift.index) : fallbackIndex,
    duration_hours: durationHours !== undefined && durationHours > 0
      ? durationHours
      : fallbackDuration,
    active_teams: Array.isArray(shift.active_teams)
      ? shift.active_teams.filter((team): team is string => typeof team === "string")
      : [],
    resting_team: typeof shift.resting_team === "string" ? shift.resting_team : "",
    scores: {
      trade_score: finiteNumber(scores.trade_score) ?? finiteNumber(efficiencies.trade_efficiency) ?? 0,
      manu_prod_sum: finiteNumber(scores.manu_prod_sum)
        ?? (finiteNumber(efficiencies.manufacture_efficiency) ?? 0) * 100,
      power_charge_sum: finiteNumber(scores.power_charge_sum)
        ?? (finiteNumber(efficiencies.power_efficiency) ?? 0) * 100,
      room_lines: roomLines.map((line) => {
        const roomId = isObject(line) && typeof line.room_id === "string" ? line.room_id : "";
        return normalizedRoomLine(line, roomId ? facilityByRoomId?.get(roomId) : undefined);
      }),
    },
    weighted_trade: finiteNumber(shift.weighted_trade) ?? 0,
    weighted_manu: finiteNumber(shift.weighted_manu) ?? finiteNumber(shift.weighted_manufacture) ?? 0,
    weighted_power: finiteNumber(shift.weighted_power) ?? 0,
  };
}

function profileRotation(profile: unknown): JsonRecord {
  return isObject(profile) && isObject(profile.rotation) ? profile.rotation : {};
}

function validCandidateList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((candidate) => typeof candidate === "string");
}

function restoreAutoAssignmentPlanCandidates(
  sourcePlans: unknown,
  sanitizedPlans: unknown,
): void {
  if (!Array.isArray(sourcePlans) || !Array.isArray(sanitizedPlans)) return;
  for (let planIndex = 0; planIndex < sourcePlans.length; planIndex += 1) {
    const sourcePlan = sourcePlans[planIndex];
    const sanitizedPlan = sanitizedPlans[planIndex];
    if (!isObject(sourcePlan) || !isObject(sanitizedPlan)) continue;

    if (Array.isArray(sourcePlan.activated) && Array.isArray(sanitizedPlan.activated)) {
      for (let actIndex = 0; actIndex < sourcePlan.activated.length; actIndex += 1) {
        const sourceAct = sourcePlan.activated[actIndex];
        const sanitizedAct = sanitizedPlan.activated[actIndex];
        if (!isObject(sourceAct) || !isObject(sanitizedAct)) continue;
        if (!Array.isArray(sourceAct.slots) || !Array.isArray(sanitizedAct.slots)) continue;
        for (let slotIndex = 0; slotIndex < sourceAct.slots.length; slotIndex += 1) {
          const sourceSlot = sourceAct.slots[slotIndex];
          const sanitizedSlot = sanitizedAct.slots[slotIndex];
          if (
            isObject(sourceSlot)
            && isObject(sanitizedSlot)
            && sourceSlot.kind === "pick_one"
            && validCandidateList(sourceSlot.candidates)
          ) {
            sanitizedSlot.candidates = [...sourceSlot.candidates];
          }
        }
      }
    }

    if (
      Array.isArray(sourcePlan.control_candidate_requirements)
      && Array.isArray(sanitizedPlan.control_candidate_requirements)
    ) {
      for (let reqIndex = 0; reqIndex < sourcePlan.control_candidate_requirements.length; reqIndex += 1) {
        const sourceReq = sourcePlan.control_candidate_requirements[reqIndex];
        const sanitizedReq = sanitizedPlan.control_candidate_requirements[reqIndex];
        if (
          isObject(sourceReq)
          && isObject(sanitizedReq)
          && validCandidateList(sourceReq.candidates)
        ) {
          sanitizedReq.candidates = [...sourceReq.candidates];
        }
      }
    }
  }
}

function normalizedAutoRotation(
  value: unknown,
  fallbackDurations?: number[],
): ContractAutoRotationMetadata | null | undefined {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  if (typeof value.mode !== "string") return undefined;
  const sanitized = stripInternalFields(structuredClone(value));
  restoreAutoAssignmentPlanCandidates(value.assignment_plans, sanitized.assignment_plans);
  const timingObj = isObject(sanitized.timing) ? sanitized.timing : null;
  const rawShiftHours = timingObj && Array.isArray(timingObj.shift_hours) ? timingObj.shift_hours : null;
  const validFallbackDurations = Array.isArray(fallbackDurations)
    && fallbackDurations.length === 2
    && finiteNumber(fallbackDurations[0]) !== undefined
    && finiteNumber(fallbackDurations[1]) !== undefined
    ? [Number(fallbackDurations[0]), Number(fallbackDurations[1])] as [number, number]
    : null;
  const shiftHours: [number, number] = rawShiftHours && rawShiftHours.length === 2
    && finiteNumber(rawShiftHours[0]) !== undefined && finiteNumber(rawShiftHours[1]) !== undefined
    ? [Number(rawShiftHours[0]), Number(rawShiftHours[1])]
    : validFallbackDurations ?? [24, 24];
  const constantDormSupport: [string, string[]][] = Array.isArray(sanitized.constant_dorm_support)
    ? sanitized.constant_dorm_support
      .filter((entry): entry is [string, unknown[]] => Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1]))
      .map(([roomId, ops]) => [roomId, ops.filter((op): op is string => typeof op === "string")])
    : [];
  const rooms = Array.isArray(sanitized.rooms)
    ? sanitized.rooms
      .filter(isObject)
      .filter((room) => typeof room.room_id === "string" && typeof room.facility === "string")
      .map((room) => ({
        room_id: room.room_id as string,
        facility: room.facility as ContractAutoRotationMetadata["rooms"][number]["facility"],
        main: (room.main ?? null) as ContractAutoRotationMetadata["rooms"][number]["main"],
        main_complete: room.main_complete === true,
        main_missing_seats: finiteNumber(room.main_missing_seats) ?? 0,
        backup: (room.backup ?? null) as ContractAutoRotationMetadata["rooms"][number]["backup"],
        backup_complete: room.backup_complete === true,
        backup_missing_seats: finiteNumber(room.backup_missing_seats) ?? 0,
      }))
    : [];
  return {
    assignment_plans: Array.isArray(sanitized.assignment_plans)
      ? sanitized.assignment_plans as ContractAutoRotationMetadata["assignment_plans"]
      : [],
    complete: sanitized.complete === true,
    constant_dorm_support: constantDormSupport,
    fiammetta: (sanitized.fiammetta ?? null) as ContractAutoRotationMetadata["fiammetta"],
    maa_execution_complete: sanitized.maa_execution_complete === true,
    mode: sanitized.mode as string,
    rooms,
    timing: { shift_hours: shiftHours },
  };
}

function normalizedWarnings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function normalizedRotationMode(value: unknown, autoRotation: ContractAutoRotationMetadata | null | undefined): ContractRotationMode | undefined {
  if (value === "auto_rotation" || value === "timed") return value;
  if (autoRotation?.mode === "auto_rotation") return "auto_rotation";
  return undefined;
}

export function normalizeRotationResult({
  source,
  shifts,
  profile,
  layout,
  fallbackProfile,
  fallbackDurations: explicitFallbackDurations,
}: {
  source: unknown;
  shifts?: unknown[];
  profile?: unknown;
  layout?: BaseBlueprint;
  fallbackProfile: RotationProfile;
  fallbackDurations?: number[];
}): RotationJson {
  const rotation = isObject(source) ? source : {};
  const daily = isObject(rotation.daily) ? rotation.daily : {};
  const profileDaily = profileRotation(profile);
  const autoRotation = normalizedAutoRotation(rotation.auto_rotation, explicitFallbackDurations);
  const facilityByRoomId = new Map<string, string>();
  if (autoRotation) {
    for (const room of autoRotation.rooms) {
      facilityByRoomId.set(room.room_id, room.facility);
    }
  }
  if (layout && Array.isArray(layout.rooms)) {
    for (const room of layout.rooms) {
      if (typeof room.id === "string" && typeof room.kind === "string") {
        facilityByRoomId.set(room.id, room.kind);
      }
    }
  }
  const rotationMode = normalizedRotationMode(rotation.rotation_mode, autoRotation);
  const rawProfile = isRotationProfile(rotation.profile)
    ? rotation.profile
    : isRotationProfile(rotation.rotation)
      ? rotation.rotation
      : isObject(profile) && isRotationProfile(profile.rotation_profile)
        ? profile.rotation_profile
        : fallbackProfile;
  // auto_rotation 模式下绝不对外暴露或折叠成定时 main_backup_24_24 或 generic_main_backup。
  const rotationProfile: RotationProfile = rotationMode === "auto_rotation"
    ? "auto"
    : rawProfile;
  const rawShifts = shifts ?? (Array.isArray(rotation.shifts) ? rotation.shifts : []);
  const fallbackDurations = explicitFallbackDurations?.length
    ? explicitFallbackDurations
    : autoRotation
      ? [...autoRotation.timing.shift_hours]
      : rotationOption(rotationProfile).durations;
  const production = normalizedDailyProduction(daily.production);
  const droneProduction = normalizedDroneProduction(daily.drone_production);
  const warnings = normalizedWarnings(rotation.warnings);
  const dailyIsEstimate = typeof rotation.daily_is_estimate === "boolean"
    ? rotation.daily_is_estimate
    : undefined;
  const maaExecutionComplete = typeof rotation.maa_execution_complete === "boolean"
    ? rotation.maa_execution_complete
    : autoRotation
      ? autoRotation.maa_execution_complete
      : undefined;

  const normalized: RotationJson & {
    daily_is_estimate?: boolean;
    maa_execution_complete?: boolean;
  } = {
    profile: rotationProfile,
    ...(rotationMode !== undefined ? { rotation_mode: rotationMode } : {}),
    ...(autoRotation !== undefined ? { auto_rotation: autoRotation } : {}),
    ...(warnings !== undefined ? { warnings } : {}),
    ...(dailyIsEstimate !== undefined ? { daily_is_estimate: dailyIsEstimate } : {}),
    ...(maaExecutionComplete !== undefined ? { maa_execution_complete: maaExecutionComplete } : {}),
    shifts: rawShifts.map((shift, index) => normalizedShift(
      shift,
      index,
      fallbackDurations[index] ?? (index === 0 ? 12 : 6),
      facilityByRoomId,
    )),
    daily: {
      trade: nullableNumber(
        daily.trade
        ?? rotation.daily_trade_efficiency
        ?? profileDaily.daily_trade_efficiency
        ?? profileDaily.daily_trade
      ),
      manufacture: nullableNumber(
        daily.manufacture
        ?? daily.manu
        ?? rotation.daily_manufacture_efficiency
        ?? profileDaily.daily_manufacture_efficiency
        ?? profileDaily.daily_manu
      ),
      power: nullableNumber(
        daily.power
        ?? rotation.daily_power_efficiency
        ?? profileDaily.daily_power_efficiency
        ?? profileDaily.daily_power
      ),
      ...(production ? { production } : {}),
      ...(droneProduction ? { drone_production: droneProduction } : {}),
    },
  };
  return normalized;
}

export function rotationFallbackProfile(profile: UserProfile | undefined, fallback: RotationProfile): RotationProfile {
  return isRotationProfile(profile?.rotation_profile) ? profile.rotation_profile : fallback;
}
