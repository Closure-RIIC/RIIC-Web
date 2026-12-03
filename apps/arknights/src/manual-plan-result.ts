import { normalizeOperboxEntries } from "@riic/arknights-domain/operbox-normalization";
import type {
  ContractMaaSchedule,
  ManualDroneAccounting,
  ManualEvaluateMode,
  ManualEvaluateRequest,
  ManualEvaluateResponse,
  ManualEvaluationWarning as ContractManualEvaluationWarning,
  ManualRoomAssignmentInput,
  ManualRoomEvaluation as ContractManualRoomEvaluation,
  ManualShiftInput,
} from "@riic/contracts/solver-http";
import type {
  BaseBlueprint,
  MaaJson,
  MaaPlan,
  OperBoxEntry,
  RoomKind,
  RotationJson,
  RotationRoomLine,
  RotationShift,
} from "@riic/arknights-domain/types";
import { evaluateManualSchedule } from "./api.ts";
import { downloadManualMaa } from "./maa-import-export.ts";
import {
  canonicalJsonStringify,
  expandDormLocksForCycles,
  hasRecycleFacilityInLayout,
  layoutForGeneratedMaa,
  manualRoomCapacity,
  manualRoomForShift,
  manualScheduleToMaa,
  normalizedAutofillSlots,
  type ManualScheduleDraft,
} from "./manual-schedule.ts";
import type { ManualEvaluationWarning, ManualRoomEvaluation } from "./manual-schedule-evaluator.ts";

export type ManualPlanWarning = Omit<ManualEvaluationWarning, "code"> & {
  code: ManualEvaluationWarning["code"] | (string & {});
};

export type ManualPlanResult = {
  kind: "manual";
  revision: 1;
  mode: ManualEvaluateMode;
  layout: BaseBlueprint;
  maa: MaaJson;
  maaPlansByCycle?: MaaJson[];
  exportCycle?: number;
  maaLossyNotes: string[];
  effectiveDormLocks: string[];
  droneAccounting: ManualDroneAccounting;
  rotation: RotationJson;
  roomsByShift: ManualRoomEvaluation[][];
  warnings: ManualPlanWarning[];
  elapsedMs: number;
  evaluationKey?: string;
};

export type ManualEvaluateRunner = (
  payload: ManualEvaluateRequest,
  options?: { signal?: AbortSignal },
) => Promise<ManualEvaluateResponse>;

export function buildManualEvaluationKey(input: {
  layout: BaseBlueprint;
  draft: ManualScheduleDraft;
  operbox: readonly OperBoxEntry[];
  mode: "native" | "manual";
}): string {
  return canonicalJsonStringify([input.layout, { ...input.draft, activeShift: 0 }, input.operbox, input.mode]);
}

export function isManualResultOutdated(
  result: ManualPlanResult | null | undefined,
  evaluatedKey: string,
  currentEvaluationKey: string,
): boolean {
  if (!result) return false;
  if (!result.evaluationKey || result.evaluationKey !== currentEvaluationKey) return true;
  if (evaluatedKey && evaluatedKey !== currentEvaluationKey) return true;
  return false;
}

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

function normalizeExportCycle(cycle: number | null | undefined): number | undefined {
  return typeof cycle === "number" && Number.isInteger(cycle) && cycle >= 0 ? cycle : undefined;
}

