import type {
  ContractAutoRotationMeta,
  ContractRotationMode,
  ContractScheduleModel,
} from "@riic/contracts/solver-http";
import { normalizeServeRoomEfficiency } from "./efficiency.ts";
import { stripInternalFields } from "./internal-field-safety.ts";
import {
  ROTATION_TOPOLOGY_SHIFTS,
  isRotationProfile,
  rotationDurations,
  rotationOption,
  rotationShiftCount,
} from "./rotation-settings.ts";
import type {
  BaseBlueprint,
  LegacyAutoRotationMetadata,
  RoomEfficiency,
  RotationJson,
  RotationProfile,
  RotationRoomLine,
  RotationShift,
  RotationTiming,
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

function isPositiveFiniteShiftHours(value: unknown): value is [number, number] {
  return (
    Array.isArray(value)
    && value.length === 2
    && value.every((hour) => typeof hour === "number" && Number.isFinite(hour) && hour > 0)
  );
}

export function isValidAutoRotationShape(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (!isObject(value)) return false;
  if (value.mode !== "auto_rotation") return false;
  if (value.complete !== undefined && typeof value.complete !== "boolean") return false;
  if (value.maa_execution_complete !== undefined && typeof value.maa_execution_complete !== "boolean") return false;
  if (value.fiammetta !== undefined && value.fiammetta !== null && !isObject(value.fiammetta)) return false;
  if (!isObject(value.timing) || !isPositiveFiniteShiftHours(value.timing.shift_hours)) {
    return false;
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

export function resolveRawRotationProfile(
  rotation: Record<string, unknown>,
  profile?: unknown,
): RotationProfile | undefined {
  if (isRotationProfile(rotation.profile)) return rotation.profile;
  if (isRotationProfile(rotation.rotation)) return rotation.rotation;
  if (isObject(profile) && isRotationProfile(profile.rotation_profile)) return profile.rotation_profile;
  return undefined;
}

function shiftHoursMatch(actual: unknown, expected: readonly number[]): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return expected.every((hour, index) => {
    const candidate = actual[index];
    return typeof candidate === "number" && Number.isFinite(candidate) && Math.abs(candidate - hour) <= 1e-6;
  });
}

function exactShiftHoursMatch(actual: unknown, expected: readonly number[]): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return expected.every((hour, index) => actual[index] === hour);
}

function isNamedTimedPreset(profile: RotationProfile | null | undefined): boolean {
  return Boolean(
    profile
    && profile !== "auto"
    && profile !== "generic_single"
    && profile !== "generic_main_backup"
    && profile !== "generic_abc",
  );
}

export function hasExplicitInvalidShiftDuration(shifts: unknown): boolean {
  if (!Array.isArray(shifts)) return false;
  return shifts.some((shift) => {
    if (!isObject(shift)) return true;
    if (!Object.prototype.hasOwnProperty.call(shift, "duration_hours") || shift.duration_hours === undefined) {
      return false;
    }
    return typeof shift.duration_hours !== "number"
      || !Number.isFinite(shift.duration_hours)
      || shift.duration_hours <= 0;
  });
}

export function isValidRotationAutoContract(input: {
  rotation: Record<string, unknown>;
  profile?: unknown;
  topLevelMode?: unknown;
  expectedMode?: "auto_rotation" | "timed";
}): boolean {
  const { rotation, profile, topLevelMode, expectedMode } = input;
  if (rotation.shifts !== undefined && hasExplicitInvalidShiftDuration(rotation.shifts)) {
    return false;
  }
  if (
    topLevelMode !== undefined
    && topLevelMode !== null
    && topLevelMode !== "auto_rotation"
    && topLevelMode !== "timed"
  ) {
    return false;
  }
  if (
    rotation.rotation_mode !== undefined
    && rotation.rotation_mode !== null
    && rotation.rotation_mode !== "auto_rotation"
    && rotation.rotation_mode !== "timed"
  ) {
    return false;
  }
  const topMode = topLevelMode === "auto_rotation" || topLevelMode === "timed" ? topLevelMode : null;
  const fieldMode = rotation.rotation_mode === "auto_rotation" || rotation.rotation_mode === "timed"
    ? rotation.rotation_mode
    : null;
  if (topMode !== null && fieldMode !== null && topMode !== fieldMode) return false;
  const effectiveMode = fieldMode ?? topMode;
  const resolvedProfile = resolveRawRotationProfile(rotation, profile);
  const hasAutoMeta = rotation.auto_rotation !== undefined && rotation.auto_rotation !== null;
  if (hasAutoMeta && !isValidAutoRotationShape(rotation.auto_rotation)) {
    return false;
  }
  if (hasAutoMeta) {
    if (!Array.isArray(rotation.shifts) || rotation.shifts.length !== 2) {
      return false;
    }
    const shiftHours = rotation.shifts.map((shift) => (isObject(shift) ? shift.duration_hours : undefined));
    if (!isPositiveFiniteShiftHours(shiftHours)) {
      return false;
    }
    const metaHours = (rotation.auto_rotation as { timing: { shift_hours: [number, number] } }).timing.shift_hours;
    if (
      Math.abs(shiftHours[0] - metaHours[0]) > 1e-6
      || Math.abs(shiftHours[1] - metaHours[1]) > 1e-6
    ) {
      return false;
    }
  }
  if (expectedMode === "auto_rotation") {
    if (effectiveMode === "timed") return false;
    return hasAutoMeta;
  }
  if (expectedMode === "timed") {
    if (effectiveMode === "auto_rotation") return false;
    if (resolvedProfile === "auto") return false;
    return !hasAutoMeta;
  }
  if (effectiveMode === "auto_rotation" || resolvedProfile === "auto" || hasAutoMeta) {
    if (effectiveMode === "timed") return false;
    return hasAutoMeta;
  }
  return true;
}

function allowedCustomTimingProfiles(
  custom: Exclude<RotationTiming, string>,
): readonly RotationProfile[] {
  if (custom.topology === "single") {
    if (exactShiftHoursMatch(custom.shift_hours, [24])) {
      return ["generic_single", "single_24"];
    }
    return ["generic_single"];
  }
  if (custom.topology === "main_backup") {
    if (exactShiftHoursMatch(custom.shift_hours, [12, 12])) {
      return ["generic_main_backup", "main_backup_12_12"];
    }
    if (exactShiftHoursMatch(custom.shift_hours, [24, 24])) {
      return ["generic_main_backup", "main_backup_24_24"];
    }
    return ["generic_main_backup"];
  }
  if (custom.topology === "abc") {
    if (exactShiftHoursMatch(custom.shift_hours, [12, 6, 6])) {
      return ["generic_abc", "abc_12_6_6"];
    }
    if (exactShiftHoursMatch(custom.shift_hours, [12, 12, 12])) {
      return ["generic_abc", "abc_12_12_12"];
    }
    return ["generic_abc"];
  }
  return exactShiftHoursMatch(custom.shift_hours, [24, 24])
    ? ["auto", "generic_main_backup", "main_backup_24_24"]
    : ["auto", "generic_main_backup"];
}

export function isValidContractAutoMetaShape(value: unknown): value is ContractAutoRotationMeta {
  if (!isObject(value)) return false;
  if (value.mode !== "auto_rotation") return false;
  if (typeof value.complete !== "boolean") return false;
  if (!isObject(value.fiammetta) || typeof value.fiammetta.enabled !== "boolean") return false;
  if (!isObject(value.timing) || !isPositiveFiniteShiftHours(value.timing.shift_hours)) {
    return false;
  }
  if (!Array.isArray(value.constant_dorm_support)) return false;
  for (const entry of value.constant_dorm_support) {
    if (
      !isObject(entry)
      || typeof entry.room_id !== "string"
      || !Array.isArray(entry.operators)
      || !entry.operators.every((op) => typeof op === "string")
    ) {
      return false;
    }
  }
  return true;
}

export function isValidContractScheduleAutoContract(input: {
  schedule: Record<string, unknown>;
  profile?: unknown;
  expectedMode?: "auto_rotation" | "timed";
}): boolean {
  const { schedule, profile, expectedMode } = input;
  if (schedule.shifts !== undefined && hasExplicitInvalidShiftDuration(schedule.shifts)) {
    return false;
  }
  if (
    schedule.rotation_mode !== "auto_rotation"
    && schedule.rotation_mode !== "timed"
  ) {
    return false;
  }
  if (typeof schedule.execution_complete !== "boolean") return false;
  if (typeof schedule.daily_is_estimate !== "boolean") return false;
  const effectiveMode = schedule.rotation_mode;
  const resolvedProfile = isRotationProfile(schedule.profile_key)
    ? schedule.profile_key
    : isObject(profile) && isRotationProfile(profile.rotation_profile)
      ? profile.rotation_profile
      : undefined;
  const hasAutoMeta = schedule.auto_metadata !== undefined && schedule.auto_metadata !== null;
  if (hasAutoMeta && !isValidContractAutoMetaShape(schedule.auto_metadata)) {
    return false;
  }
  if (hasAutoMeta) {
    if (!Array.isArray(schedule.shifts) || schedule.shifts.length !== 2) {
      return false;
    }
    const shiftHours = schedule.shifts.map((shift) => (isObject(shift) ? shift.duration_hours : undefined));
    if (!isPositiveFiniteShiftHours(shiftHours)) {
      return false;
    }
    const metaHours = (schedule.auto_metadata as ContractAutoRotationMeta).timing.shift_hours;
    if (
      Math.abs(shiftHours[0] - metaHours[0]) > 1e-6
      || Math.abs(shiftHours[1] - metaHours[1]) > 1e-6
    ) {
      return false;
    }
  }
  if (expectedMode === "auto_rotation") {
    return effectiveMode === "auto_rotation" && hasAutoMeta;
  }
  if (expectedMode === "timed") {
    if (effectiveMode !== "timed") return false;
    if (resolvedProfile === "auto") return false;
    return !hasAutoMeta;
  }
  if (effectiveMode === "auto_rotation" || resolvedProfile === "auto" || hasAutoMeta) {
    return effectiveMode === "auto_rotation" && hasAutoMeta;
  }
  return true;
}

export function isValidContractScheduleTimingOutput(input: {
  schedule: Partial<ContractScheduleModel> & Record<string, unknown>;
  requested: RotationTiming;
  profile?: unknown;
}): boolean {
  const { schedule, requested, profile } = input;
  const autoRequested = requested === "auto" || (typeof requested === "object" && requested.topology === "auto");
  const custom = typeof requested === "string" ? null : requested;
  const count = custom
    ? (custom.topology === "auto" ? custom.shift_hours.length : ROTATION_TOPOLOGY_SHIFTS[custom.topology])
    : rotationShiftCount(requested as RotationProfile);
  const expectedProfile = custom || autoRequested ? null : (requested as RotationProfile);
  const allowedCustomProfiles = custom && !autoRequested ? allowedCustomTimingProfiles(custom) : null;
  const allowedAutoProfiles = autoRequested
    ? (custom
        ? allowedCustomTimingProfiles(custom)
        : (["auto", "generic_main_backup", "main_backup_24_24"] as const))
    : null;
  const namedDurations = custom ? null : rotationDurations(requested as RotationProfile);
  const expectedShiftHours = custom
    ? custom.shift_hours
    : namedDurations && namedDurations.length > 0
      ? namedDurations
      : null;

  if (!isValidContractScheduleAutoContract({
    schedule,
    profile,
    expectedMode: autoRequested ? "auto_rotation" : "timed",
  })) {
    return false;
  }
  const allowedProfiles = expectedProfile !== null
    ? [expectedProfile]
    : (allowedCustomProfiles ?? allowedAutoProfiles);
  if (allowedProfiles !== null) {
    if (typeof schedule.profile_key !== "string" || !allowedProfiles.includes(schedule.profile_key as RotationProfile)) {
      return false;
    }
    if (isObject(profile) && profile.rotation_profile !== undefined) {
      const profileRot = profile.rotation_profile;
      const autoProfileAllowed = autoRequested
        ? ["auto", "generic_main_backup", "main_backup_24_24"].includes(String(profileRot))
        : allowedProfiles.includes(profileRot as RotationProfile);
      if (!autoProfileAllowed) {
        return false;
      }
    }
  }
  if (!Array.isArray(schedule.shifts) || schedule.shifts.length !== count || !schedule.shifts.every(isObject)) {
    return false;
  }
  const shiftDurations = schedule.shifts.map((shift) => shift.duration_hours);
  if (!shiftDurations.every((hour) => typeof hour === "number" && Number.isFinite(hour) && hour > 0)) {
    return false;
  }
  if (expectedShiftHours) {
    const resolvedProfile = isRotationProfile(schedule.profile_key) ? schedule.profile_key : undefined;
    const compareShiftHours =
      requested === "auto" || isNamedTimedPreset(expectedProfile) || isNamedTimedPreset(resolvedProfile)
        ? exactShiftHoursMatch
        : shiftHoursMatch;
    if (schedule.auto_metadata !== undefined && schedule.auto_metadata !== null) {
      const autoTiming = isObject(schedule.auto_metadata) && isObject(schedule.auto_metadata.timing)
        ? schedule.auto_metadata.timing.shift_hours
        : undefined;
      if (!compareShiftHours(autoTiming, expectedShiftHours)) {
        return false;
      }
    }
    if (!compareShiftHours(shiftDurations, expectedShiftHours)) {
      return false;
    }
  }
  return true;
}

export function isValidRotationTimingOutput(input: {
  rotation: Record<string, unknown>;
  requested: RotationTiming;
  profile?: unknown;
  topLevelMode?: unknown;
  allowLegacyProfileAlias?: boolean;
}): boolean {
  const { rotation, requested, profile, topLevelMode, allowLegacyProfileAlias = false } = input;
  const autoRequested = requested === "auto" || (typeof requested === "object" && requested.topology === "auto");
  const custom = typeof requested === "string" ? null : requested;
  const count = custom
    ? (custom.topology === "auto" ? custom.shift_hours.length : ROTATION_TOPOLOGY_SHIFTS[custom.topology])
    : rotationShiftCount(requested as RotationProfile);
  const expectedProfile = custom || autoRequested ? null : (requested as RotationProfile);
  const allowedCustomProfiles = custom && !autoRequested ? allowedCustomTimingProfiles(custom) : null;
  const allowedAutoProfiles = autoRequested
    ? (custom
        ? allowedCustomTimingProfiles(custom)
        : (["auto", "generic_main_backup", "main_backup_24_24"] as const))
    : null;
  const namedDurations = custom ? null : rotationDurations(requested as RotationProfile);
  const expectedShiftHours = custom
    ? custom.shift_hours
    : namedDurations && namedDurations.length > 0
      ? namedDurations
      : null;

  const modeValid = isValidRotationAutoContract({
    rotation,
    profile,
    topLevelMode,
    expectedMode: autoRequested ? "auto_rotation" : "timed",
  });
  if (!modeValid) return false;
  if (expectedProfile !== null || allowedCustomProfiles !== null) {
    const allowedProfiles = expectedProfile !== null ? [expectedProfile] : allowedCustomProfiles!;
    if (allowLegacyProfileAlias) {
      if (rotation.profile !== undefined && !isRotationProfile(rotation.profile)) return false;
      if (rotation.profile === undefined && rotation.rotation !== undefined && !isRotationProfile(rotation.rotation)) {
        return false;
      }
      const resolved = resolveRawRotationProfile(rotation, profile);
      if (resolved !== undefined && !allowedProfiles.includes(resolved)) return false;
    } else if (typeof rotation.profile !== "string" || !allowedProfiles.includes(rotation.profile as RotationProfile)) {
      return false;
    }
  } else if (allowedAutoProfiles !== null) {
    if (allowLegacyProfileAlias) {
      if (rotation.profile !== undefined && !isRotationProfile(rotation.profile)) return false;
      if (rotation.profile === undefined && rotation.rotation !== undefined && !isRotationProfile(rotation.rotation)) {
        return false;
      }
      const explicitRotationProfile = isRotationProfile(rotation.profile)
        ? rotation.profile
        : isRotationProfile(rotation.rotation)
          ? rotation.rotation
          : undefined;
      if (explicitRotationProfile !== undefined && !allowedAutoProfiles.includes(explicitRotationProfile)) {
        return false;
      }
    } else if (typeof rotation.profile !== "string" || !allowedAutoProfiles.includes(rotation.profile as RotationProfile)) {
      return false;
    }
  }
  if (!Array.isArray(rotation.shifts) || rotation.shifts.length !== count || !rotation.shifts.every(isObject)) {
    return false;
  }
  const shiftDurations = rotation.shifts.map((shift) => shift.duration_hours);
  if (!shiftDurations.every((hour) => typeof hour === "number" && Number.isFinite(hour) && hour > 0)) {
    return false;
  }
  if (expectedShiftHours) {
    const resolvedProfile = resolveRawRotationProfile(rotation, profile);
    const compareShiftHours =
      requested === "auto" || isNamedTimedPreset(expectedProfile) || isNamedTimedPreset(resolvedProfile)
        ? exactShiftHoursMatch
        : shiftHoursMatch;
    if (rotation.auto_rotation !== undefined && rotation.auto_rotation !== null) {
      const autoTiming = isObject(rotation.auto_rotation) && isObject(rotation.auto_rotation.timing)
        ? rotation.auto_rotation.timing.shift_hours
        : undefined;
      if (!compareShiftHours(autoTiming, expectedShiftHours)) {
        return false;
      }
    }
    if (!compareShiftHours(shiftDurations, expectedShiftHours)) {
      return false;
    }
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
): LegacyAutoRotationMetadata | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isValidAutoRotationShape(value) || !isObject(value)) {
    throw new Error("Invalid auto_rotation metadata.");
  }
  const sanitized = stripInternalFields(structuredClone(value));
  restoreAutoAssignmentPlanCandidates(value.assignment_plans, sanitized.assignment_plans);
  const timingObj = sanitized.timing as { shift_hours: [number, number] };
  const shiftHours: [number, number] = [Number(timingObj.shift_hours[0]), Number(timingObj.shift_hours[1])];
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
        facility: room.facility as LegacyAutoRotationMetadata["rooms"][number]["facility"],
        main: (room.main ?? null) as LegacyAutoRotationMetadata["rooms"][number]["main"],
        main_complete: room.main_complete === true,
        main_missing_seats: finiteNumber(room.main_missing_seats) ?? 0,
        backup: (room.backup ?? null) as LegacyAutoRotationMetadata["rooms"][number]["backup"],
        backup_complete: room.backup_complete === true,
        backup_missing_seats: finiteNumber(room.backup_missing_seats) ?? 0,
      }))
    : [];
  return {
    assignment_plans: Array.isArray(sanitized.assignment_plans)
      ? sanitized.assignment_plans as LegacyAutoRotationMetadata["assignment_plans"]
      : [],
    complete: sanitized.complete === true,
    constant_dorm_support: constantDormSupport,
    fiammetta: (sanitized.fiammetta ?? null) as LegacyAutoRotationMetadata["fiammetta"],
    maa_execution_complete: sanitized.maa_execution_complete === true,
    mode: "auto_rotation",
    rooms,
    timing: { shift_hours: shiftHours },
  };
}

