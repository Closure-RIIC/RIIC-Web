import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type BoxProfile,
  type ContractFacilityKind,
  type ContractScheduleModel,
  type ManualEvaluateMode,
  type ManualEvaluateResponse,
  type ManualOutputKind,
  type MoodEventKind,
  type MoodSimulateResponse,
  type PlayerTrainingAdviceReport,
  type ScheduleExportResponse,
  type ScheduleExternalFormat,
  type ScheduleImportResponse,
  type SolveResponse,
} from "@riic/contracts/solver-http";
import { isValidContractScheduleTimingOutput } from "@riic/arknights-domain/rotation-result";
import { hasValidMaaPresetQueues } from "@riic/arknights-domain/maa-safety";
import { parseTrainingAdviceReport } from "@riic/arknights-domain/training-advice-contract";
import type { RotationTiming, SolverObservation } from "@riic/arknights-domain/types";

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
  "orundum",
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

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const finiteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const nonNegativeNumber = (value: unknown): value is number => finiteNumber(value) && value >= 0;
const positiveNumber = (value: unknown): value is number => finiteNumber(value) && value > 0;
const stringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const optionalString = (value: unknown): boolean => value === undefined || value === null || typeof value === "string";
const optionalFiniteNumber = (value: unknown): boolean => value === undefined || value === null || finiteNumber(value);
const optionalBoolean = (value: unknown): boolean => value === undefined || value === null || typeof value === "boolean";

export function normalizeSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : null;
}

export function parseSolverObservation(value: unknown): SolverObservation | null {
  if (!record(value) || typeof value.observed_at !== "string") return null;
  const observedAt = value.observed_at;
  if (!Number.isFinite(Date.parse(observedAt))) return null;

  const protocolVersion = value.protocol_version;
  const schemaVersion = value.plan_schema_version;
  if (protocolVersion !== null && protocolVersion !== undefined && !Number.isInteger(protocolVersion)) return null;
  if (schemaVersion !== null && schemaVersion !== undefined && !Number.isInteger(schemaVersion)) return null;
  const contractVersion = value.contract_version;
  if (contractVersion !== undefined && contractVersion !== null && !Number.isInteger(contractVersion)) return null;

  return {
    ...(contractVersion !== undefined ? { contract_version: contractVersion as number | null } : {}),
    protocol_version: (protocolVersion ?? null) as number | null,
    plan_schema_version: (schemaVersion ?? null) as number | null,
    plan_contract_sha256: normalizeSha256(value.plan_contract_sha256),
    solver_executable_sha256: normalizeSha256(value.solver_executable_sha256),
    ...(typeof value.data_fingerprint === "string" ? { data_fingerprint: value.data_fingerprint } : {}),
    observed_at: observedAt,
  };
}

export function solverObservationFromPlanRecord(value: unknown): SolverObservation | null {
  return record(value) ? parseSolverObservation(value.solver) : null;
}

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

function isValidDroneAccounting(value: unknown): boolean {
  return (
    record(value)
    && Array.isArray(value.per_shift)
    && value.per_shift.every((item) =>
      record(item)
      && Number.isInteger(item.shift_index)
      && nonNegativeNumber(item.battle_records_per_day)
      && nonNegativeNumber(item.lmd_per_day)
      && nonNegativeNumber(item.pure_gold_per_day)
      && isOptionalFacilityKind(item.target_facility)
      && optionalString(item.target_room_id),
    )
    && nonNegativeNumber(value.total_battle_records_per_day)
    && nonNegativeNumber(value.total_lmd_per_day)
    && nonNegativeNumber(value.total_pure_gold_per_day)
  );
}

function isValidPeriods(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    Array.isArray(value)
    && value.every((pair) =>
      Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string",
    )
  );
}