export function resolveManualMaaExport(input: {
  result: ManualPlanResult | null;
  resultOutdated: boolean;
  maaDraft: ManualScheduleDraft;
  currentMaa: MaaJson;
  strictMaaOperatorOrder: boolean;
  allowReplacementOperatorSort: boolean;
  layout?: BaseBlueprint;
  exportCycle?: number | null;
  fiammettaEnabled?: boolean;
}): MaaJson {
  if (input.exportCycle !== undefined && input.exportCycle !== null) {
    if (typeof input.exportCycle !== "number" || !Number.isInteger(input.exportCycle) || input.exportCycle < 0) {
      throw new Error("无效的导出周期索引。");
    }
  }
  const isFreshResult = Boolean(input.result && !input.resultOutdated);
  const explicitCycle = normalizeExportCycle(input.exportCycle);
  let layout = input.layout ?? (isFreshResult ? input.result!.layout : undefined);
  let resolvedCycle: number;
  let sourceMaa: MaaJson;

  if (isFreshResult) {
    const resultCycle = normalizeExportCycle(input.result!.exportCycle) ?? 0;
    resolvedCycle = explicitCycle ?? resultCycle;
    if (explicitCycle !== undefined) {
      const byCycle = input.result!.maaPlansByCycle?.[explicitCycle];
      if (byCycle) {
        sourceMaa = byCycle;
      } else if (explicitCycle === resultCycle) {
        sourceMaa = input.result!.maa;
      } else {
        throw new Error(`后端结果缺少第 ${explicitCycle + 1} 周期的 MAA 排班数据。`);
      }
    } else {
      sourceMaa = input.result!.maa;
    }
  } else {
    resolvedCycle = explicitCycle ?? 0;
    if (explicitCycle !== undefined) {
      const rebuildLayout = layout ?? layoutForGeneratedMaa(input.currentMaa);
      if (!rebuildLayout) {
        throw new Error("缺少排班布局，无法按目标周期从草稿重建 MAA 排班。");
      }
      layout = rebuildLayout;
      const fiammettaEnabled = input.fiammettaEnabled ?? input.maaDraft.fiammettaEnabled;
      sourceMaa = manualScheduleToMaa(input.maaDraft, rebuildLayout, fiammettaEnabled, resolvedCycle);
    } else {
      sourceMaa = input.currentMaa;
    }
  }

  return downloadManualMaa(
    input.maaDraft,
    sourceMaa,
    input.strictMaaOperatorOrder,
    input.allowReplacementOperatorSort,
    layout,
    resolvedCycle,
    { preserveFreshBackendCandidates: isFreshResult },
  );
}

function trainingAssistFromShift(
  shift: ManualScheduleDraft["shifts"][number],
  layout: BaseBlueprint,
): string | null {
  const trainingRoom = layout.rooms.find((room) => room.kind === "training_room");
  if (!trainingRoom) return null;
  const trainingAssignment = shift.rooms[trainingRoom.id];
  if (trainingAssignment) {
    const slotTrainer = trainingAssignment.operators?.[1];
    return typeof slotTrainer === "string" && slotTrainer.trim().length > 0 ? slotTrainer.trim() : null;
  }
  const maaTrainer = shift.maaTraining?.[0]?.operatorsA?.[0];
  return typeof maaTrainer === "string" && maaTrainer.trim().length > 0 ? maaTrainer.trim() : null;
}

