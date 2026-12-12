import { normalizeOperboxEntries } from "@riic/arknights-domain/operbox-normalization";
import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type ContractScheduleExportOptions,
  type ContractScheduleModel,
  type ManualEvaluateMode,
  type ManualEvaluateRequest,
  type ManualEvaluateResponse,
  type ManualEvaluationWarning as ContractManualEvaluationWarning,
  type ScheduleExportRequest,
  type ScheduleExternalFormat,
} from "@riic/contracts/solver-http";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import { evaluateManualSchedule } from "./api.ts";
import {
  buildScheduleExportShiftsInput,
  canonicalJsonStringify,
  DEFAULT_MANUAL_SHIFT_START_TIME,
  expandDormLocksForCycles,
  inferCycleCountFromDormLocks,
  scheduleModelToExportShifts,
  toContractDormSlotLocks,
  type ManualScheduleDraft,
} from "./manual-schedule.ts";
import type { ManualEvaluationWarning } from "./manual-schedule-evaluator.ts";

export type ManualPlanWarning = Omit<ManualEvaluationWarning, "code"> & {
  code: ManualEvaluationWarning["code"] | (string & {});
};

export type ManualPlanResult = {
  kind: "manual";
  revision: 2;
  mode: ManualEvaluateMode;
  layout: BaseBlueprint;
  schedule: ContractScheduleModel;
  warnings: ManualPlanWarning[];
  elapsedMs: number;
  evaluationKey?: string;
};

export type ManualEvaluateRunner = (
  payload: ManualEvaluateRequest,
  options?: { signal?: AbortSignal },
) => Promise<ManualEvaluateResponse>;

export interface ManualEvaluationGuardState {
  latestSeq: number;
  version: number;
  contextRevision: number;
  contextKey?: string | null;
  getExternalRevision?: () => number;
}

export interface ManualEvaluationRequestToken {
  seq: number;
  version: number;
  contextRevision: number;
  contextKey?: string | null;
  externalRevision?: number;
}

export function createManualEvaluationGuard(): ManualEvaluationGuardState {
  return {
    latestSeq: 0,
    version: 0,
    contextRevision: 0,
  };
}

export function beginManualEvaluation(guard: ManualEvaluationGuardState): ManualEvaluationRequestToken {
  guard.latestSeq += 1;
  const externalRevision = guard.getExternalRevision?.();
  return {
    seq: guard.latestSeq,
    version: guard.version,
    contextRevision: guard.contextRevision,
    ...(guard.contextKey !== undefined ? { contextKey: guard.contextKey } : {}),
    ...(externalRevision !== undefined ? { externalRevision } : {}),
  };
}

export function invalidateManualEvaluation(
  guard: ManualEvaluationGuardState,
  options?: { bumpContextRevision?: boolean; resetContextKey?: boolean },
): void {
  guard.version += 1;
  if (options?.bumpContextRevision) {
    guard.contextRevision += 1;
    guard.latestSeq += 1;
  }
  if (options?.resetContextKey) {
    guard.contextKey = undefined;
  }
}

export function syncManualEvaluationContext(
  guard: ManualEvaluationGuardState,
  contextKey: string | null,
): boolean {
  if (guard.contextKey === undefined) {
    guard.contextKey = contextKey;
    return false;
  }
  if (guard.contextKey === contextKey) return false;
  guard.contextKey = contextKey;
  invalidateManualEvaluation(guard, { bumpContextRevision: true });
  return true;
}

export function canCommitManualEvaluation(
  guard: ManualEvaluationGuardState,
  token: ManualEvaluationRequestToken,
): boolean {
  const currentExternalRevision = guard.getExternalRevision?.();
  return (
    token.seq === guard.latestSeq
    && token.version === guard.version
    && token.contextRevision === guard.contextRevision
    && (token.contextKey === undefined || guard.contextKey === undefined || token.contextKey === guard.contextKey)
    && (token.externalRevision === undefined || currentExternalRevision === undefined || token.externalRevision === currentExternalRevision)
  );
}

function normalizeExportCycle(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6
    ? value
    : undefined;
}

function normalizeContractStartTime(value: string | null | undefined): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : DEFAULT_MANUAL_SHIFT_START_TIME;
}

