import type {
  ContractFacilityKind,
  ManualEvaluateMode,
  ManualEvaluateResponse,
  ManualOutputKind,
  MoodEventKind,
  MoodSimulateResponse,
} from "@riic/contracts/solver-http";
import { ROTATION_TOPOLOGY_SHIFTS, rotationDurations, rotationShiftCount } from "@riic/arknights-domain/rotation-settings";
import type { RotationProfile, RotationTiming } from "@riic/arknights-domain/types";

const FACILITY_KINDS = new Set<ContractFacilityKind>([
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
const MANUAL_OUTPUT_KINDS = new Set<ManualOutputKind>([
  "lmd",
  "pure_gold",
  "battle_records",
  "originium_shards",
  "power",
]);
const MOOD_EVENT_KINDS = new Set<MoodEventKind>([
  "entry",
  "idle",
  "skipped",
  "shift_change",
  "mood_zero",
  "mood_full",
]);
const isValidFacilityKind = (value: unknown): value is ContractFacilityKind =>
  typeof value === "string" && FACILITY_KINDS.has(value as ContractFacilityKind);
const isOptionalFacilityKind = (value: unknown): boolean =>
  value === undefined || value === null || isValidFacilityKind(value);
const isOptionalManualOutputKind = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === "string" && MANUAL_OUTPUT_KINDS.has(value as ManualOutputKind));
const isValidMoodEventKind = (value: unknown): value is MoodEventKind =>
  typeof value === "string" && MOOD_EVENT_KINDS.has(value as MoodEventKind);

const record=(value: unknown): value is Record<string,unknown> => value!==null && typeof value==="object" && !Array.isArray(value);
const finiteNumber=(value: unknown): value is number => typeof value==="number" && Number.isFinite(value);
const nonNegativeNumber=(value: unknown): value is number => finiteNumber(value) && value>=0;
const positiveNumber=(value: unknown): value is number => finiteNumber(value) && value>0;
const stringArray=(value: unknown): value is string[] => Array.isArray(value) && value.every(item=>typeof item==="string");
const optionalString=(value: unknown): boolean => value === undefined || value === null || typeof value === "string";
const optionalFiniteNumber=(value: unknown): boolean => value === undefined || value === null || finiteNumber(value);
const isValidMoodRateLedger = (value: unknown): boolean => {
  if (!record(value)) return false;
  if (!finiteNumber(value.consume) || !finiteNumber(value.recover) || !finiteNumber(value.net)) return false;
  if (!Array.isArray(value.items)) return false;
  return value.items.every((item) =>
    record(item)
    && typeof item.applied === "boolean"
    && finiteNumber(item.delta)
    && typeof item.label === "string"
    && typeof item.rule_id === "string"
    && typeof item.scope === "string"
    && (item.side === "consume" || item.side === "recover")
    && optionalString(item.owner)
    && optionalString(item.skill),
  );
};
const isValidMoodRatesRecord = (value: unknown): boolean =>
  record(value) && Object.values(value).every(isValidMoodRateLedger);
const isValidStringArrayRecord = (value: unknown): boolean =>
  record(value) && Object.values(value).every(stringArray);
const isValidNumberRecord = (value: unknown): boolean =>
  record(value) && Object.values(value).every(finiteNumber);

function isAutoRequested(requested: RotationTiming): boolean {
  return requested === "auto" || (typeof requested === "object" && requested.topology === "auto");
}

function isAutoRotationOutput(rotation: Record<string, unknown>, topLevelMode: unknown): boolean {
  const topMode = typeof topLevelMode === "string" ? topLevelMode : null;
  const fieldMode = typeof rotation.rotation_mode === "string" ? rotation.rotation_mode : null;
  if (topMode !== null && fieldMode !== null && topMode !== fieldMode) return false;
  const rotationMode = fieldMode ?? topMode;
  const autoMetaMode = record(rotation.auto_rotation) && typeof rotation.auto_rotation.mode === "string"
    ? rotation.auto_rotation.mode
    : null;
  if (rotationMode !== null && rotationMode !== "auto_rotation") return false;
  if (autoMetaMode !== null && autoMetaMode !== "auto_rotation") return false;
  return rotationMode === "auto_rotation" || autoMetaMode === "auto_rotation";
}

function hasTimedModeConflict(rotation: Record<string, unknown>, topLevelMode: unknown): boolean {
  if (typeof topLevelMode === "string" && topLevelMode !== "timed") return true;
  if (typeof rotation.rotation_mode === "string" && rotation.rotation_mode !== "timed") return true;
  if (record(rotation.auto_rotation) && rotation.auto_rotation.mode === "auto_rotation") return true;
  if (rotation.auto_rotation !== undefined && rotation.auto_rotation !== null) return true;
  if (rotation.profile === "auto") return true;
  return false;
}

function shiftHoursMatch(actual: unknown, expected: readonly number[]): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return expected.every((hour, index) => {
    const candidate = actual[index];
    return typeof candidate === "number" && Number.isFinite(candidate) && Math.abs(candidate - hour) <= 1e-6;
  });
}