function buildEvaluatedMaaImportRawJson(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
): string | undefined {
  if (!draft.maaImport) return undefined;
  const hasTrainingRoom = layout.rooms.some((room) => room.kind === "training_room");
  if (!hasTrainingRoom || draft.shifts.every((shift) => Boolean(shift.maaTraining))) {
    return draft.maaImport;
  }
  try {
    const parsed = JSON.parse(draft.maaImport) as {
      original?: {
        planTimes?: unknown;
        plans?: Array<{
          duration?: unknown;
          period?: unknown;
          rooms?: Record<string, unknown>;
        }>;
      };
      baseline?: {
        plans?: Array<{
          duration?: unknown;
          period?: unknown;
        }>;
      };
      sourceIndexes?: Array<number | null>;
      plans?: Array<{ rooms?: Record<string, unknown> }>;
    };
    if (
      parsed
      && typeof parsed === "object"
      && Array.isArray(parsed.original?.plans)
      && Array.isArray(parsed.sourceIndexes)
    ) {
      const origPlans = parsed.original.plans;
      const basePlans = Array.isArray(parsed.baseline?.plans) ? parsed.baseline.plans : undefined;
      const sourceIndexes = parsed.sourceIndexes;
      const refsBySi = new Map<number, number[]>();
      sourceIndexes.forEach((si, shiftIdx) => {
        if (typeof si === "number" && si >= 0 && si < origPlans.length) {
          const list = refsBySi.get(si) ?? [];
          list.push(shiftIdx);
          refsBySi.set(si, list);
        }
      });

      let changed = false;
      const nextOriginalPlans: typeof origPlans = [];
      const nextSourceIndexes = [...sourceIndexes];
      origPlans.forEach((origPlan, oldSi) => {
        const refs = refsBySi.get(oldSi) ?? [];
        const hasOriginalTraining = Boolean(origPlan?.rooms && "training" in origPlan.rooms);
        const hasCleared = refs.some((idx) => !draft.shifts[idx]?.maaTraining);
        const hasKept = refs.some((idx) => Boolean(draft.shifts[idx]?.maaTraining));
        if (hasOriginalTraining && refs.length > 1 && hasCleared && hasKept) {
          for (const shiftIdx of refs) {
            const segPlan = structuredClone(origPlan);
            const basePlan = basePlans?.[shiftIdx];
            if (basePlan) {
              if (typeof basePlan.duration === "number") segPlan.duration = basePlan.duration;
              if (Array.isArray(basePlan.period)) segPlan.period = structuredClone(basePlan.period);
              else delete segPlan.period;
            }
            if (!draft.shifts[shiftIdx]?.maaTraining && segPlan.rooms && "training" in segPlan.rooms) {
              delete segPlan.rooms.training;
            }
            const newSi = nextOriginalPlans.length;
            nextOriginalPlans.push(segPlan);
            nextSourceIndexes[shiftIdx] = newSi;
          }
          changed = true;
          return;
        }
        const newSi = nextOriginalPlans.length;
        const cloned = structuredClone(origPlan);
        if (hasOriginalTraining && hasCleared && !hasKept && cloned?.rooms && "training" in cloned.rooms) {
          delete cloned.rooms.training;
          changed = true;
        }
        nextOriginalPlans.push(cloned);
        for (const shiftIdx of refs) {
          nextSourceIndexes[shiftIdx] = newSi;
        }
      });
      if (!changed) return draft.maaImport;
      if (nextOriginalPlans.length !== origPlans.length && "planTimes" in parsed.original) {
        delete parsed.original.planTimes;
      }
      parsed.original.plans = nextOriginalPlans;
      parsed.sourceIndexes = nextSourceIndexes;
      return JSON.stringify(parsed);
    }
    if (
      parsed
      && typeof parsed === "object"
      && Array.isArray(parsed.plans)
      && parsed.plans.length === draft.shifts.length
    ) {
      let changed = false;
      draft.shifts.forEach((shift, shiftIdx) => {
        if (shift.maaTraining) return;
        const plan = parsed.plans?.[shiftIdx];
        if (plan?.rooms && "training" in plan.rooms) {
          delete plan.rooms.training;
          changed = true;
        }
      });
      return changed ? JSON.stringify(parsed) : draft.maaImport;
    }
  } catch {
    return draft.maaImport;
  }
  return draft.maaImport;
}

