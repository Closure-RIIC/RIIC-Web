import type {
  BaseBlueprint,
  MaaJson,
  PlanApiResponse,
  PublicPlanData,
  RotationJson,
  UserProfile,
} from "@riic/arknights-domain/types";
import type {
  ContractDailyTotals,
  ContractMaaDrones,
  ContractMaaFiammetta,
  ContractMaaOperatorEntry,
  ContractMaaPlan,
  ContractMaaRecycleSlot,
  ContractMaaRoomSlot,
  ContractMaaRooms,
  ContractMaaSchedule,
  ContractMaaTrainingSlot,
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

type PublicPlanOptions = {
  includeDebug?: boolean;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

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

function sanitizeMaa(maa: MaaJson, layoutLabel: string): MaaJson {
  return {
    ...sanitizeMaaJson(maa),
    title: `可露希尔基建终端 · ${safeDisplayName(layoutLabel, "当前布局")}`,
  };
}

function sanitizePublicDebugSummary(
  result: PlanApiResponse,
  requestId: string,
) {
  const bundle = result.debugBundle;
  const solverDuration = asFiniteNumber(bundle?.solverDurationMs ?? result.solverDurationMs);
  const exitCode = asFiniteNumber(bundle?.exitCode ?? result.exitCode);
  return {
    diagnosticId: result.runId ?? requestId,
    command: sanitizePublicCommand(result.command),
    summary: {
      version: asString(bundle?.version) ?? "beta-test-bundle-v2-next-serve",
      ...(asString(bundle?.startedAt ?? result.startedAt) !== undefined
        ? { startedAt: asString(bundle?.startedAt ?? result.startedAt) }
        : {}),
      durationMs: safeDuration(bundle?.durationMs ?? result.durationMs),
      ...(solverDuration !== undefined ? { solverDurationMs: safeDuration(solverDuration) } : {}),
      exitCode: exitCode ?? null,
      layoutRooms: asFiniteNumber(bundle?.inputSummary?.layoutRooms) ?? null,
      operboxCount: asFiniteNumber(bundle?.inputSummary?.operboxCount) ?? null,
    },
  };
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
    data.debug = sanitizePublicDebugSummary(result, requestId) as unknown as PublicPlanData["debug"];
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
    consume: asFiniteNumber(ledger.consume) ?? 0,
    net: asFiniteNumber(ledger.net) ?? 0,
    recover: asFiniteNumber(ledger.recover) ?? 0,
    items: Array.isArray(ledger.items)
      ? ledger.items
        .filter(isObjectRecord)
        .map((item): MoodRateItem => ({
          applied: Boolean(item.applied),
          delta: asFiniteNumber(item.delta) ?? 0,
          label: asString(item.label) ?? "",
          ...(asString(item.owner) !== undefined ? { owner: asString(item.owner) } : item.owner === null ? { owner: null } : {}),
          rule_id: asString(item.rule_id) ?? "",
          scope: asString(item.scope) ?? "",
          side: item.side === "recover" ? "recover" : "consume",
          ...(asString(item.skill) !== undefined ? { skill: asString(item.skill) } : item.skill === null ? { skill: null } : {}),
        }))
      : [],
  };
}

function projectMoodRatesRecord(value: Record<string, MoodOperatorRateLedger> | undefined): Record<string, MoodOperatorRateLedger> {
  if (!isObjectRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, ledger]) => isObjectRecord(ledger))
      .map(([operator, ledger]) => [operator, projectMoodRateLedger(ledger as unknown as MoodOperatorRateLedger)]),
  );
}

function projectContractMaaOperatorEntry(entry: unknown): ContractMaaOperatorEntry | null | undefined {
  if (entry === null) return null;
  if (typeof entry === "string") return entry;
  if (isObjectRecord(entry) && typeof entry.name === "string") {
    const skill = asFiniteNumber(entry.skill);
    return {
      name: entry.name,
      ...(skill !== undefined ? { skill } : entry.skill === null ? { skill: null } : {}),
    };
  }
  return undefined;
}