/** Reject partial successful responses before accepting an engine as the winner. */
export function assertCompleteSolverOutput(payload: {
  profile: Record<string,unknown>; rotation: Record<string,unknown>; maa: Record<string,unknown>; rotation_mode?: unknown;
}, requested: RotationTiming): void {
  // 自定义时长与自动轮换各自按契约语义校验，不将 auto 误判为定时 main_backup_24_24。
  const autoRequested = isAutoRequested(requested);
  const custom = typeof requested === "string" ? null : requested;
  const count = custom
    ? (custom.topology === "auto" ? custom.shift_hours.length : ROTATION_TOPOLOGY_SHIFTS[custom.topology])
    : rotationShiftCount(requested as RotationProfile);
  const expectedProfile = custom || autoRequested ? null : (requested as RotationProfile);
  const namedDurations = custom ? null : rotationDurations(requested as RotationProfile);
  const expectedShiftHours = custom
    ? custom.shift_hours
    : namedDurations && namedDurations.length > 0
      ? namedDurations
      : null;
  const {maa,rotation}=payload;
  if (payload.profile.schema_version!==4 || !Array.isArray(payload.profile.domains) || payload.profile.domains.length===0
    || !record(payload.profile.summary) || typeof payload.profile.summary.owned!=="number" || payload.profile.summary.owned<=0) {
    throw new Error("Solver returned an incomplete account profile.");
  }
  const modeValid = autoRequested
    ? isAutoRotationOutput(rotation, payload.rotation_mode)
    : !hasTimedModeConflict(rotation, payload.rotation_mode);
  if (!modeValid
    || (expectedProfile !== null && rotation.profile !== expectedProfile)
    || !Array.isArray(rotation.shifts) || rotation.shifts.length!==count || !rotation.shifts.every(record)) {
    throw new Error("Solver returned an incomplete or mismatched rotation.");
  }
  const shiftDurations = rotation.shifts.map((shift) => shift.duration_hours);
  if (!shiftDurations.every(positiveNumber)) {
    throw new Error("Solver returned an incomplete or mismatched rotation.");
  }
  if (expectedShiftHours) {
    if (rotation.auto_rotation !== undefined && rotation.auto_rotation !== null) {
      const autoTiming = record(rotation.auto_rotation) && record(rotation.auto_rotation.timing)
        ? rotation.auto_rotation.timing.shift_hours
        : undefined;
      if (!shiftHoursMatch(autoTiming, expectedShiftHours)) {
        throw new Error("Solver returned an incomplete or mismatched rotation.");
      }
    }
    if (!shiftHoursMatch(shiftDurations, expectedShiftHours)) {
      throw new Error("Solver returned an incomplete or mismatched rotation.");
    }
  }
  if (rotation.auto_rotation !== undefined && rotation.auto_rotation !== null && !record(rotation.auto_rotation)) {
    throw new Error("Solver returned an incomplete or mismatched rotation.");
  }
  if (
    record(rotation.auto_rotation)
    && rotation.auto_rotation.rooms !== undefined
    && (
      !Array.isArray(rotation.auto_rotation.rooms)
      || !rotation.auto_rotation.rooms.every((room) =>
        record(room) && typeof room.room_id === "string" && isValidFacilityKind(room.facility),
      )
    )
  ) {
    throw new Error("Solver returned an incomplete or mismatched rotation.");
  }
  if (typeof maa.title!=="string" || !maa.title.trim() || typeof maa.description!=="string"
    || (typeof maa.planTimes!=="string" && typeof maa.planTimes!=="number")
    || !Array.isArray(maa.plans) || maa.plans.length!==count) {
    throw new Error("Solver returned incomplete MAA plans.");
  }
  for (const plan of maa.plans) {
    if(!record(plan) || typeof plan.name!=="string" || !plan.name.trim() || !record(plan.rooms) || Object.keys(plan.rooms).length===0) {
      throw new Error("Solver returned an incomplete MAA plan.");
    }
    for(const [kind, rooms] of Object.entries(plan.rooms)) {
      if (!Array.isArray(rooms)) {
        throw new Error("Solver returned invalid MAA rooms.");
      }
      if (kind === "training") {
        if (!rooms.every((room) =>
          record(room)
          && (room.operatorsA === undefined || stringArray(room.operatorsA))
          && (room.operatorsB === undefined || stringArray(room.operatorsB))
          && (room.skip === undefined || room.skip === null || typeof room.skip === "boolean")
        )) {
          throw new Error("Solver returned invalid MAA rooms.");
        }
        continue;
      }
      if(!rooms.every(room=>record(room) && Array.isArray(room.operators))) {
        throw new Error("Solver returned invalid MAA rooms.");
      }
    }
  }
}