export function buildManualEvaluationKey(input: {
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[] | null;
  mode: ManualEvaluateMode;
  cycles?: number | null;
}): string {
  const operbox = normalizeOperboxEntries(input.operbox ? [...input.operbox] : []);
  const explicitCycles = typeof input.cycles === "number" && Number.isInteger(input.cycles) && input.cycles > 0
    ? input.cycles
    : null;
  const effectiveCycles = inferCycleCountFromDormLocks(input.draft.dormLocks, explicitCycles);
  const cycles = explicitCycles !== null || effectiveCycles > 1 ? effectiveCycles : null;
  const dormLocks = expandDormLocksForCycles(
    input.draft.dormLocks,
    input.draft.shifts.length,
    effectiveCycles,
  );
  const dormSlotLocks = toContractDormSlotLocks(
    input.draft.dormSlotLocks,
    input.draft.shifts.length,
  );
  return canonicalJsonStringify({
    mode: input.mode,
    layout: input.layout,
    operbox,
    cycles,
    draft: {
      scheduleMode: input.draft.scheduleMode,
      startTime: input.draft.startTime,
      fiammettaEnabled: input.draft.fiammettaEnabled,
      dormLocks,
      dormSlotLocks,
      externalOperatorNames: [...input.draft.externalOperatorNames],
      shifts: input.draft.shifts.map((shift) => ({
        durationHours: shift.durationHours,
        fiammettaTarget: shift.fiammettaTarget,
        droneTargetRoomId: shift.droneTargetRoomId,
        emptyRecycle: Boolean(shift.emptyRecycle),
        rooms: shift.rooms,
      })),
    },
  });
}

export function isManualResultOutdated(
  result: ManualPlanResult | null | undefined,
  evaluatedOrCurrentKey: string | null | undefined,
  maybeCurrentEvaluationKey?: string,
): boolean {
  if (!result) {
    return maybeCurrentEvaluationKey !== undefined
      ? Boolean(evaluatedOrCurrentKey) && evaluatedOrCurrentKey !== maybeCurrentEvaluationKey
      : false;
  }
  if (!result.evaluationKey) return true;
  if (maybeCurrentEvaluationKey !== undefined) {
    if (result.evaluationKey !== maybeCurrentEvaluationKey) return true;
    return Boolean(evaluatedOrCurrentKey) && evaluatedOrCurrentKey !== maybeCurrentEvaluationKey;
  }
  return result.evaluationKey !== evaluatedOrCurrentKey;
}

export function buildManualExportRequest(input: {
  result: ManualPlanResult | null | undefined;
  resultOutdated: boolean;
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  targetFormat: ScheduleExternalFormat;
  activeShift?: number | null;
  exportCycle?: number | null;
  cycles?: number | null;
  options?: ContractScheduleExportOptions;
}): ScheduleExportRequest {
  const isFreshResult = Boolean(input.result && !input.resultOutdated);
  const resolvedCycle = normalizeExportCycle(input.exportCycle);
  const shifts = isFreshResult && input.result
    ? scheduleModelToExportShifts(input.result.schedule)
    : buildScheduleExportShiftsInput(input.draft, input.layout);
  const explicitCycles = typeof input.cycles === "number" && Number.isInteger(input.cycles) && input.cycles >= 1
    ? Math.min(7, input.cycles)
    : null;
  const effectiveCycles = inferCycleCountFromDormLocks(input.draft.dormLocks, explicitCycles);
  const dormLocks = expandDormLocksForCycles(
    input.draft.dormLocks,
    input.draft.shifts.length,
    effectiveCycles,
  );
  const dormSlotLocks = toContractDormSlotLocks(
    input.draft.dormSlotLocks,
    input.draft.shifts.length,
  );
  return {
    contract_version: SOLVER_HTTP_CONTRACT_VERSION,
    target_format: input.targetFormat,
    source_kind: "manual",
    layout: structuredClone(input.layout) as unknown as ScheduleExportRequest["layout"],
    shifts,
    schedule_mode: input.draft.scheduleMode,
    start_time: normalizeContractStartTime(input.draft.startTime),
    fiammetta_enabled: input.draft.fiammettaEnabled,
    preserve_fresh_candidates: isFreshResult,
    ...(typeof input.activeShift === "number" ? { active_shift: input.activeShift } : {}),
    ...(dormLocks.length ? { dorm_locks: dormLocks } : {}),
    ...(dormSlotLocks.length ? { dorm_slot_locks: dormSlotLocks } : {}),
    ...(input.draft.importContext ? { import_context: structuredClone(input.draft.importContext) } : {}),
    ...(explicitCycles !== null || effectiveCycles > 1
      ? { cycles: effectiveCycles }
      : {}),
    ...(resolvedCycle !== undefined ? { export_cycle: resolvedCycle } : {}),
    ...(input.options ? { options: input.options } : {}),
  };
}