function projectContractMaaOperators(operators: unknown): Array<ContractMaaOperatorEntry | null> {
  if (!Array.isArray(operators)) return [];
  const projected: Array<ContractMaaOperatorEntry | null> = [];
  for (const entry of operators) {
    const item = projectContractMaaOperatorEntry(entry);
    if (item !== undefined) projected.push(item);
  }
  return projected;
}

function projectContractMaaRoomSlot(slot: unknown): ContractMaaRoomSlot | null {
  if (!isObjectRecord(slot)) return null;
  const autofillSlots = Array.isArray(slot.autofill_slots)
    ? slot.autofill_slots.filter((index): index is number => typeof index === "number" && Number.isInteger(index) && index >= 0)
    : undefined;
  const candidates = asStringArray(slot.candidates);
  const product = asString(slot.product);
  const useOperatorGroups = asBoolean(slot.use_operator_groups);
  return {
    autofill: Boolean(slot.autofill),
    ...(autofillSlots !== undefined ? { autofill_slots: autofillSlots } : {}),
    ...(candidates !== undefined ? { candidates } : {}),
    operators: projectContractMaaOperators(slot.operators),
    ...(product !== undefined ? { product } : slot.product === null ? { product: null } : {}),
    skip: Boolean(slot.skip),
    sort: Boolean(slot.sort),
    ...(useOperatorGroups !== undefined
      ? { use_operator_groups: useOperatorGroups }
      : slot.use_operator_groups === null ? { use_operator_groups: null } : {}),
  };
}

function projectContractMaaRecycleSlot(slot: unknown): ContractMaaRecycleSlot | null {
  if (!isObjectRecord(slot)) return null;
  const candidates = asStringArray(slot.candidates);
  const skip = asBoolean(slot.skip);
  const sort = asBoolean(slot.sort);
  const useOperatorGroups = asBoolean(slot.use_operator_groups);
  return {
    autofill: Boolean(slot.autofill),
    ...(candidates !== undefined ? { candidates } : {}),
    operators: projectContractMaaOperators(slot.operators),
    ...(skip !== undefined ? { skip } : slot.skip === null ? { skip: null } : {}),
    ...(sort !== undefined ? { sort } : slot.sort === null ? { sort: null } : {}),
    ...(useOperatorGroups !== undefined
      ? { use_operator_groups: useOperatorGroups }
      : slot.use_operator_groups === null ? { use_operator_groups: null } : {}),
  };
}

function projectContractMaaTrainingSlot(slot: unknown): ContractMaaTrainingSlot | null {
  if (!isObjectRecord(slot)) return null;
  const operatorsA = asStringArray(slot.operatorsA);
  const operatorsB = asStringArray(slot.operatorsB);
  const skip = asBoolean(slot.skip);
  return {
    ...(operatorsA !== undefined ? { operatorsA } : {}),
    ...(operatorsB !== undefined ? { operatorsB } : {}),
    ...(skip !== undefined ? { skip } : slot.skip === null ? { skip: null } : {}),
  };
}

function projectContractMaaRooms(rooms: unknown): ContractMaaRooms {
  if (!isObjectRecord(rooms)) return {};
  const mapStandard = (value: unknown): ContractMaaRoomSlot[] | undefined => (
    Array.isArray(value)
      ? value.map(projectContractMaaRoomSlot).filter((item): item is ContractMaaRoomSlot => item !== null)
      : undefined
  );
  const control = mapStandard(rooms.control);
  const dormitory = mapStandard(rooms.dormitory);
  const hire = mapStandard(rooms.hire);
  const manufacture = mapStandard(rooms.manufacture);
  const meeting = mapStandard(rooms.meeting);
  const power = mapStandard(rooms.power);
  const processing = mapStandard(rooms.processing);
  const trading = mapStandard(rooms.trading);
  const recycle = Array.isArray(rooms.recycle)
    ? rooms.recycle.map(projectContractMaaRecycleSlot).filter((item): item is ContractMaaRecycleSlot => item !== null)
    : undefined;
  const training = Array.isArray(rooms.training)
    ? rooms.training.map(projectContractMaaTrainingSlot).filter((item): item is ContractMaaTrainingSlot => item !== null)
    : undefined;
  return {
    ...(control !== undefined ? { control } : {}),
    ...(dormitory !== undefined ? { dormitory } : {}),
    ...(hire !== undefined ? { hire } : {}),
    ...(manufacture !== undefined ? { manufacture } : {}),
    ...(meeting !== undefined ? { meeting } : {}),
    ...(power !== undefined ? { power } : {}),
    ...(processing !== undefined ? { processing } : {}),
    ...(recycle !== undefined ? { recycle } : {}),
    ...(trading !== undefined ? { trading } : {}),
    ...(training !== undefined ? { training } : {}),
  };
}