export function buildManualEvaluateRequest(input: {
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[] | null;
  mode: ManualEvaluateMode;
  cycles?: number | null;
  exportCycle?: number | null;
}): ManualEvaluateRequest {
  const layout = structuredClone(input.layout);
  const draft = structuredClone(input.draft);
  const cycles = typeof input.cycles === "number" && Number.isInteger(input.cycles) && input.cycles >= 1
    ? input.cycles
    : null;
  const exportCycle = typeof input.exportCycle === "number" && Number.isInteger(input.exportCycle) && input.exportCycle >= 1
    ? input.exportCycle
    : null;

  const hasRecycleRoom = hasRecycleFacilityInLayout(layout);
  const shifts: ManualShiftInput[] = draft.shifts.map((shift) => {
    const rooms: Record<string, ManualRoomAssignmentInput> = {};
    for (const [roomId, assignment] of Object.entries(shift.rooms)) {
      const room = layout.rooms.find((candidate) => candidate.id === roomId);
      if (!room) continue;
      const product = manualRoomForShift(room, assignment).product;
      const isProductionRoom = room.kind === "trade_post" || room.kind === "factory" || room.kind === "power_plant";
      const hasManualPct = input.mode === "efficiency"
        && isProductionRoom
        && typeof assignment.manualSkillEfficiencyPct === "number"
        && Number.isFinite(assignment.manualSkillEfficiencyPct)
        && assignment.manualSkillEfficiencyPct >= 0;

      const capacity = manualRoomCapacity(room);
      const autofillSlots = normalizedAutofillSlots(
        assignment.autofillSlots,
        capacity,
        assignment.operators,
        assignment.autofill,
      );
      const hasAnyOperator = assignment.operators.some((op) => typeof op === "string" && op.trim().length > 0);
      const canExplicitlyClearImportedRoomMeta = Boolean(draft.maaImport) && (
        room.kind !== "training_room" && (room.kind !== "recycle" || hasAnyOperator || Boolean(assignment.maaSource))
      );
      const explicitTrainingClearSkip = Boolean(draft.maaImport)
        && room.kind === "training_room"
        && hasAnyOperator
        && !shift.maaTraining;
      const candidates = assignment.maaSource?.candidates?.length
        ? [...assignment.maaSource.candidates]
        : canExplicitlyClearImportedRoomMeta
          ? []
          : undefined;
      const skip = typeof assignment.maaSource?.skip === "boolean"
        ? assignment.maaSource.skip
        : (canExplicitlyClearImportedRoomMeta || explicitTrainingClearSkip)
          ? false
          : undefined;
      const useGroups = typeof assignment.maaSource?.useGroups === "boolean"
        ? assignment.maaSource.useGroups
        : canExplicitlyClearImportedRoomMeta
          ? false
          : undefined;

      rooms[roomId] = {
        operators: [...assignment.operators],
        ...(typeof assignment.autofill === "boolean" ? { autofill: assignment.autofill } : {}),
        ...(assignment.autofill !== false ? { autofill_slots: autofillSlots } : {}),
        ...(candidates !== undefined ? { candidates } : {}),
        ...(skip !== undefined ? { skip } : {}),
        ...(useGroups !== undefined ? { use_groups: useGroups } : {}),
        ...(product ? { product } : {}),
        ...(hasManualPct ? { manual_skill_efficiency_pct: assignment.manualSkillEfficiencyPct } : {}),
      };
    }
    const trainingAssist = trainingAssistFromShift(shift, layout);
    return {
      duration_hours: shift.durationHours,
      fiammetta_target: shift.fiammettaTarget ?? null,
      drone_target_room_id: shift.droneTargetRoomId ?? null,
      ...(hasRecycleRoom && typeof shift.emptyRecycle === "boolean" ? { empty_recycle: shift.emptyRecycle } : {}),
      ...(trainingAssist ? { training_assist: trainingAssist } : {}),
      rooms,
    };
  });

  const dormLocks = expandDormLocksForCycles(
    draft.dormLocks,
    draft.shifts.length,
    cycles ?? 1,
  );
  const evaluatedMaaImport = buildEvaluatedMaaImportRawJson(draft, layout);

  return {
    mode: input.mode,
    layout,
    operbox: normalizeOperboxEntries([...(input.operbox ?? [])]),
    shifts,
    schedule_mode: draft.scheduleMode,
    start_time: draft.startTime,
    fiammetta_enabled: draft.fiammettaEnabled,
    ...(draft.externalOperatorNames.length ? { external_operator_names: [...draft.externalOperatorNames] } : {}),
    ...(dormLocks.length ? { dorm_locks: dormLocks } : {}),
    ...(cycles !== null ? { cycles } : {}),
    ...(exportCycle !== null ? { export_cycle: exportCycle } : {}),
    ...(evaluatedMaaImport ? { maa_import: { raw_json: evaluatedMaaImport } } : {}),
  };
}