function isValidDailyTotals(value: unknown): boolean {
  if (!record(value)) return false;
  if (!finiteNumber(value.manufacture) || !finiteNumber(value.power) || !finiteNumber(value.trade)) return false;
  if (!record(value.production)) return false;
  if (!(
    nonNegativeNumber(value.production.lmd)
    && nonNegativeNumber(value.production.pure_gold)
    && nonNegativeNumber(value.production.battle_records)
    && nonNegativeNumber(value.production.originium_shards)
    && nonNegativeNumber(value.production.orundum)
    && (value.production.equivalent_gold === undefined
      || value.production.equivalent_gold === null
      || nonNegativeNumber(value.production.equivalent_gold))
  )) {
    return false;
  }
  if (value.drone_production !== undefined && value.drone_production !== null) {
    if (!record(value.drone_production)) return false;
    if (
      !nonNegativeNumber(value.drone_production.lmd)
      || !nonNegativeNumber(value.drone_production.pure_gold)
      || !nonNegativeNumber(value.drone_production.battle_records)
    ) {
      return false;
    }
  }
  return true;
}

function isValidMaaPlanContainer(value: unknown): boolean {
  if (!record(value) || typeof value.name !== "string" || !value.name.trim()) return false;
  if (!record(value.rooms)) return false;
  for (const [kind, rooms] of Object.entries(value.rooms)) {
    if (!Array.isArray(rooms)) return false;
    if (kind === "training") {
      if (!rooms.every((room) =>
        record(room)
        && (room.operatorsA === undefined || stringArray(room.operatorsA))
        && (room.operatorsB === undefined || stringArray(room.operatorsB))
        && (room.skip === undefined || room.skip === null || typeof room.skip === "boolean")
      )) {
        return false;
      }
      continue;
    }
    if (!rooms.every((room) => record(room) && Array.isArray(room.operators))) return false;
  }
  return true;
}