function projectContractMaaPeriod(period: unknown): [string, string][] | undefined {
  if (!Array.isArray(period)) return undefined;
  return period
    .filter((pair): pair is [string, string] =>
      Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string",
    )
    .map(([start, end]) => [start, end]);
}

function projectContractMaaGroups(groups: unknown): Array<{ name: string; operators: string[] }> | undefined {
  if (!Array.isArray(groups)) return undefined;
  return groups
    .filter(isObjectRecord)
    .filter((group) => typeof group.name === "string" && Array.isArray(group.operators))
    .map((group) => ({
      name: group.name as string,
      operators: (group.operators as unknown[]).filter((op): op is string => typeof op === "string"),
    }));
}

function projectContractMaaFiammetta(value: unknown): ContractMaaFiammetta {
  if (!isObjectRecord(value)) {
    return { enable: false, order: "pre", target: "" };
  }
  return {
    enable: Boolean(value.enable),
    order: asString(value.order) ?? "pre",
    target: asString(value.target) ?? "",
  };
}

function projectContractMaaDrones(value: unknown): ContractMaaDrones | null | undefined {
  if (value === null) return null;
  if (!isObjectRecord(value)) return undefined;
  const index = asFiniteNumber(value.index);
  const order = asString(value.order);
  const room = asString(value.room);
  if (index === undefined || order === undefined || room === undefined) return undefined;
  const rule = asString(value.rule);
  return {
    enable: Boolean(value.enable),
    index,
    order,
    room,
    ...(rule !== undefined ? { rule } : value.rule === null ? { rule: null } : {}),
  };
}