function isValidRoomEfficiencyDetail(detail: unknown): boolean {
  if (detail === undefined || detail === null) return true;
  return (
    record(detail)
    && finiteNumber(detail.base_efficiency)
    && finiteNumber(detail.final_efficiency)
    && finiteNumber(detail.global_efficiency)
    && finiteNumber(detail.gold_equivalent_efficiency)
    && finiteNumber(detail.order_multiplier)
    && finiteNumber(detail.skill_efficiency)
    && finiteNumber(detail.total_efficiency)
    && optionalFiniteNumber(detail.daily_output)
    && optionalFiniteNumber(detail.gold_output_multiplier)
    && optionalFiniteNumber(detail.trade_equivalent_efficiency)
    && optionalFiniteNumber(detail.used_manual_skill_override)
    && isOptionalManualOutputKind(detail.output_kind)
    && optionalString(detail.rule_id)
  );
}

function isValidScheduleWarnings(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    Array.isArray(value)
    && value.every((warning) =>
      record(warning)
      && typeof warning.code === "string"
      && typeof warning.message === "string"
      && optionalString(warning.operator)
      && (warning.operators === undefined || stringArray(warning.operators))
      && optionalString(warning.room_id)
      && (warning.shift_index === undefined || warning.shift_index === null || Number.isInteger(warning.shift_index)),
    )
  );
}

function validateTrainingRoomConflictsInShift(shiftIndex: number, rooms: Record<string, unknown>[]): void {
  const nonTrainingOperators = new Set<string>();
  const trainingRooms: Record<string, unknown>[] = [];
  for (const room of rooms) {
    if (room.facility === "training_room") {
      trainingRooms.push(room);
      continue;
    }
    const slots = room.slots as Array<Record<string, unknown>>;
    for (const slot of slots) {
      if (typeof slot.operator === "string") {
        const trimmed = slot.operator.trim();
        if (trimmed.length > 0) nonTrainingOperators.add(trimmed);
      }
    }
  }
  for (const trainingRoom of trainingRooms) {
    const trainingSeen = new Set<string>();
    const slots = trainingRoom.slots as Array<Record<string, unknown>>;
    for (const slot of slots) {
      if (slot.operator === undefined || slot.operator === null) continue;
      if (typeof slot.operator !== "string") {
        throw new Error(`Shift ${shiftIndex} training_room operator must be a string.`);
      }
      const trimmed = slot.operator.trim();
      if (!trimmed) {
        throw new Error(`Shift ${shiftIndex} training_room operator name cannot be empty.`);
      }
      if (trimmed.length > 80) {
        throw new Error(`Shift ${shiftIndex} training_room operator name exceeds 80 characters.`);
      }
      if (trainingSeen.has(trimmed)) {
        throw new Error(`Shift ${shiftIndex} training_room cannot assign duplicate operator: ${trimmed}.`);
      }
      if (nonTrainingOperators.has(trimmed)) {
        throw new Error(`Shift ${shiftIndex} training_room operator conflicts with other rooms: ${trimmed}.`);
      }
      trainingSeen.add(trimmed);
    }
  }
}