export function assertValidManualEvaluateResponse(
  value: unknown,
  expectedMode?: ManualEvaluateMode,
): asserts value is ManualEvaluateResponse {
  if (!record(value)) {
    throw new Error("Manual evaluate response must be an object.");
  }
  if (value.mode !== "schedule" && value.mode !== "efficiency") {
    throw new Error("Manual evaluate response mode is invalid.");
  }
  if (expectedMode !== undefined && value.mode !== expectedMode) {
    throw new Error(`Manual evaluate response mode ${value.mode} does not match requested mode ${expectedMode}.`);
  }
  if (!nonNegativeNumber(value.elapsed_ms) || !isValidDailyTotals(value.daily)) {
    throw new Error("Manual evaluate response daily summary is invalid.");
  }
  if (
    !record(value.drone_accounting)
    || !Array.isArray(value.drone_accounting.per_shift)
    || !value.drone_accounting.per_shift.every((item) =>
      record(item)
      && Number.isInteger(item.shift_index)
      && nonNegativeNumber(item.battle_records_per_day)
      && nonNegativeNumber(item.lmd_per_day)
      && nonNegativeNumber(item.pure_gold_per_day)
      && isOptionalFacilityKind(item.target_facility)
      && optionalString(item.target_room_id),
    )
    || !nonNegativeNumber(value.drone_accounting.total_battle_records_per_day)
    || !nonNegativeNumber(value.drone_accounting.total_lmd_per_day)
    || !nonNegativeNumber(value.drone_accounting.total_pure_gold_per_day)
  ) {
    throw new Error("Manual evaluate response drone_accounting is invalid.");
  }
  if (!Array.isArray(value.shifts) || value.shifts.length === 0) {
    throw new Error("Manual evaluate response shifts must be non-empty.");
  }
  for (const shift of value.shifts) {
    if (
      !record(shift)
      || !Number.isInteger(shift.index)
      || Number(shift.index) < 0
      || !positiveNumber(shift.duration_hours)
      || !finiteNumber(shift.manufacture_efficiency)
      || !finiteNumber(shift.power_efficiency)
      || !finiteNumber(shift.trade_efficiency)
      || !finiteNumber(shift.weighted_manufacture)
      || !finiteNumber(shift.weighted_power)
      || !finiteNumber(shift.weighted_trade)
    ) {
      throw new Error("Manual evaluate response shift entry is invalid.");
    }
  }
  if (!Array.isArray(value.rooms_by_shift) || value.rooms_by_shift.length !== value.shifts.length) {
    throw new Error("Manual evaluate response rooms_by_shift does not match shifts.");
  }
  for (const shiftRooms of value.rooms_by_shift) {
    if (!Array.isArray(shiftRooms)) {
      throw new Error("Manual evaluate response rooms_by_shift entry is invalid.");
    }
    for (const room of shiftRooms) {
      if (
        !record(room)
        || typeof room.room_id !== "string"
        || !isValidFacilityKind(room.facility)
        || !stringArray(room.members)
        || !finiteNumber(room.base_efficiency)
        || !finiteNumber(room.final_efficiency)
        || !finiteNumber(room.global_efficiency)
        || !finiteNumber(room.gold_equivalent_efficiency)
        || !finiteNumber(room.order_multiplier)
        || !finiteNumber(room.skill_efficiency)
        || !finiteNumber(room.total_efficiency)
        || !optionalFiniteNumber(room.daily_output)
        || !optionalFiniteNumber(room.gold_output_multiplier)
        || !optionalFiniteNumber(room.trade_equivalent_efficiency)
        || !isOptionalManualOutputKind(room.output_kind)
        || !optionalString(room.rule_id)
      ) {
        throw new Error("Manual evaluate response room evaluation is invalid.");
      }
    }
  }
  if (
    !record(value.maa_plan)
    || !Array.isArray(value.maa_plan.plans)
    || value.maa_plan.plans.length === 0
    || !value.maa_plan.plans.every(isValidMaaPlanContainer)
  ) {
    throw new Error("Manual evaluate response maa_plan is incomplete.");
  }
  if (value.maa_plans_by_cycle !== undefined) {
    if (
      !Array.isArray(value.maa_plans_by_cycle)
      || !value.maa_plans_by_cycle.every(
        (schedule) => record(schedule) && Array.isArray(schedule.plans) && schedule.plans.length > 0 && schedule.plans.every(isValidMaaPlanContainer),
      )
    ) {
      throw new Error("Manual evaluate response maa_plans_by_cycle is invalid.");
    }
  }
  if (!stringArray(value.effective_dorm_locks) || !stringArray(value.maa_lossy_notes)) {
    throw new Error("Manual evaluate response metadata lists are invalid.");
  }
  if (
    !Array.isArray(value.warnings)
    || !value.warnings.every((warning) =>
      record(warning)
      && typeof warning.code === "string"
      && typeof warning.message === "string"
      && optionalString(warning.operator)
      && (warning.operators === undefined || stringArray(warning.operators))
      && optionalString(warning.room_id)
      && (warning.shift_index === undefined || warning.shift_index === null || Number.isInteger(warning.shift_index)),
    )
  ) {
    throw new Error("Manual evaluate response warnings are invalid.");
  }
}