function projectManualMaaPlan(maa: ManualEvaluateResponse["maa_plan"]): ManualEvaluateResponse["maa_plan"] {
  const source: Record<string, unknown> = isObjectRecord(maa) ? maa : {};
  const author = asString(source.author);
  const buildingType = asFiniteNumber(source.buildingType);
  const description = asString(source.description);
  const id = asFiniteNumber(source.id);
  const planTimes = asString(source.planTimes) ?? (asFiniteNumber(source.planTimes) !== undefined ? String(source.planTimes) : undefined);
  const title = asString(source.title);
  const plans = Array.isArray(source.plans)
    ? source.plans
      .filter(isObjectRecord)
      .map((plan): ContractMaaPlan & { description_post?: string } => {
        const planDescription = asString(plan.description);
        const descriptionPost = asString(plan.description_post);
        const period = projectContractMaaPeriod(plan.period);
        const duration = asFiniteNumber(plan.duration);
        const groups = projectContractMaaGroups(plan.groups);
        const drones = projectContractMaaDrones(plan.drones);
        return {
          name: asString(plan.name) ?? "",
          ...(planDescription !== undefined ? { description: planDescription } : plan.description === null ? { description: null } : {}),
          ...(descriptionPost !== undefined ? { description_post: descriptionPost } : {}),
          ...(period !== undefined ? { period } : {}),
          ...(duration !== undefined ? { duration } : plan.duration === null ? { duration: null } : {}),
          ...(groups !== undefined ? { groups } : {}),
          rooms: projectContractMaaRooms(plan.rooms),
          Fiammetta: projectContractMaaFiammetta(plan.Fiammetta),
          ...(drones !== undefined ? { drones } : {}),
        };
      })
    : [];
  const projected: ContractMaaSchedule = {
    ...(author !== undefined ? { author } : source.author === null ? { author: null } : {}),
    ...(buildingType !== undefined ? { buildingType } : source.buildingType === null ? { buildingType: null } : {}),
    ...(description !== undefined ? { description } : source.description === null ? { description: null } : {}),
    ...(id !== undefined ? { id } : source.id === null ? { id: null } : {}),
    ...(planTimes !== undefined ? { planTimes } : source.planTimes === null ? { planTimes: null } : {}),
    ...(title !== undefined ? { title } : source.title === null ? { title: null } : {}),
    plans,
  };
  return projected;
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
      ? response.events
        .filter(isObjectRecord)
        .map((event): MoodTimelineEvent => {
          const reason = asString(event.reason);
          const room = asString(event.room);
          const target = asString(event.target);
          return {
            cycle: asFiniteNumber(event.cycle) ?? 0,
            kind: (asString(event.kind) ?? "entry") as MoodEventKind,
            moods_after: projectNumberRecord(event.moods_after as Record<string, number> | undefined),
            moods_before: projectNumberRecord(event.moods_before as Record<string, number> | undefined),
            operator: asString(event.operator) ?? "",
            ...(reason !== undefined ? { reason } : event.reason === null ? { reason: null } : {}),
            ...(room !== undefined ? { room } : event.room === null ? { room: null } : {}),
            rooms_after: projectStringArrayRecord(event.rooms_after as Record<string, string[]> | undefined),
            rooms_before: projectStringArrayRecord(event.rooms_before as Record<string, string[]> | undefined),
            seq: asFiniteNumber(event.seq) ?? 0,
            shift: asFiniteNumber(event.shift) ?? 0,
            ...(target !== undefined ? { target } : event.target === null ? { target: null } : {}),
            time: asFiniteNumber(event.time) ?? 0,
          };
        })
      : [],
    idle_candidates: Array.isArray(response.idle_candidates)
      ? response.idle_candidates
        .filter(isObjectRecord)
        .filter((candidate) =>
          Number.isInteger(candidate.cycle)
          && Number.isInteger(candidate.shift)
          && asFiniteNumber(candidate.mood) !== undefined
          && typeof candidate.operator === "string",
        )
        .map((candidate): MoodIdleCandidate => {
          const room = asString(candidate.room);
          return {
            cycle: candidate.cycle as number,
            mood: candidate.mood as number,
            operator: candidate.operator as string,
            options: Array.isArray(candidate.options)
              ? candidate.options
                .filter(isObjectRecord)
                .filter((option) => typeof option.room === "string")
                .map((option) => ({
                  free: Boolean(option.free),
                  room: option.room as string,
                  operators: Array.isArray(option.operators)
                    ? option.operators
                      .filter(isObjectRecord)
                      .filter((op) => typeof op.name === "string" && asFiniteNumber(op.mood) !== undefined)
                      .map((op) => ({ mood: op.mood as number, name: op.name as string }))
                    : [],
                }))
              : [],
            ...(room !== undefined ? { room } : candidate.room === null ? { room: null } : {}),
            shift: candidate.shift as number,
          };
        })
      : [],
    input_version: asString(response.input_version) ?? "",
    names: Array.isArray(response.names)
      ? response.names.filter((item): item is string => typeof item === "string")
      : [],
    points: Array.isArray(response.points)
      ? response.points
        .filter(isObjectRecord)
        .map((point): MoodTimelinePoint => ({
          moods: projectNumberRecord(point.moods as Record<string, number> | undefined),
          rates: projectMoodRatesRecord(point.rates as Record<string, MoodOperatorRateLedger> | undefined),
          time: asFiniteNumber(point.time) ?? 0,
        }))
      : [],
    segments: Array.isArray(response.segments)
      ? response.segments
        .filter(isObjectRecord)
        .map((segment): MoodTimelineSegment => ({
          cycle: asFiniteNumber(segment.cycle) ?? 0,
          end: asFiniteNumber(segment.end) ?? 0,
          rates: projectMoodRatesRecord(segment.rates as Record<string, MoodOperatorRateLedger> | undefined),
          rooms: projectStringArrayRecord(segment.rooms as Record<string, string[]> | undefined),
          shift: asFiniteNumber(segment.shift) ?? 0,
          start: asFiniteNumber(segment.start) ?? 0,
        }))
      : [],
    total_hours: asFiniteNumber(response.total_hours) ?? 0,
    warnings: Array.isArray(response.warnings)
      ? response.warnings.filter((item): item is string => typeof item === "string")
      : [],
  };
}