export function assertValidScheduleModel(
  schedule: unknown,
  options: {
    expectedMode?: "auto_rotation" | "timed" | "manual";
    expectedRotation?: RotationTiming;
    profile?: unknown;
  } = {},
): asserts schedule is ContractScheduleModel {
  if (!record(schedule)) {
    throw new Error("Schedule payload must be an object.");
  }
  if (typeof schedule.profile_key !== "string" || !schedule.profile_key.trim()) {
    throw new Error("Schedule payload is missing profile_key.");
  }
  if (
    schedule.rotation_mode !== "auto_rotation"
    && schedule.rotation_mode !== "timed"
    && schedule.rotation_mode !== "manual"
  ) {
    throw new Error("Schedule rotation_mode is invalid.");
  }
  if (options.expectedMode !== undefined && schedule.rotation_mode !== options.expectedMode) {
    throw new Error(`Schedule rotation_mode ${schedule.rotation_mode} does not match expected ${options.expectedMode}.`);
  }
  if (typeof schedule.execution_complete !== "boolean" || typeof schedule.daily_is_estimate !== "boolean") {
    throw new Error("Schedule completion metadata is invalid.");
  }
  if (!isValidDailyTotals(schedule.daily)) {
    throw new Error("Schedule daily summary is invalid.");
  }
  if (!isValidDroneAccounting(schedule.drone_accounting)) {
    throw new Error("Schedule drone_accounting is invalid.");
  }
  if (!isValidScheduleWarnings(schedule.warnings)) {
    throw new Error("Schedule warnings are invalid.");
  }
  if (!Array.isArray(schedule.shifts) || schedule.shifts.length === 0) {
    throw new Error("Schedule shifts must be non-empty.");
  }
  for (const shift of schedule.shifts) {
    if (
      !record(shift)
      || !Number.isInteger(shift.index)
      || Number(shift.index) < 0
      || !positiveNumber(shift.duration_hours)
    ) {
      throw new Error("Schedule shift entry header is invalid.");
    }
    if (
      !record(shift.efficiencies)
      || !finiteNumber(shift.efficiencies.manufacture_efficiency)
      || !finiteNumber(shift.efficiencies.power_efficiency)
      || !finiteNumber(shift.efficiencies.trade_efficiency)
      || !finiteNumber(shift.efficiencies.weighted_manufacture)
      || !finiteNumber(shift.efficiencies.weighted_power)
      || !finiteNumber(shift.efficiencies.weighted_trade)
    ) {
      throw new Error("Schedule shift efficiencies are invalid.");
    }
    if (!record(shift.events)) {
      throw new Error("Schedule shift events are invalid.");
    }
    if (!isValidScheduleWarnings(shift.warnings)) {
      throw new Error("Schedule shift warnings are invalid.");
    }
    if (!isValidPeriods(shift.periods)) {
      throw new Error("Schedule shift periods are invalid.");
    }
    if (!Array.isArray(shift.rooms)) {
      throw new Error("Schedule shift rooms must be an array.");
    }
    for (const room of shift.rooms) {
      if (
        !record(room)
        || typeof room.room_id !== "string"
        || !isValidFacilityKind(room.facility)
        || !Number.isInteger(room.level)
        || !optionalBoolean(room.skip)
        || !optionalBoolean(room.autofill)
        || !Array.isArray(room.slots)
        || !room.slots.every((slot) =>
          record(slot)
          && optionalString(slot.operator)
          && (slot.skill_index === undefined || slot.skill_index === null || Number.isInteger(slot.skill_index))
          && optionalBoolean(slot.is_autofill)
          && optionalBoolean(slot.is_external)
          && optionalBoolean(slot.is_locked),
        )
        || !isValidRoomEfficiencyDetail(room.efficiency)
      ) {
        throw new Error("Schedule shift room entry is invalid.");
      }
    }
    validateTrainingRoomConflictsInShift(Number(shift.index), shift.rooms as Record<string, unknown>[]);
  }
  if (options.expectedRotation !== undefined) {
    if (!isValidContractScheduleTimingOutput({
      schedule,
      requested: options.expectedRotation,
      profile: options.profile,
    })) {
      throw new Error("Solver returned an incomplete or mismatched schedule rotation.");
    }
  }
}

/** Reject partial successful responses before accepting an engine response. */
export function assertCompleteSolverOutput(
  response: unknown,
  requested: RotationTiming,
): asserts response is SolveResponse & {
  profile: BoxProfile;
  schedule: ContractScheduleModel;
  training_advice: PlayerTrainingAdviceReport;
} {
  if (!record(response) || response.contract_version !== SOLVER_HTTP_CONTRACT_VERSION) {
    throw new Error("Solver returned unsupported contract_version.");
  }
  if (response.error) {
    const err = record(response.error) ? response.error : {};
    throw new Error(typeof err.message === "string" ? err.message : "Solver returned an error payload.");
  }
  if (
    !record(response.profile)
    || typeof response.profile.schema_version !== "number"
    || !Array.isArray(response.profile.domains)
    || response.profile.domains.length === 0
    || !record(response.profile.summary)
    || typeof response.profile.summary.owned !== "number"
    || response.profile.summary.owned <= 0
  ) {
    throw new Error("Solver returned an incomplete account profile.");
  }
  assertValidScheduleModel(response.schedule, {
    expectedRotation: requested,
    profile: response.profile,
  });
  if (!response.training_advice) {
    throw new Error("Solver returned missing training_advice.");
  }
  parseTrainingAdviceReport(response.training_advice);
}