export function assertValidMoodSimulateResponse(
  value: unknown,
  expectedInputVersion?: string,
): asserts value is MoodSimulateResponse {
  if (!record(value)) {
    throw new Error("Mood simulate response must be an object.");
  }
  if (typeof value.input_version !== "string" || value.input_version.trim().length === 0) {
    throw new Error("Mood simulate response input_version is missing.");
  }
  if (expectedInputVersion !== undefined && value.input_version !== expectedInputVersion) {
    throw new Error("Mood simulate response input_version does not match request.");
  }
  if (!nonNegativeNumber(value.total_hours) || !nonNegativeNumber(value.elapsed_ms)) {
    throw new Error("Mood simulate response duration metadata is invalid.");
  }
  if (
    !stringArray(value.names)
    || !Array.isArray(value.breakpoints)
    || !value.breakpoints.every(finiteNumber)
    || !Array.isArray(value.cycle_ends)
    || !value.cycle_ends.every((entry) => record(entry) && Object.values(entry).every(finiteNumber))
    || !stringArray(value.effective_dorm_locks)
    || !stringArray(value.warnings)
  ) {
    throw new Error("Mood simulate response arrays are invalid.");
  }
  if (
    !Array.isArray(value.points)
    || !value.points.every((point) =>
      record(point)
      && finiteNumber(point.time)
      && isValidNumberRecord(point.moods)
      && isValidMoodRatesRecord(point.rates),
    )
  ) {
    throw new Error("Mood simulate response points are invalid.");
  }
  if (
    !Array.isArray(value.segments)
    || !value.segments.every((segment) =>
      record(segment)
      && Number.isInteger(segment.cycle)
      && Number.isInteger(segment.shift)
      && finiteNumber(segment.start)
      && finiteNumber(segment.end)
      && isValidStringArrayRecord(segment.rooms)
      && isValidMoodRatesRecord(segment.rates),
    )
  ) {
    throw new Error("Mood simulate response segments are invalid.");
  }
  if (
    !Array.isArray(value.events)
    || !value.events.every((event) =>
      record(event)
      && Number.isInteger(event.cycle)
      && Number.isInteger(event.shift)
      && Number.isInteger(event.seq)
      && isValidMoodEventKind(event.kind)
      && typeof event.operator === "string"
      && optionalString(event.reason)
      && optionalString(event.room)
      && optionalString(event.target)
      && finiteNumber(event.time)
      && isValidNumberRecord(event.moods_before)
      && isValidNumberRecord(event.moods_after)
      && isValidStringArrayRecord(event.rooms_before)
      && isValidStringArrayRecord(event.rooms_after),
    )
  ) {
    throw new Error("Mood simulate response events are invalid.");
  }
  if (
    !Array.isArray(value.idle_candidates)
    || !value.idle_candidates.every((candidate) =>
      record(candidate)
      && Number.isInteger(candidate.cycle)
      && Number.isInteger(candidate.shift)
      && finiteNumber(candidate.mood)
      && typeof candidate.operator === "string"
      && optionalString(candidate.room)
      && Array.isArray(candidate.options)
      && candidate.options.every((option) =>
        record(option)
        && typeof option.free === "boolean"
        && typeof option.room === "string"
        && Array.isArray(option.operators)
        && option.operators.every((op) =>
          record(op)
          && typeof op.name === "string"
          && finiteNumber(op.mood),
        ),
      ),
    )
  ) {
    throw new Error("Mood simulate response idle_candidates is invalid.");
  }
}