export function buildManualEvaluateRequest(input: {
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[] | null;
  mode: ManualEvaluateMode;
  cycles?: number | null;
}): ManualEvaluateRequest {
  const layout = structuredClone(input.layout) as unknown as ManualEvaluateRequest["layout"];
  const operbox = normalizeOperboxEntries(input.operbox ? [...input.operbox] : []);
  const explicitCycles = typeof input.cycles === "number" && Number.isInteger(input.cycles) && input.cycles > 0
    ? Math.min(7, input.cycles)
    : null;
  const effectiveCycles = inferCycleCountFromDormLocks(input.draft.dormLocks, explicitCycles);
  const cycles = explicitCycles !== null || effectiveCycles > 1 ? effectiveCycles : null;
  const shifts = buildScheduleExportShiftsInput(input.draft, input.layout, input.mode);
  const dormLocks = expandDormLocksForCycles(
    input.draft.dormLocks,
    input.draft.shifts.length,
    effectiveCycles,
  );
  const dormSlotLocks = toContractDormSlotLocks(
    input.draft.dormSlotLocks,
    input.draft.shifts.length,
  );

  return {
    contract_version: SOLVER_HTTP_CONTRACT_VERSION,
    mode: input.mode,
    layout,
    operbox,
    shifts,
    schedule_mode: input.draft.scheduleMode,
    start_time: normalizeContractStartTime(input.draft.startTime),
    fiammetta_enabled: input.draft.fiammettaEnabled,
    ...(dormLocks.length ? { dorm_locks: dormLocks } : {}),
    ...(dormSlotLocks.length ? { dorm_slot_locks: dormSlotLocks } : {}),
    ...(input.draft.externalOperatorNames.length
      ? { external_operator_names: [...input.draft.externalOperatorNames] }
      : {}),
    ...(cycles !== null ? { cycles } : {}),
  };
}

function normalizeWarningCode(code: string): ManualPlanWarning["code"] {
  if (code === "UNSUPPORTED_SPECIAL_TRADE" || code === "unsupported-special-trade") return "unsupported-special-trade";
  if (code === "UNKNOWN_OPERATOR" || code === "unknown-operator" || code === "unknown-operator-instance") return "unknown-operator";
  if (code === "AMBIGUOUS_RECIPE" || code === "ambiguous-recipe") return "ambiguous-recipe";
  if (code === "UNSUPPORTED_RULE" || code === "unsupported-rule") return "unsupported-rule";
  return code;
}

function mapWarning(warning: ContractManualEvaluationWarning): ManualPlanWarning {
  return {
    code: normalizeWarningCode(warning.code),
    ...(warning.room_id ? { roomId: warning.room_id } : {}),
    ...(warning.operator ? { operator: warning.operator } : {}),
    ...(warning.operators?.length ? { operators: [...warning.operators] } : {}),
    ...(typeof warning.shift_index === "number" ? { shiftIndex: warning.shift_index } : {}),
    message: warning.message,
  };
}

export function mapManualEvaluateResponseToResult(input: {
  layout: BaseBlueprint;
  response: ManualEvaluateResponse;
  evaluationKey?: string;
}): ManualPlanResult {
  return {
    kind: "manual",
    revision: 2,
    mode: input.response.mode,
    layout: structuredClone(input.layout),
    schedule: structuredClone(input.response.schedule),
    warnings: (input.response.warnings ?? []).map(mapWarning),
    elapsedMs: input.response.elapsed_ms,
    ...(input.evaluationKey ? { evaluationKey: input.evaluationKey } : {}),
  };
}

export async function evaluateManualScheduleFromBackend(input: {
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[] | null;
  mode: ManualEvaluateMode;
  cycles?: number | null;
  evaluationKey?: string;
  signal?: AbortSignal;
  evaluator?: ManualEvaluateRunner;
}): Promise<ManualPlanResult> {
  const request = buildManualEvaluateRequest(input);
  const evaluator = input.evaluator ?? evaluateManualSchedule;
  const response = await evaluator(request, input.signal ? { signal: input.signal } : undefined);
  return mapManualEvaluateResponseToResult({
    layout: input.layout,
    response,
    evaluationKey: input.evaluationKey,
  });
}

export async function assembleNativeManualPlanResult(input: {
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[] | null;
  cycles?: number | null;
  evaluationKey?: string;
  signal?: AbortSignal;
  evaluator?: ManualEvaluateRunner;
}): Promise<ManualPlanResult> {
  return evaluateManualScheduleFromBackend({ ...input, mode: "schedule" });
}

export async function assemblePaperManualPlanResult(input: {
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[] | null;
  cycles?: number | null;
  evaluationKey?: string;
  signal?: AbortSignal;
  evaluator?: ManualEvaluateRunner;
}): Promise<ManualPlanResult> {
  return evaluateManualScheduleFromBackend({ ...input, mode: "efficiency" });
}