export function assertValidManualEvaluateResponse(
  value: unknown,
  expectedMode?: ManualEvaluateMode,
): asserts value is ManualEvaluateResponse {
  if (!record(value)) {
    throw new Error("Manual evaluate response must be an object.");
  }
  if (value.contract_version !== SOLVER_HTTP_CONTRACT_VERSION) {
    throw new Error("Manual evaluate response contract_version is invalid.");
  }
  if (value.mode !== "schedule" && value.mode !== "efficiency") {
    throw new Error("Manual evaluate response mode is invalid.");
  }
  if (expectedMode !== undefined && value.mode !== expectedMode) {
    throw new Error(`Manual evaluate response mode ${value.mode} does not match requested mode ${expectedMode}.`);
  }
  if (!nonNegativeNumber(value.elapsed_ms)) {
    throw new Error("Manual evaluate response elapsed_ms is invalid.");
  }
  assertValidScheduleModel(value.schedule, { expectedMode: "manual" });
  if (!isValidScheduleWarnings(value.warnings) || !Array.isArray(value.warnings)) {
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

export function assertValidScheduleImportResponse(value: unknown): asserts value is ScheduleImportResponse {
  if (!record(value)) {
    throw new Error("Schedule import response must be an object.");
  }
  if (value.detected_format !== "maa" && value.detected_format !== "mower") {
    throw new Error("Schedule import response detected_format is invalid.");
  }
  if (!record(value.layout) || !Array.isArray(value.layout.rooms)) {
    throw new Error("Schedule import response layout is invalid.");
  }
  if (
    !record(value.schedule)
    || (value.schedule.schedule_mode !== "sequential" && value.schedule.schedule_mode !== "period")
    || !Array.isArray(value.schedule.shifts)
    || !value.schedule.shifts.every((shift) => record(shift) && positiveNumber(shift.duration_hours) && isValidPeriods(shift.periods))
  ) {
    throw new Error("Schedule import response schedule draft is invalid.");
  }
  if (value.lossy_notes !== undefined && !stringArray(value.lossy_notes)) {
    throw new Error("Schedule import response lossy_notes must be a string array.");
  }
}

export function assertValidScheduleExportResponse(
  value: unknown,
  expectedFormat?: ScheduleExternalFormat,
  presetPlanCount?: number,
): asserts value is ScheduleExportResponse {
  if (!record(value)) {
    throw new Error("Schedule export response must be an object.");
  }
  if (value.target_format !== "maa" && value.target_format !== "mower") {
    throw new Error("Schedule export response target_format is invalid.");
  }
  if (expectedFormat !== undefined && value.target_format !== expectedFormat) {
    throw new Error(`Schedule export response target_format ${value.target_format} does not match ${expectedFormat}.`);
  }
  if (value.lossy_notes !== undefined && !stringArray(value.lossy_notes)) {
    throw new Error("Schedule export response lossy_notes must be a string array.");
  }
  if (presetPlanCount !== undefined && (
    value.target_format !== "maa"
    || !hasValidMaaPresetQueues(value.maa_document, presetPlanCount)
    || (value.maa_documents_by_cycle !== undefined && (
      !Array.isArray(value.maa_documents_by_cycle)
      || !value.maa_documents_by_cycle.every((doc) => hasValidMaaPresetQueues(doc, presetPlanCount))
    ))
  )) {
    throw new Error("Schedule export response is missing valid MAA preset queues.");
  }
  if (value.target_format === "maa") {
    const hasDoc = record(value.maa_document) && Array.isArray(value.maa_document.plans) && value.maa_document.plans.length > 0;
    const hasCycles = Array.isArray(value.maa_documents_by_cycle)
      && value.maa_documents_by_cycle.length > 0
      && value.maa_documents_by_cycle.every((doc) => record(doc) && Array.isArray(doc.plans) && doc.plans.length > 0);
    if (!hasDoc && !hasCycles) {
      throw new Error("Schedule export response is missing MAA document.");
    }
  } else {
    if (!record(value.mower_document) || !record(value.mower_document.conf) || !record(value.mower_document.plan1)) {
      throw new Error("Schedule export response is missing Mower document.");
    }
  }
}