export function mapContractMaaToMaaJson(contract: ContractMaaSchedule): MaaJson {
  const mapped: MaaJson = {
    ...(contract.id !== undefined && contract.id !== null ? { id: contract.id } : {}),
    ...(contract.buildingType !== undefined && contract.buildingType !== null ? { buildingType: contract.buildingType } : {}),
    ...(contract.planTimes !== undefined && contract.planTimes !== null ? { planTimes: contract.planTimes } : {}),
    title: contract.title ?? "",
    description: contract.description ?? "",
    ...(contract.author ? { author: contract.author } : {}),
    plans: contract.plans.map((plan): MaaPlan => ({
      name: plan.name,
      description: plan.description ?? "",
      ...(typeof plan.duration === "number" ? { duration: plan.duration } : {}),
      ...(plan.period ? { period: plan.period } : {}),
      Fiammetta: {
        enable: plan.Fiammetta.enable,
        target: plan.Fiammetta.target,
        order: plan.Fiammetta.order === "pre" || plan.Fiammetta.order === "post"
          ? plan.Fiammetta.order
          : "pre",
      },
      ...(plan.drones
        ? {
            drones: {
              enable: plan.drones.enable,
              room: plan.drones.room === "manufacture" ? "manufacture" : "trading",
              index: plan.drones.index,
              order: plan.drones.order === "pre" || plan.drones.order === "post"
                ? plan.drones.order
                : "pre",
              ...(plan.drones.rule ? { rule: plan.drones.rule } : {}),
            },
          }
        : {}),
      ...(Array.isArray(plan.groups) ? { groups: plan.groups as unknown as MaaPlan["groups"] } : {}),
      rooms: (() => {
        const clonedRooms = structuredClone(plan.rooms) as unknown as MaaPlan["rooms"];
        for (const kind of Object.keys(clonedRooms) as (keyof MaaPlan["rooms"])[]) {
          if (kind === "training") continue;
          const roomList = clonedRooms[kind];
          if (!Array.isArray(roomList)) continue;
          for (const room of roomList) {
            if (Array.isArray(room.candidates) && room.candidates.length === 0) {
              delete room.candidates;
            }
          }
        }
        return clonedRooms;
      })(),
    })),
  };
  return mapped;
}

function mapRoomEvaluation(room: ContractManualRoomEvaluation): ManualRoomEvaluation {
  return {
    roomId: room.room_id,
    members: [...room.members],
    baseEfficiency: room.base_efficiency,
    skillEfficiency: room.skill_efficiency,
    globalEfficiency: room.global_efficiency,
    totalEfficiency: room.total_efficiency,
    orderMultiplier: room.order_multiplier,
    finalEfficiency: room.final_efficiency,
    goldEquivalentEfficiency: room.gold_equivalent_efficiency,
    ...(typeof room.gold_output_multiplier === "number" ? { goldOutputMultiplier: room.gold_output_multiplier } : {}),
    ...(typeof room.trade_equivalent_efficiency === "number"
      ? { tradeEquivalentEfficiency: room.trade_equivalent_efficiency }
      : {}),
    dailyOutput: room.daily_output ?? null,
    ...(room.output_kind ? { outputKind: room.output_kind } : {}),
  };
}

function toRotationRoomLine(room: ManualRoomEvaluation, kind: RoomKind): RotationRoomLine {
  const line: RotationRoomLine = {
    room_id: room.roomId,
    ...(kind === "power_plant" ? {} : { base_efficiency: room.baseEfficiency }),
    equivalent_efficiency: room.skillEfficiency,
    global_efficiency: room.globalEfficiency,
    total_efficiency: room.totalEfficiency,
    final_efficiency: room.finalEfficiency,
    order_multiplier: room.orderMultiplier,
  };
  if (kind === "trade_post") {
    line.trade_score = room.finalEfficiency;
    line.trade_skill_pct = room.skillEfficiency * 100;
    line.trade_display_pct = (room.skillEfficiency + room.globalEfficiency) * 100;
    line.trade_equivalent_efficiency = room.tradeEquivalentEfficiency ?? room.skillEfficiency;
    line.gold_equivalent_efficiency = room.goldEquivalentEfficiency;
    line.gold_output_multiplier = room.goldOutputMultiplier;
  } else if (kind === "factory") {
    line.manu_score = room.finalEfficiency * 100;
    line.manu_prod_skill = room.skillEfficiency * 100;
    line.manu_display_pct = (room.skillEfficiency + room.globalEfficiency) * 100;
  } else if (kind === "power_plant") {
    line.power_score = room.finalEfficiency;
    line.power_skill_pct = room.skillEfficiency * 100;
    line.power_display_pct = room.skillEfficiency * 100;
    line.power_charge_speed_pct = room.skillEfficiency * 100;
  }
  return line;
}