function normalizedWarnings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function normalizedRotationMode(value: unknown, autoRotation: LegacyAutoRotationMetadata | null | undefined): ContractRotationMode | undefined {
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
  expectedMode,
  topLevelMode,
}: {
  source: unknown;
  shifts?: unknown[];
  profile?: unknown;
  layout?: BaseBlueprint;
  fallbackProfile: RotationProfile;
  fallbackDurations?: number[];
  expectedMode?: "auto_rotation" | "timed";
  topLevelMode?: unknown;
}): RotationJson {
  const rotation = isObject(source) ? source : {};
  const contractRotation = shifts !== undefined && rotation.shifts === undefined
    ? { ...rotation, shifts }
    : rotation;
  if (!isValidRotationAutoContract({ rotation: contractRotation, profile, topLevelMode, expectedMode })) {
    throw new Error("Invalid rotation mode or auto_rotation contract.");
  }
  const daily = isObject(rotation.daily) ? rotation.daily : {};
  const profileDaily = profileRotation(profile);
  const autoRotation = normalizedAutoRotation(rotation.auto_rotation);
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
  const rotationMode = normalizedRotationMode(rotation.rotation_mode ?? topLevelMode, autoRotation);
  const rawProfile = resolveRawRotationProfile(rotation, profile) ?? fallbackProfile;
  // auto_rotation 模式下绝不对外暴露或折叠成定时 main_backup_24_24 或 generic_main_backup。
  const rotationProfile: RotationProfile = rotationMode === "auto_rotation"
    ? "auto"
    : rawProfile;
  const rawShifts = shifts ?? (Array.isArray(rotation.shifts) ? rotation.shifts : []);
  if (hasExplicitInvalidShiftDuration(rawShifts)) {
    throw new Error("Invalid shift duration_hours.");
  }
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