function normalizeWarningCode(code: string): ManualPlanWarning["code"] {
  if (code === "UNSUPPORTED_SPECIAL_TRADE" || code === "unsupported-special-trade") return "unsupported-special-trade";
  if (code === "UNKNOWN_OPERATOR" || code === "unknown-operator") return "unknown-operator";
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
  exportCycle?: number | null;
}): ManualPlanResult {
  const layout = structuredClone(input.layout);
  const { response } = input;
  const kindOf = (roomId: string): RoomKind => layout.rooms.find((room) => room.id === roomId)?.kind ?? "workshop";
  const roomsByShift: ManualRoomEvaluation[][] = response.rooms_by_shift.map((shiftRooms) => shiftRooms.map(mapRoomEvaluation));
  const shifts: RotationShift[] = response.shifts.map((shift, index) => {
    const shiftRooms = roomsByShift[index] ?? [];
    return {
      index: shift.index,
      duration_hours: shift.duration_hours,
      active_teams: [],
      resting_team: "",
      scores: {
        trade_score: shift.trade_efficiency,
        manu_prod_sum: shift.manufacture_efficiency,
        power_charge_sum: shift.power_efficiency,
        room_lines: shiftRooms.map((room) => toRotationRoomLine(room, kindOf(room.roomId))),
      },
      weighted_trade: shift.weighted_trade,
      weighted_manu: shift.weighted_manufacture,
      weighted_power: shift.weighted_power,
    };
  });

  const maa = mapContractMaaToMaaJson(response.maa_plan);
  const maaPlansByCycle = response.maa_plans_by_cycle?.map(mapContractMaaToMaaJson);
  const rotation: RotationJson = {
    profile: "abc_12_12_12",
    shifts,
    daily: {
      trade: response.daily.trade,
      manufacture: response.daily.manufacture,
      power: response.daily.power,
      production: {
        lmd: response.daily.production.lmd,
        pure_gold: response.daily.production.pure_gold,
        battle_records: response.daily.production.battle_records,
        originium_shards: response.daily.production.originium_shards,
        orundum: response.daily.production.orundum,
        ...(typeof response.daily.production.equivalent_gold === "number"
          ? { equivalent_gold: response.daily.production.equivalent_gold }
          : {}),
      },
      drone_production: response.daily.drone_production
        ? structuredClone(response.daily.drone_production)
        : {
            lmd: response.drone_accounting.total_lmd_per_day,
            pure_gold: response.drone_accounting.total_pure_gold_per_day,
            battle_records: response.drone_accounting.total_battle_records_per_day,
          },
    },
  };

  const normalizedExportCycle = normalizeExportCycle(input.exportCycle);
  return {
    kind: "manual",
    revision: 1,
    mode: response.mode,
    layout,
    maa,
    ...(maaPlansByCycle?.length ? { maaPlansByCycle } : {}),
    ...(normalizedExportCycle !== undefined ? { exportCycle: normalizedExportCycle } : {}),
    maaLossyNotes: [...(response.maa_lossy_notes ?? [])],
    effectiveDormLocks: [...(response.effective_dorm_locks ?? [])],
    droneAccounting: structuredClone(response.drone_accounting),
    rotation,
    roomsByShift,
    warnings: (response.warnings ?? []).map(mapWarning),
    elapsedMs: response.elapsed_ms,
    ...(input.evaluationKey ? { evaluationKey: input.evaluationKey } : {}),
  };
}

export async function evaluateManualScheduleFromBackend(input: {
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[] | null;
  mode: ManualEvaluateMode;
  cycles?: number | null;
  exportCycle?: number | null;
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
    exportCycle: input.exportCycle,
  });
}

export async function assembleNativeManualPlanResult(input: {
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[] | null;
  cycles?: number | null;
  exportCycle?: number | null;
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
  exportCycle?: number | null;
  evaluationKey?: string;
  signal?: AbortSignal;
  evaluator?: ManualEvaluateRunner;
}): Promise<ManualPlanResult> {
  return evaluateManualScheduleFromBackend({ ...input, mode: "efficiency" });
}
