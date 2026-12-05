import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type BoxProfile,
  type ComboSnapshot,
  type ContractAutoDormSupport,
  type ContractAutoFiammettaConfig,
  type ContractAutoRotationMeta,
  type ContractBaseBlueprint,
  type ContractBlueprintScenario,
  type ContractDailyTotals,
  type ContractFacilityKind,
  type ContractMaaDrones,
  type ContractMaaFiammetta,
  type ContractMaaGroup,
  type ContractMaaOperatorEntry,
  type ContractMaaPlan,
  type ContractMaaRecycleSlot,
  type ContractMaaRoomSlot,
  type ContractMaaRooms,
  type ContractMaaSchedule,
  type ContractMaaTrainingSlot,
  type ContractMowerBackupPlan,
  type ContractMowerConf,
  type ContractMowerConfigScalar,
  type ContractMowerFacility,
  type ContractMowerPlanDocument,
  type ContractMowerPlanEntry,
  type ContractRoomBlueprint,
  type ContractRoomEfficiencyDetail,
  type ContractRoomProduct,
  type ContractRotationMode,
  type ContractScheduleDraft,
  type ContractScheduleExportRoomInput,
  type ContractScheduleExportShiftInput,
  type ContractScheduleImportContext,
  type ContractScheduleImportRoomBaseline,
  type ContractScheduleImportShiftBaseline,
  type ContractScheduleModel,
  type ContractScheduleShift,
  type ContractScheduleWarning,
  type ContractShiftEfficiencies,
  type ContractShiftEvents,
  type ContractShiftRoom,
  type ContractShiftSlotAssignment,
  type DomainMetric,
  type GapSeverity,
  type ManualDroneAccounting,
  type ManualEvaluateResponse,
  type ManualEvaluationWarning,
  type ManualOutputKind,
  type ManualScheduleMode,
  type ManualShiftDroneSummary,
  type MoodEventKind,
  type MoodIdleCandidate,
  type MoodOperatorRateLedger,
  type MoodRateItem,
  type MoodSimulateResponse,
  type MoodTimelineEvent,
  type MoodTimelinePoint,
  type MoodTimelineSegment,
  type OperboxSummary,
  type PlayerTrainingAdviceReport,
  type ProfileAction,
  type RotationSnapshot,
  type ScheduleExportResponse,
  type ScheduleImportResponse,
  type TimedRotationProfile,
} from "@riic/contracts/solver-http";
import type { BaseBlueprint, PlanApiResponse, PublicPlanData } from "@riic/arknights-domain/types";
import { decodeRotationKey, isRotationProfile } from "@riic/arknights-domain/rotation-settings";
import {
  hasExplicitInvalidShiftDuration,
  isValidContractScheduleAutoContract,
  isValidContractScheduleTimingOutput,
} from "@riic/arknights-domain/rotation-result";
import { parseTrainingAdviceReport } from "@riic/arknights-domain/training-advice-contract";
import { isDebugToolsEnabled, PublicApiError } from "./api-contract.ts";
import { diagnosticText } from "./diagnostic-text.ts";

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

function cleanDisplayText(value: unknown): string {
  return String(value ?? "")
    .split("")
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .replace(PATH_SEPARATOR, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizePublicMessageText(value: unknown): string {
  if (typeof value !== "string") return "";
  const redacted = diagnosticText(value) ?? value;
  return redacted
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [已隐藏敏感值]")
    .replace(/\b(?:access_token|refresh_token|id_token)\b(?:\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+))?/gi, "[已隐藏敏感值]")
    .replace(/\b(?:stdout|stderr)\b/gi, "[已隐藏内部字段]");
}

export function safeDisplayName(value: unknown, fallback: string, maxLength = 80): string {
  const primary = cleanDisplayText(value);
  const selected = primary || cleanDisplayText(fallback) || fallback.trim();
  if (selected.length <= maxLength) return selected;
  let end = Math.max(0, maxLength);
  if (end > 0) {
    const lastCode = selected.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return selected.slice(0, end).trim();
}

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

function asFacilityKind(value: unknown): ContractFacilityKind | undefined {
  return typeof value === "string" && FACILITY_KINDS.has(value as ContractFacilityKind)
    ? (value as ContractFacilityKind)
    : undefined;
}

function asManualOutputKind(value: unknown): ManualOutputKind | undefined {
  return typeof value === "string" && MANUAL_OUTPUT_KINDS.has(value as ManualOutputKind)
    ? (value as ManualOutputKind)
    : undefined;
}

function asMoodEventKind(value: unknown): MoodEventKind | undefined {
  return typeof value === "string" && MOOD_EVENT_KINDS.has(value as MoodEventKind)
    ? (value as MoodEventKind)
    : undefined;
}

function asTimedRotationProfile(value: unknown): TimedRotationProfile {
  if (typeof value === "string" && isRotationProfile(value) && value !== "auto") {
    return value;
  }
  return "abc_12_6_6";
}

function projectProfileSummary(value: unknown): OperboxSummary {
  const source = isObjectRecord(value) ? value : {};
  return {
    manufacture_pool_ready: asFiniteNumber(source.manufacture_pool_ready) ?? 0,
    owned: asFiniteNumber(source.owned) ?? 0,
    tier_up_owned: asFiniteNumber(source.tier_up_owned) ?? 0,
    trade_pool_ready: asFiniteNumber(source.trade_pool_ready) ?? 0,
  };
}

function projectComboSnapshot(value: unknown): ComboSnapshot {
  const source = isObjectRecord(value) ? value : {};
  const mechanicEquivalent = asFiniteNumber(source.mechanic_equivalent_efficiency);
  return {
    final_efficiency: asFiniteNumber(source.final_efficiency) ?? 0,
    ...(mechanicEquivalent !== undefined
      ? { mechanic_equivalent_efficiency: mechanicEquivalent }
      : source.mechanic_equivalent_efficiency === null
        ? { mechanic_equivalent_efficiency: null }
        : {}),
    operators: asStringArray(source.operators) ?? [],
  };
}

function projectProfileSeverity(value: unknown): GapSeverity {
  return value === "ok" || value === "warn" || value === "critical" ? value : "ok";
}

function projectProfileDomains(value: unknown): DomainMetric[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObjectRecord).map((domain): DomainMetric => ({
    id: asString(domain.id) ?? "",
    label: safeDisplayName(domain.label, "效率指标", 120),
    current: projectComboSnapshot(domain.current),
    baseline: projectComboSnapshot(domain.baseline),
    gap_ratio: asFiniteNumber(domain.gap_ratio) ?? 0,
    severity: projectProfileSeverity(domain.severity),
  }));
}

function projectProfileRotationSnapshot(value: unknown): RotationSnapshot {
  const source = isObjectRecord(value) ? value : {};
  return {
    daily_manufacture_efficiency: asFiniteNumber(source.daily_manufacture_efficiency) ?? 0,
    daily_power_efficiency: asFiniteNumber(source.daily_power_efficiency) ?? 0,
    daily_trade_efficiency: asFiniteNumber(source.daily_trade_efficiency) ?? 0,
  };
}

function projectProfileActions(value: unknown): ProfileAction[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObjectRecord).map((action): ProfileAction => {
    const currentElite = asFiniteNumber(action.current_elite);
    const tierUpRequirement = asString(action.tier_up_requirement);
    const kind = action.kind === "promote_tier_up" || action.kind === "acquire" || action.kind === "note"
      ? action.kind
      : "note";
    return {
      priority: asString(action.priority) ?? "",
      kind,
      operator: asString(action.operator) ?? "",
      domain_id: asString(action.domain_id) ?? "",
      message: sanitizePublicMessageText(asString(action.message) ?? ""),
      ...(currentElite !== undefined ? { current_elite: currentElite } : action.current_elite === null ? { current_elite: null } : {}),
      ...(tierUpRequirement !== undefined ? { tier_up_requirement: tierUpRequirement } : action.tier_up_requirement === null ? { tier_up_requirement: null } : {}),
    };
  });
}

function sanitizeBoxProfile(
  profile: BoxProfile,
  layoutLabel: string,
  sourceName: string,
  fallbackRotationProfile?: string,
): BoxProfile {
  const source: Record<string, unknown> = isObjectRecord(profile) ? (profile as unknown as Record<string, unknown>) : {};
  const rotationProfile = asTimedRotationProfile(
    isRotationProfile(source.rotation_profile) && source.rotation_profile !== "auto"
      ? source.rotation_profile
      : fallbackRotationProfile,
  );
  const dailyIsEstimate = asBoolean(source.daily_is_estimate);
  return {
    schema_version: asFiniteNumber(source.schema_version) ?? SOLVER_HTTP_CONTRACT_VERSION,
    rotation_profile: rotationProfile,
    layout_label: safeDisplayName(layoutLabel, "当前布局"),
    operbox_label: safeDisplayName(sourceName, "已导入的干员数据"),
    baseline_label: "产品推荐基准",
    ...(dailyIsEstimate !== undefined
      ? { daily_is_estimate: dailyIsEstimate }
      : source.daily_is_estimate === null
        ? { daily_is_estimate: null }
        : {}),
    summary: projectProfileSummary(source.summary),
    domains: projectProfileDomains(source.domains),
    rotation: projectProfileRotationSnapshot(source.rotation),
    baseline_rotation: projectProfileRotationSnapshot(source.baseline_rotation),
    actions: projectProfileActions(source.actions),
    flags: asStringArray(source.flags) ?? [],
    narration_hints: (asStringArray(source.narration_hints) ?? []).map(sanitizePublicMessageText),
  };
}

function projectRoomProduct(value: unknown): ContractRoomProduct | undefined {
  if (!isObjectRecord(value)) return undefined;
  if (isObjectRecord(value.trade) && (value.trade.order === "gold" || value.trade.order === "originium")) {
    return { trade: { order: value.trade.order } };
  }
  if (
    isObjectRecord(value.factory)
    && (value.factory.recipe === "all"
      || value.factory.recipe === "battle_record"
      || value.factory.recipe === "gold"
      || value.factory.recipe === "originium")
  ) {
    return { factory: { recipe: value.factory.recipe } };
  }
  return undefined;
}

function projectAutoRotationMeta(value: unknown): ContractAutoRotationMeta | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isObjectRecord(value)) return undefined;
  const timingObj = isObjectRecord(value.timing) ? value.timing : {};
  const hours = Array.isArray(timingObj.shift_hours) && timingObj.shift_hours.length === 2
    ? [asFiniteNumber(timingObj.shift_hours[0]) ?? 24, asFiniteNumber(timingObj.shift_hours[1]) ?? 24] as [number, number]
    : [24, 24] as [number, number];
  const fiamObj = isObjectRecord(value.fiammetta) ? value.fiammetta : {};
  const dormRoomId = asString(fiamObj.dorm_room_id);
  const fiammetta: ContractAutoFiammettaConfig = {
    available: Boolean(fiamObj.available),
    ...(dormRoomId !== undefined ? { dorm_room_id: dormRoomId } : fiamObj.dorm_room_id === null ? { dorm_room_id: null } : {}),
    enabled: Boolean(fiamObj.enabled),
    exchanges: Array.isArray(fiamObj.exchanges)
      ? fiamObj.exchanges.filter(isObjectRecord).map((ex) => ({
          at_hours: asFiniteNumber(ex.at_hours) ?? 0,
          fiammetta_mood_after: asFiniteNumber(ex.fiammetta_mood_after) ?? 0,
          fiammetta_mood_before: asFiniteNumber(ex.fiammetta_mood_before) ?? 0,
          ready_after_hours: asFiniteNumber(ex.ready_after_hours) ?? 0,
          target: asString(ex.target) ?? "",
          target_mood_after: asFiniteNumber(ex.target_mood_after) ?? 0,
          target_mood_before: asFiniteNumber(ex.target_mood_before) ?? 0,
        }))
      : [],
    priority: asStringArray(fiamObj.priority) ?? [],
    recovery_per_hour: asFiniteNumber(fiamObj.recovery_per_hour) ?? 0,
    service_period_hours: asFiniteNumber(fiamObj.service_period_hours) ?? 24,
    targets: Array.isArray(fiamObj.targets)
      ? fiamObj.targets.filter(isObjectRecord).map((t) => ({
          room_id: asString(t.room_id) ?? "",
          state: asString(t.state) ?? "",
          target: asString(t.target) ?? "",
        }))
      : [],
  };
  const constantDormSupport: ContractAutoDormSupport[] = Array.isArray(value.constant_dorm_support)
    ? value.constant_dorm_support.filter(isObjectRecord).map((entry) => ({
        room_id: asString(entry.room_id) ?? "",
        operators: asStringArray(entry.operators) ?? [],
      }))
    : [];
  return {
    complete: Boolean(value.complete),
    constant_dorm_support: constantDormSupport,
    fiammetta,
    mode: asString(value.mode) ?? "auto_rotation",
    timing: { shift_hours: hours },
  };
}

function projectDailyTotals(daily: ContractDailyTotals): ContractDailyTotals {
  const prod = isObjectRecord(daily.production) ? daily.production : ({} as Record<string, unknown>);
  const eqGold = asFiniteNumber(prod.equivalent_gold);
  const droneProd = isObjectRecord(daily.drone_production) ? daily.drone_production : undefined;
  return {
    manufacture: asFiniteNumber(daily.manufacture) ?? 0,
    power: asFiniteNumber(daily.power) ?? 0,
    trade: asFiniteNumber(daily.trade) ?? 0,
    production: {
      battle_records: asFiniteNumber(prod.battle_records) ?? 0,
      lmd: asFiniteNumber(prod.lmd) ?? 0,
      originium_shards: asFiniteNumber(prod.originium_shards) ?? 0,
      orundum: asFiniteNumber(prod.orundum) ?? 0,
      pure_gold: asFiniteNumber(prod.pure_gold) ?? 0,
      ...(eqGold !== undefined ? { equivalent_gold: eqGold } : prod.equivalent_gold === null ? { equivalent_gold: null } : {}),
    },
    ...(droneProd
      ? {
          drone_production: {
            battle_records: asFiniteNumber(droneProd.battle_records) ?? 0,
            lmd: asFiniteNumber(droneProd.lmd) ?? 0,
            pure_gold: asFiniteNumber(droneProd.pure_gold) ?? 0,
          },
        }
      : daily.drone_production === null
        ? { drone_production: null }
        : {}),
  };
}

function projectShiftDroneSummary(value: unknown): ManualShiftDroneSummary | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isObjectRecord(value)) return undefined;
  const targetFacility = asFacilityKind(value.target_facility);
  if (value.target_facility !== undefined && value.target_facility !== null && !targetFacility) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const targetRoomId = asString(value.target_room_id);
  return {
    battle_records_per_day: asFiniteNumber(value.battle_records_per_day) ?? 0,
    lmd_per_day: asFiniteNumber(value.lmd_per_day) ?? 0,
    pure_gold_per_day: asFiniteNumber(value.pure_gold_per_day) ?? 0,
    shift_index: asFiniteNumber(value.shift_index) ?? 0,
    ...(targetFacility !== undefined ? { target_facility: targetFacility } : value.target_facility === null ? { target_facility: null } : {}),
    ...(targetRoomId !== undefined ? { target_room_id: targetRoomId } : value.target_room_id === null ? { target_room_id: null } : {}),
  };
}

function projectDroneAccounting(accounting: ManualDroneAccounting): ManualDroneAccounting {
  return {
    per_shift: Array.isArray(accounting.per_shift)
      ? accounting.per_shift
        .map(projectShiftDroneSummary)
        .filter((item): item is ManualShiftDroneSummary => item !== undefined && item !== null)
      : [],
    total_battle_records_per_day: asFiniteNumber(accounting.total_battle_records_per_day) ?? 0,
    total_lmd_per_day: asFiniteNumber(accounting.total_lmd_per_day) ?? 0,
    total_pure_gold_per_day: asFiniteNumber(accounting.total_pure_gold_per_day) ?? 0,
  };
}

function projectRoomEfficiencyDetail(value: unknown): ContractRoomEfficiencyDetail | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isObjectRecord(value)) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const baseEfficiency = asFiniteNumber(value.base_efficiency);
  const finalEfficiency = asFiniteNumber(value.final_efficiency);
  const globalEfficiency = asFiniteNumber(value.global_efficiency);
  const goldEquivalentEfficiency = asFiniteNumber(value.gold_equivalent_efficiency);
  const orderMultiplier = asFiniteNumber(value.order_multiplier);
  const skillEfficiency = asFiniteNumber(value.skill_efficiency);
  const totalEfficiency = asFiniteNumber(value.total_efficiency);
  if (
    baseEfficiency === undefined
    || finalEfficiency === undefined
    || globalEfficiency === undefined
    || goldEquivalentEfficiency === undefined
    || orderMultiplier === undefined
    || skillEfficiency === undefined
    || totalEfficiency === undefined
  ) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const optionalNumber = (raw: unknown): number | undefined => {
    if (raw === undefined || raw === null) return undefined;
    const parsed = asFiniteNumber(raw);
    if (parsed === undefined) throw new PublicApiError("AIC-PLAN-3004");
    return parsed;
  };
  const dailyOutput = optionalNumber(value.daily_output);
  const goldOutputMultiplier = optionalNumber(value.gold_output_multiplier);
  const outputKind = asManualOutputKind(value.output_kind);
  if (value.output_kind !== undefined && value.output_kind !== null && !outputKind) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const ruleId = asString(value.rule_id);
  const tradeEquivalentEfficiency = optionalNumber(value.trade_equivalent_efficiency);
  const usedManualOverride = optionalNumber(value.used_manual_skill_override);
  return {
    base_efficiency: baseEfficiency,
    ...(dailyOutput !== undefined ? { daily_output: dailyOutput } : value.daily_output === null ? { daily_output: null } : {}),
    final_efficiency: finalEfficiency,
    global_efficiency: globalEfficiency,
    gold_equivalent_efficiency: goldEquivalentEfficiency,
    ...(goldOutputMultiplier !== undefined ? { gold_output_multiplier: goldOutputMultiplier } : value.gold_output_multiplier === null ? { gold_output_multiplier: null } : {}),
    order_multiplier: orderMultiplier,
    ...(outputKind !== undefined ? { output_kind: outputKind } : value.output_kind === null ? { output_kind: null } : {}),
    ...(ruleId !== undefined ? { rule_id: ruleId } : value.rule_id === null ? { rule_id: null } : {}),
    skill_efficiency: skillEfficiency,
    total_efficiency: totalEfficiency,
    ...(tradeEquivalentEfficiency !== undefined ? { trade_equivalent_efficiency: tradeEquivalentEfficiency } : value.trade_equivalent_efficiency === null ? { trade_equivalent_efficiency: null } : {}),
    ...(usedManualOverride !== undefined ? { used_manual_skill_override: usedManualOverride } : value.used_manual_skill_override === null ? { used_manual_skill_override: null } : {}),
  };
}

function projectScheduleWarning(warning: ContractScheduleWarning): ContractScheduleWarning {
  const operator = asString(warning.operator);
  const operators = asStringArray(warning.operators);
  const roomId = asString(warning.room_id);
  const shiftIndex = asFiniteNumber(warning.shift_index);
  return {
    code: asString(warning.code) ?? "",
    message: sanitizePublicMessageText(warning.message),
    ...(operator !== undefined ? { operator } : warning.operator === null ? { operator: null } : {}),
    ...(operators !== undefined ? { operators } : {}),
    ...(roomId !== undefined ? { room_id: roomId } : warning.room_id === null ? { room_id: null } : {}),
    ...(shiftIndex !== undefined ? { shift_index: shiftIndex } : warning.shift_index === null ? { shift_index: null } : {}),
  };
}

function projectShiftSlot(slot: unknown): ContractShiftSlotAssignment | null {
  if (!isObjectRecord(slot)) return null;
  if (slot.operator !== undefined && slot.operator !== null && typeof slot.operator !== "string") return null;
  if (
    slot.skill_index !== undefined
    && slot.skill_index !== null
    && (typeof slot.skill_index !== "number" || !Number.isInteger(slot.skill_index))
  ) {
    return null;
  }
  if (slot.is_autofill !== undefined && typeof slot.is_autofill !== "boolean") return null;
  if (slot.is_external !== undefined && typeof slot.is_external !== "boolean") return null;
  if (slot.is_locked !== undefined && typeof slot.is_locked !== "boolean") return null;
  const operator = typeof slot.operator === "string" ? slot.operator.trim() : undefined;
  const skillIndex = typeof slot.skill_index === "number" ? slot.skill_index : undefined;
  const isAutofill = asBoolean(slot.is_autofill);
  const isExternal = asBoolean(slot.is_external);
  const isLocked = asBoolean(slot.is_locked);
  return {
    ...(isAutofill !== undefined ? { is_autofill: isAutofill } : {}),
    ...(isExternal !== undefined ? { is_external: isExternal } : {}),
    ...(isLocked !== undefined ? { is_locked: isLocked } : {}),
    ...(operator !== undefined ? { operator } : slot.operator === null ? { operator: null } : {}),
    ...(skillIndex !== undefined ? { skill_index: skillIndex } : slot.skill_index === null ? { skill_index: null } : {}),
  };
}

function projectShiftSlotStrict(slot: unknown): ContractShiftSlotAssignment {
  const projected = projectShiftSlot(slot);
  if (!projected) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  return projected;
}

function projectShiftRoom(room: unknown): ContractShiftRoom {
  if (!isObjectRecord(room)) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const facility = asFacilityKind(room.facility);
  if (!facility || typeof room.room_id !== "string" || room.room_id.trim().length === 0) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  if (typeof room.level !== "number" || !Number.isInteger(room.level) || room.level < 1) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  if (!Array.isArray(room.slots)) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  if (room.skip !== undefined && typeof room.skip !== "boolean") {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  if (room.autofill !== undefined && room.autofill !== null && typeof room.autofill !== "boolean") {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const autofill = asBoolean(room.autofill);
  const autofillSlots = Array.isArray(room.autofill_slots)
    ? room.autofill_slots.filter((index): index is number => typeof index === "number" && Number.isInteger(index) && index >= 0)
    : undefined;
  const candidates = asStringArray(room.candidates);
  const efficiency = projectRoomEfficiencyDetail(room.efficiency);
  const maaGroupName = asString(room.maa_group_name);
  const missingSeats = asFiniteNumber(room.missing_seats);
  const product = projectRoomProduct(room.product);
  const seatComplete = asBoolean(room.seat_complete);
  const skip = asBoolean(room.skip);
  const useGroups = asBoolean(room.use_groups);
  const slots = room.slots.map(projectShiftSlotStrict);
  return {
    ...(autofill !== undefined ? { autofill } : room.autofill === null ? { autofill: null } : {}),
    ...(autofillSlots !== undefined ? { autofill_slots: autofillSlots } : {}),
    ...(candidates !== undefined ? { candidates } : {}),
    ...(efficiency !== undefined ? { efficiency } : {}),
    facility,
    level: room.level,
    ...(maaGroupName !== undefined ? { maa_group_name: maaGroupName } : room.maa_group_name === null ? { maa_group_name: null } : {}),
    ...(missingSeats !== undefined ? { missing_seats: missingSeats } : room.missing_seats === null ? { missing_seats: null } : {}),
    ...(product !== undefined ? { product } : room.product === null ? { product: null } : {}),
    room_id: room.room_id,
    ...(seatComplete !== undefined ? { seat_complete: seatComplete } : room.seat_complete === null ? { seat_complete: null } : {}),
    ...(skip !== undefined ? { skip } : {}),
    slots,
    ...(useGroups !== undefined ? { use_groups: useGroups } : room.use_groups === null ? { use_groups: null } : {}),
  };
}

function projectMaaGroups(groups: unknown): ContractMaaGroup[] | undefined {
  if (!Array.isArray(groups)) return undefined;
  return groups
    .filter(isObjectRecord)
    .filter((group) => typeof group.name === "string" && Array.isArray(group.operators))
    .map((group) => ({
      name: group.name as string,
      operators: (group.operators as unknown[]).map((op) => (typeof op === "string" ? op : null)),
    }));
}

function projectShiftEfficiencies(value: unknown): ContractShiftEfficiencies {
  const source = isObjectRecord(value) ? value : {};
  return {
    manufacture_efficiency: asFiniteNumber(source.manufacture_efficiency) ?? 0,
    power_efficiency: asFiniteNumber(source.power_efficiency) ?? 0,
    trade_efficiency: asFiniteNumber(source.trade_efficiency) ?? 0,
    weighted_manufacture: asFiniteNumber(source.weighted_manufacture) ?? 0,
    weighted_power: asFiniteNumber(source.weighted_power) ?? 0,
    weighted_trade: asFiniteNumber(source.weighted_trade) ?? 0,
  };
}

function projectShiftEvents(value: unknown): ContractShiftEvents {
  const source = isObjectRecord(value) ? value : {};
  const droneSummary = projectShiftDroneSummary(source.drone_summary);
  const droneTargetFacility = asFacilityKind(source.drone_target_facility);
  const droneTargetRoomId = asString(source.drone_target_room_id);
  const emptyRecycle = asBoolean(source.empty_recycle);
  const fiammettaApplied = asBoolean(source.fiammetta_applied);
  const fiammettaTarget = asString(source.fiammetta_target);
  const trainingAssist = asString(source.training_assist);
  return {
    ...(droneSummary !== undefined ? { drone_summary: droneSummary } : {}),
    ...(droneTargetFacility !== undefined ? { drone_target_facility: droneTargetFacility } : source.drone_target_facility === null ? { drone_target_facility: null } : {}),
    ...(droneTargetRoomId !== undefined ? { drone_target_room_id: droneTargetRoomId } : source.drone_target_room_id === null ? { drone_target_room_id: null } : {}),
    ...(emptyRecycle !== undefined ? { empty_recycle: emptyRecycle } : {}),
    ...(fiammettaApplied !== undefined ? { fiammetta_applied: fiammettaApplied } : {}),
    ...(fiammettaTarget !== undefined ? { fiammetta_target: fiammettaTarget } : source.fiammetta_target === null ? { fiammetta_target: null } : {}),
    ...(trainingAssist !== undefined ? { training_assist: trainingAssist } : source.training_assist === null ? { training_assist: null } : {}),
  };
}

function projectSchedulePeriodsStrict(value: unknown): [string, string][] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const projected: [string, string][] = [];
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
      throw new PublicApiError("AIC-PLAN-3004");
    }
    projected.push([pair[0], pair[1]]);
  }
  return projected;
}

function projectSchedulePeriodsLenient(value: unknown): [string, string][] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((pair): pair is [string, string] =>
      Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string",
    )
    .map(([start, end]) => [start, end]);
}

function projectScheduleShift(shift: unknown): ContractScheduleShift {
  if (!isObjectRecord(shift)) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  if (typeof shift.index !== "number" || !Number.isInteger(shift.index) || shift.index < 0) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  if (!Array.isArray(shift.rooms)) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const activeTeams = asStringArray(shift.active_teams);
  const maaGroups = projectMaaGroups(shift.maa_groups);
  const name = asString(shift.name);
  const periods = projectSchedulePeriodsStrict(shift.periods);
  const restingTeam = asString(shift.resting_team);
  const warnings = Array.isArray(shift.warnings)
    ? shift.warnings.filter(isObjectRecord).map((w) => projectScheduleWarning(w as unknown as ContractScheduleWarning))
    : undefined;
  const durationHours = asFiniteNumber(shift.duration_hours);
  if (durationHours === undefined || durationHours <= 0) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  return {
    ...(activeTeams !== undefined ? { active_teams: activeTeams } : {}),
    duration_hours: durationHours,
    efficiencies: projectShiftEfficiencies(shift.efficiencies),
    events: projectShiftEvents(shift.events),
    index: shift.index,
    ...(maaGroups !== undefined ? { maa_groups: maaGroups } : {}),
    ...(name !== undefined ? { name } : shift.name === null ? { name: null } : {}),
    ...(periods !== undefined ? { periods } : {}),
    ...(restingTeam !== undefined ? { resting_team: restingTeam } : shift.resting_team === null ? { resting_team: null } : {}),
    rooms: shift.rooms.map(projectShiftRoom),
    ...(warnings !== undefined ? { warnings } : {}),
  };
}

export function projectContractScheduleModel(schedule: ContractScheduleModel): ContractScheduleModel {
  if (!isObjectRecord(schedule) || !Array.isArray(schedule.shifts) || schedule.shifts.length === 0) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const rotationMode: ContractRotationMode =
    schedule.rotation_mode === "auto_rotation" || schedule.rotation_mode === "timed" || schedule.rotation_mode === "manual"
      ? schedule.rotation_mode
      : (() => { throw new PublicApiError("AIC-PLAN-3004"); })();
  const autoMetadata = projectAutoRotationMeta(schedule.auto_metadata);
  const dormLocks = asStringArray(schedule.dorm_locks);
  const scheduleMode: ManualScheduleMode | null | undefined =
    schedule.schedule_mode === "sequential" || schedule.schedule_mode === "period"
      ? schedule.schedule_mode
      : schedule.schedule_mode === null
        ? null
        : undefined;
  const startTime = asString(schedule.start_time);
  const warnings = Array.isArray(schedule.warnings)
    ? schedule.warnings.filter(isObjectRecord).map((w) => projectScheduleWarning(w as unknown as ContractScheduleWarning))
    : undefined;
  return {
    ...(autoMetadata !== undefined ? { auto_metadata: autoMetadata } : {}),
    daily: projectDailyTotals(schedule.daily),
    daily_is_estimate: Boolean(schedule.daily_is_estimate),
    ...(dormLocks !== undefined ? { dorm_locks: dormLocks } : {}),
    drone_accounting: projectDroneAccounting(schedule.drone_accounting),
    execution_complete: Boolean(schedule.execution_complete),
    profile_key: asString(schedule.profile_key) ?? "",
    rotation_mode: rotationMode,
    ...(scheduleMode !== undefined ? { schedule_mode: scheduleMode } : {}),
    shifts: schedule.shifts.map((shift) => projectScheduleShift(shift)),
    ...(startTime !== undefined ? { start_time: startTime } : schedule.start_time === null ? { start_time: null } : {}),
    ...(warnings !== undefined ? { warnings } : {}),
  };
}

function publicDebugCommandLabel(command: string | undefined): string {
  if (
    typeof command === "string"
    && (command.includes("http-serve") || command.includes("http-solver") || command.includes("/v1/"))
  ) {
    return command.includes("/v1/jobs") ? "infra-cli http-serve POST /v1/jobs" : "infra-cli http-serve POST /v1/solve";
  }
  return "infra-cli http-serve POST /v1/solve";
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
    command: publicDebugCommandLabel(result.command),
    summary: {
      version: asString(bundle?.version) ?? "http-v1-shifts-v1",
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

function projectSanitizedPublicPlanOutput(
  value: unknown,
  options: {
    layoutLabel?: string;
    sourceName?: string;
    rotationKey?: string;
    diagnosticId?: string;
    durationMs?: number;
    requireNonEmptyRooms: boolean;
    requireStrictTiming: boolean;
  },
): PublicPlanData | null {
  if (!isObjectRecord(value)) return null;
  // 彻底拒绝旧 maa / rotation 双轨格式
  if ("maa" in value || "maaJson" in value || "rotation" in value || "rotationJson" in value) {
    return null;
  }
  if (value.contractVersion !== SOLVER_HTTP_CONTRACT_VERSION) {
    return null;
  }
  const rawProfile = isObjectRecord(value.profile) ? value.profile : null;
  const rawSchedule = isObjectRecord(value.schedule) ? value.schedule : null;
  if (!rawProfile || !rawSchedule) return null;
  if (!Array.isArray(rawSchedule.shifts) || rawSchedule.shifts.length === 0) return null;
  if (hasExplicitInvalidShiftDuration(rawSchedule.shifts)) return null;

  if (options.rotationKey !== undefined && options.rotationKey !== "") {
    const decodedKey = decodeRotationKey(options.rotationKey);
    if (!decodedKey) return null;
    if (options.requireStrictTiming) {
      if (!isValidContractScheduleTimingOutput({
        schedule: rawSchedule,
        requested: decodedKey,
        profile: rawProfile,
      })) {
        return null;
      }
    } else if (!isValidContractScheduleAutoContract({ schedule: rawSchedule, profile: rawProfile })) {
      return null;
    }
  } else if (!isValidContractScheduleAutoContract({ schedule: rawSchedule, profile: rawProfile })) {
    return null;
  }

  let trainingAdvice: PlayerTrainingAdviceReport | undefined;
  const rawTrainingAdvice = value.trainingAdvice ?? value.trainingAdviceJson;
  if (rawTrainingAdvice !== undefined && rawTrainingAdvice !== null) {
    try {
      trainingAdvice = parseTrainingAdviceReport(rawTrainingAdvice) as PlayerTrainingAdviceReport;
    } catch {
      trainingAdvice = undefined;
    }
  }

  try {
    const schedule = projectContractScheduleModel(rawSchedule as unknown as ContractScheduleModel);
    if (options.requireNonEmptyRooms && schedule.shifts.some((shift) => shift.rooms.length === 0)) {
      return null;
    }
    const layoutLabel = options.layoutLabel ?? asString(rawProfile.layout_label) ?? "当前布局";
    const sourceName = options.sourceName ?? asString(rawProfile.operbox_label) ?? "已导入的干员数据";
    return {
      contractVersion: SOLVER_HTTP_CONTRACT_VERSION,
      schedule,
      profile: sanitizeBoxProfile(
        rawProfile as unknown as BoxProfile,
        layoutLabel,
        sourceName,
        schedule.profile_key,
      ),
      ...(trainingAdvice ? { trainingAdvice } : {}),
      durationMs: safeDuration(options.durationMs ?? value.durationMs),
      diagnosticId: (
        asString(options.diagnosticId)
        ?? asString(value.diagnosticId)
        ?? asString(value.runId)
        ?? "migrated-session"
      ).slice(0, 80),
    };
  } catch {
    return null;
  }
}

export function sanitizePublicPlanOutput(
  value: unknown,
  options: {
    layoutLabel?: string;
    sourceName?: string;
    rotationKey?: string;
    diagnosticId?: string;
    durationMs?: number;
  } = {},
): PublicPlanData | null {
  return projectSanitizedPublicPlanOutput(value, {
    ...options,
    requireNonEmptyRooms: true,
    requireStrictTiming: true,
  });
}

export function sanitizeStoredSavedPlanOutput(
  value: unknown,
  options: {
    layoutLabel?: string;
    sourceName?: string;
    rotationKey?: string;
    diagnosticId?: string;
    durationMs?: number;
  } = {},
): PublicPlanData | null {
  const hasRotationKey = options.rotationKey !== undefined && options.rotationKey !== "";
  return projectSanitizedPublicPlanOutput(value, {
    ...options,
    requireNonEmptyRooms: false,
    requireStrictTiming: hasRotationKey,
  });
}

export type StoredPlanResultClassification =
  | { kind: "valid"; result: PublicPlanData }
  | { kind: "legacy_retired" }
  | { kind: "corrupted" };

export function isRetiredLegacyDualTrackResult(value: unknown): boolean {
  if (!isObjectRecord(value)) return false;
  if (value.contractVersion === SOLVER_HTTP_CONTRACT_VERSION) return false;
  const rawProfile = isObjectRecord(value.profile)
    ? value.profile
    : isObjectRecord(value.profileJson)
      ? value.profileJson
      : null;
  const rawMaa = isObjectRecord(value.maa)
    ? value.maa
    : isObjectRecord(value.maaJson)
      ? value.maaJson
      : null;
  const rawRotation = isObjectRecord(value.rotation)
    ? value.rotation
    : isObjectRecord(value.rotationJson)
      ? value.rotationJson
      : null;
  if (!rawProfile || !rawMaa || !rawRotation) return false;
  if (
    !Array.isArray(rawMaa.plans)
    || rawMaa.plans.length === 0
    || !rawMaa.plans.every((plan) => isObjectRecord(plan) && isObjectRecord(plan.rooms))
  ) {
    return false;
  }
  if (!Array.isArray(rawRotation.shifts) || rawRotation.shifts.length === 0) return false;
  if (rawMaa.plans.length !== rawRotation.shifts.length) return false;
  if (hasExplicitInvalidShiftDuration(rawRotation.shifts)) return false;
  return true;
}

export function classifyStoredSavedPlanResult(
  rawResult: unknown,
  expectedRotationProfile?: string | null,
): StoredPlanResultClassification {
  const valid = sanitizeStoredSavedPlanOutput(
    rawResult,
    expectedRotationProfile ? { rotationKey: expectedRotationProfile } : {},
  );
  if (valid) return { kind: "valid", result: valid };
  if (isRetiredLegacyDualTrackResult(rawResult)) return { kind: "legacy_retired" };
  return { kind: "corrupted" };
}

export function toPublicPlanData(
  result: PlanApiResponse,
  input: { layoutLabel: string; sourceName: string; layout?: BaseBlueprint; rotationKey?: string },
  requestId: string,
  options: PublicPlanOptions = {},
): PublicPlanData {
  if (!result.success || !result.profileJson || !result.scheduleJson) {
    const message = result.error?.toLowerCase() ?? "";
    if (message.includes("timeout") || message.includes("超时")) {
      throw new PublicApiError("AIC-PLAN-3003");
    }
    if (message.includes("未配置") || message.includes("没有找到可运行") || message.includes("未找到可运行")) {
      throw new PublicApiError("AIC-PLAN-3001");
    }
    throw new PublicApiError("AIC-PLAN-3004");
  }

  let trainingAdvice: PlayerTrainingAdviceReport | undefined;
  if (result.trainingAdviceJson !== undefined && result.trainingAdviceJson !== null) {
    try {
      trainingAdvice = parseTrainingAdviceReport(result.trainingAdviceJson) as PlayerTrainingAdviceReport;
    } catch (error) {
      throw new PublicApiError("AIC-PLAN-3004", { cause: error });
    }
  }

  const hasRotationKey = input.rotationKey !== undefined && input.rotationKey !== "";
  const decodedKey = hasRotationKey ? decodeRotationKey(input.rotationKey!) : null;
  if (hasRotationKey && !decodedKey) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const scheduleRaw = result.scheduleJson as unknown as Record<string, unknown>;
  const contractValid = decodedKey
    ? isValidContractScheduleTimingOutput({
        schedule: scheduleRaw,
        requested: decodedKey,
        profile: result.profileJson,
      })
    : isValidContractScheduleAutoContract({
        schedule: scheduleRaw,
        profile: result.profileJson,
      });
  if (!contractValid) {
    throw new PublicApiError("AIC-PLAN-3004");
  }

  const schedule = projectContractScheduleModel(result.scheduleJson);
  if (schedule.shifts.some((shift) => shift.rooms.length === 0)) {
    throw new PublicApiError("AIC-PLAN-3004");
  }

  const data: PublicPlanData = {
    contractVersion: SOLVER_HTTP_CONTRACT_VERSION,
    schedule,
    profile: sanitizeBoxProfile(result.profileJson, input.layoutLabel, input.sourceName, schedule.profile_key),
    ...(trainingAdvice ? { trainingAdvice } : {}),
    durationMs: safeDuration(result.durationMs),
    diagnosticId: result.runId ?? requestId,
  };

  if (options.includeDebug && isDebugToolsEnabled()) {
    data.debug = sanitizePublicDebugSummary(result, requestId) as unknown as PublicPlanData["debug"];
  }
  return data;
}

export function toPublicManualEvaluateData(response: ManualEvaluateResponse): ManualEvaluateResponse {
  if (response.mode !== "schedule" && response.mode !== "efficiency") {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const schedule = projectContractScheduleModel(response.schedule);
  return {
    contract_version: SOLVER_HTTP_CONTRACT_VERSION,
    elapsed_ms: safeDuration(response.elapsed_ms),
    mode: response.mode,
    schedule,
    warnings: Array.isArray(response.warnings)
      ? response.warnings.map((warning): ManualEvaluationWarning => projectScheduleWarning(warning))
      : [],
  };
}

function projectNumberRecord(value: Record<string, number> | undefined): Record<string, number> {
  if (!isObjectRecord(value)) return {};
  const out: Record<string, number> = {};
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const entry = value[key];
    if (typeof entry === "number" && Number.isFinite(entry)) {
      out[key] = entry;
    }
  }
  return out;
}

function projectStringArrayRecord(value: Record<string, string[]> | undefined): Record<string, string[]> {
  if (!isObjectRecord(value)) return {};
  const out: Record<string, string[]> = {};
  for (const roomId in value) {
    if (!Object.hasOwn(value, roomId)) continue;
    const list = value[roomId];
    if (!Array.isArray(list)) continue;
    const clean: string[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (typeof item === "string") clean.push(item);
    }
    out[roomId] = clean;
  }
  return out;
}

function projectMoodRateLedger(ledger: MoodOperatorRateLedger): MoodOperatorRateLedger {
  const rawItems = Array.isArray(ledger.items) ? ledger.items : undefined;
  const items: MoodRateItem[] = [];
  if (rawItems) {
    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      if (!isObjectRecord(item)) continue;
      if (item.side !== "consume" && item.side !== "recover") {
        throw new PublicApiError("AIC-PLAN-3004");
      }
      const projected: MoodRateItem = {
        applied: Boolean(item.applied),
        delta: typeof item.delta === "number" && Number.isFinite(item.delta) ? item.delta : 0,
        label: typeof item.label === "string" ? item.label : "",
        rule_id: typeof item.rule_id === "string" ? item.rule_id : "",
        scope: typeof item.scope === "string" ? item.scope : "",
        side: item.side,
      };
      if (typeof item.owner === "string" || item.owner === null) projected.owner = item.owner;
      if (typeof item.skill === "string" || item.skill === null) projected.skill = item.skill;
      items.push(projected);
    }
  }
  return {
    consume: typeof ledger.consume === "number" && Number.isFinite(ledger.consume) ? ledger.consume : 0,
    net: typeof ledger.net === "number" && Number.isFinite(ledger.net) ? ledger.net : 0,
    recover: typeof ledger.recover === "number" && Number.isFinite(ledger.recover) ? ledger.recover : 0,
    items,
  };
}

function projectMoodRatesRecord(value: Record<string, MoodOperatorRateLedger> | undefined): Record<string, MoodOperatorRateLedger> {
  if (!isObjectRecord(value)) return {};
  const out: Record<string, MoodOperatorRateLedger> = {};
  for (const operator in value) {
    if (!Object.hasOwn(value, operator)) continue;
    const ledger = value[operator];
    if (isObjectRecord(ledger)) {
      out[operator] = projectMoodRateLedger(ledger as unknown as MoodOperatorRateLedger);
    }
  }
  return out;
}

export function toPublicMoodSimulateData(response: MoodSimulateResponse): MoodSimulateResponse {
  const breakpoints: number[] = [];
  if (Array.isArray(response.breakpoints)) {
    for (let i = 0; i < response.breakpoints.length; i += 1) {
      const item = response.breakpoints[i];
      if (typeof item === "number" && Number.isFinite(item)) breakpoints.push(item);
    }
  }

  const cycleEnds: Record<string, number>[] = [];
  if (Array.isArray(response.cycle_ends)) {
    for (let i = 0; i < response.cycle_ends.length; i += 1) {
      cycleEnds.push(projectNumberRecord(response.cycle_ends[i]));
    }
  }

  const effectiveDormLocks: string[] = [];
  if (Array.isArray(response.effective_dorm_locks)) {
    for (let i = 0; i < response.effective_dorm_locks.length; i += 1) {
      const item = response.effective_dorm_locks[i];
      if (typeof item === "string") effectiveDormLocks.push(item);
    }
  }

  const events: MoodTimelineEvent[] = [];
  if (Array.isArray(response.events)) {
    for (let i = 0; i < response.events.length; i += 1) {
      const event = response.events[i];
      if (!isObjectRecord(event)) continue;
      const kind = asMoodEventKind(event.kind);
      if (!kind) {
        throw new PublicApiError("AIC-PLAN-3004");
      }
      const projected: MoodTimelineEvent = {
        cycle: typeof event.cycle === "number" && Number.isFinite(event.cycle) ? event.cycle : 0,
        kind,
        moods_after: projectNumberRecord(event.moods_after as Record<string, number> | undefined),
        moods_before: projectNumberRecord(event.moods_before as Record<string, number> | undefined),
        operator: typeof event.operator === "string" ? event.operator : "",
        rooms_after: projectStringArrayRecord(event.rooms_after as Record<string, string[]> | undefined),
        rooms_before: projectStringArrayRecord(event.rooms_before as Record<string, string[]> | undefined),
        seq: typeof event.seq === "number" && Number.isFinite(event.seq) ? event.seq : 0,
        shift: typeof event.shift === "number" && Number.isFinite(event.shift) ? event.shift : 0,
        time: typeof event.time === "number" && Number.isFinite(event.time) ? event.time : 0,
      };
      if (typeof event.reason === "string") projected.reason = sanitizePublicMessageText(event.reason);
      else if (event.reason === null) projected.reason = null;
      if (typeof event.room === "string" || event.room === null) projected.room = event.room;
      if (typeof event.target === "string" || event.target === null) projected.target = event.target;
      events.push(projected);
    }
  }

  const idleCandidates: MoodIdleCandidate[] = Array.isArray(response.idle_candidates)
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
    : [];

  const names: string[] = [];
  if (Array.isArray(response.names)) {
    for (let i = 0; i < response.names.length; i += 1) {
      const item = response.names[i];
      if (typeof item === "string") names.push(item);
    }
  }

  const points: MoodTimelinePoint[] = [];
  if (Array.isArray(response.points)) {
    for (let i = 0; i < response.points.length; i += 1) {
      const point = response.points[i];
      if (!isObjectRecord(point)) continue;
      points.push({
        moods: projectNumberRecord(point.moods as Record<string, number> | undefined),
        rates: projectMoodRatesRecord(point.rates as Record<string, MoodOperatorRateLedger> | undefined),
        time: typeof point.time === "number" && Number.isFinite(point.time) ? point.time : 0,
      });
    }
  }

  const segments: MoodTimelineSegment[] = [];
  if (Array.isArray(response.segments)) {
    for (let i = 0; i < response.segments.length; i += 1) {
      const segment = response.segments[i];
      if (!isObjectRecord(segment)) continue;
      segments.push({
        cycle: typeof segment.cycle === "number" && Number.isFinite(segment.cycle) ? segment.cycle : 0,
        end: typeof segment.end === "number" && Number.isFinite(segment.end) ? segment.end : 0,
        rates: projectMoodRatesRecord(segment.rates as Record<string, MoodOperatorRateLedger> | undefined),
        rooms: projectStringArrayRecord(segment.rooms as Record<string, string[]> | undefined),
        shift: typeof segment.shift === "number" && Number.isFinite(segment.shift) ? segment.shift : 0,
        start: typeof segment.start === "number" && Number.isFinite(segment.start) ? segment.start : 0,
      });
    }
  }

  const warnings: string[] = [];
  if (Array.isArray(response.warnings)) {
    for (let i = 0; i < response.warnings.length; i += 1) {
      const item = response.warnings[i];
      if (typeof item === "string") warnings.push(sanitizePublicMessageText(item));
    }
  }

  return {
    breakpoints,
    cycle_ends: cycleEnds,
    effective_dorm_locks: effectiveDormLocks,
    elapsed_ms: safeDuration(response.elapsed_ms),
    events,
    idle_candidates: idleCandidates,
    input_version: typeof response.input_version === "string" ? response.input_version : "",
    names,
    points,
    segments,
    total_hours: typeof response.total_hours === "number" && Number.isFinite(response.total_hours) ? response.total_hours : 0,
    warnings,
  };
}

function projectBlueprintScenario(value: unknown): ContractBlueprintScenario | undefined {
  if (!isObjectRecord(value)) return undefined;
  const scenario: ContractBlueprintScenario = {};
  if (Array.isArray(value.base_workforce)) {
    scenario.base_workforce = value.base_workforce.filter((item): item is string => typeof item === "string");
  }
  if (value.dorm_occupant_count === null) {
    scenario.dorm_occupant_count = null;
  } else {
    const dormOccupants = asFiniteNumber(value.dorm_occupant_count);
    if (dormOccupants !== undefined) scenario.dorm_occupant_count = dormOccupants;
  }
  if (value.elite_facility_count === null) {
    scenario.elite_facility_count = null;
  } else {
    const eliteFacilities = asFiniteNumber(value.elite_facility_count);
    if (eliteFacilities !== undefined) scenario.elite_facility_count = eliteFacilities;
  }
  if (value.sui_facility_count === null) {
    scenario.sui_facility_count = null;
  } else {
    const suiFacilities = asFiniteNumber(value.sui_facility_count);
    if (suiFacilities !== undefined) scenario.sui_facility_count = suiFacilities;
  }
  if (isObjectRecord(value.initial_global)) {
    const initialGlobal: Record<string, number> = {};
    for (const [k, v] of Object.entries(value.initial_global)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        initialGlobal[k] = v;
      }
    }
    scenario.initial_global = initialGlobal;
  }
  return scenario;
}

function projectBlueprint(value: ContractBaseBlueprint): ContractBaseBlueprint {
  const droneCap = asFiniteNumber(value.drone_cap);
  const template = asString(value.template);
  const scenario = projectBlueprintScenario(value.scenario);
  return {
    ...(droneCap !== undefined ? { drone_cap: droneCap } : {}),
    rooms: Array.isArray(value.rooms)
      ? value.rooms.filter(isObjectRecord).map((room): ContractRoomBlueprint => {
          const facility = asFacilityKind(room.kind);
          if (!facility || typeof room.id !== "string") throw new PublicApiError("AIC-PLAN-3004");
          const dormAmbience = asFiniteNumber(room.dorm_ambience_level);
          const dormBeds = asFiniteNumber(room.dorm_beds);
          const product = projectRoomProduct(room.product);
          return {
            ...(dormAmbience !== undefined ? { dorm_ambience_level: dormAmbience } : room.dorm_ambience_level === null ? { dorm_ambience_level: null } : {}),
            ...(dormBeds !== undefined ? { dorm_beds: dormBeds } : room.dorm_beds === null ? { dorm_beds: null } : {}),
            id: room.id,
            kind: facility,
            level: asFiniteNumber(room.level) ?? 1,
            ...(product !== undefined ? { product } : room.product === null ? { product: null } : {}),
          };
        })
      : [],
    ...(scenario !== undefined ? { scenario } : {}),
    ...(template !== undefined ? { template } : value.template === null ? { template: null } : {}),
  };
}

function projectExportRoomInput(room: unknown): ContractScheduleExportRoomInput | null {
  if (!isObjectRecord(room) || typeof room.room_id !== "string") return null;
  const autofill = asBoolean(room.autofill);
  const autofillSlots = Array.isArray(room.autofill_slots)
    ? room.autofill_slots.filter((index): index is number => typeof index === "number" && Number.isInteger(index) && index >= 0)
    : undefined;
  const candidates = asStringArray(room.candidates);
  const facility = asFacilityKind(room.facility);
  const level = asFiniteNumber(room.level);
  const maaGroupName = asString(room.maa_group_name);
  const manualSkillPct = asFiniteNumber(room.manual_skill_efficiency_pct);
  const product = projectRoomProduct(room.product);
  const skip = asBoolean(room.skip);
  const slots = Array.isArray(room.slots)
    ? room.slots.map(projectShiftSlot).filter((item): item is ContractShiftSlotAssignment => item !== null)
    : undefined;
  const useGroups = asBoolean(room.use_groups);
  return {
    ...(autofill !== undefined ? { autofill } : room.autofill === null ? { autofill: null } : {}),
    ...(autofillSlots !== undefined ? { autofill_slots: autofillSlots } : {}),
    ...(candidates !== undefined ? { candidates } : {}),
    ...(facility !== undefined ? { facility } : room.facility === null ? { facility: null } : {}),
    ...(level !== undefined ? { level } : room.level === null ? { level: null } : {}),
    ...(maaGroupName !== undefined ? { maa_group_name: maaGroupName } : room.maa_group_name === null ? { maa_group_name: null } : {}),
    ...(manualSkillPct !== undefined ? { manual_skill_efficiency_pct: manualSkillPct } : room.manual_skill_efficiency_pct === null ? { manual_skill_efficiency_pct: null } : {}),
    ...(product !== undefined ? { product } : room.product === null ? { product: null } : {}),
    room_id: room.room_id,
    ...(skip !== undefined ? { skip } : {}),
    ...(slots !== undefined ? { slots } : {}),
    ...(useGroups !== undefined ? { use_groups: useGroups } : room.use_groups === null ? { use_groups: null } : {}),
  };
}

function projectExportShiftInput(shift: unknown): ContractScheduleExportShiftInput | null {
  if (!isObjectRecord(shift)) return null;
  const durationHours = asFiniteNumber(shift.duration_hours);
  if (durationHours === undefined || durationHours <= 0) return null;
  const droneTargetRoomId = asString(shift.drone_target_room_id);
  const emptyRecycle = asBoolean(shift.empty_recycle);
  const fiammettaTarget = asString(shift.fiammetta_target);
  const maaGroups = projectMaaGroups(shift.maa_groups);
  const name = asString(shift.name);
  const periods = projectSchedulePeriodsLenient(shift.periods);
  const rooms = Array.isArray(shift.rooms)
    ? shift.rooms.map(projectExportRoomInput).filter((item): item is ContractScheduleExportRoomInput => item !== null)
    : undefined;
  const trainingAssist = asString(shift.training_assist);
  return {
    ...(droneTargetRoomId !== undefined ? { drone_target_room_id: droneTargetRoomId } : shift.drone_target_room_id === null ? { drone_target_room_id: null } : {}),
    duration_hours: durationHours,
    ...(emptyRecycle !== undefined ? { empty_recycle: emptyRecycle } : {}),
    ...(fiammettaTarget !== undefined ? { fiammetta_target: fiammettaTarget } : shift.fiammetta_target === null ? { fiammetta_target: null } : {}),
    ...(maaGroups !== undefined ? { maa_groups: maaGroups } : {}),
    ...(name !== undefined ? { name } : shift.name === null ? { name: null } : {}),
    ...(periods !== undefined ? { periods } : {}),
    ...(rooms !== undefined ? { rooms } : {}),
    ...(trainingAssist !== undefined ? { training_assist: trainingAssist } : shift.training_assist === null ? { training_assist: null } : {}),
  };
}

function projectContractMaaOperatorEntry(entry: unknown): ContractMaaOperatorEntry | null | undefined {
  if (entry === null) return null;
  if (typeof entry === "string") return entry;
  if (isObjectRecord(entry) && typeof entry.name === "string" && entry.name.trim().length > 0) {
    if (entry.skill === undefined) return { name: entry.name };
    if (entry.skill === null) return { name: entry.name, skill: null };
    if (typeof entry.skill === "number" && Number.isInteger(entry.skill) && entry.skill >= 0 && entry.skill <= 255) {
      return { name: entry.name, skill: entry.skill };
    }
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
  const autofill = asBoolean(slot.autofill);
  const autofillSlots = Array.isArray(slot.autofill_slots)
    ? slot.autofill_slots.filter((index): index is number => typeof index === "number" && Number.isInteger(index) && index >= 0)
    : undefined;
  const candidates = asStringArray(slot.candidates);
  const product = asString(slot.product);
  const skip = asBoolean(slot.skip);
  const sort = asBoolean(slot.sort);
  const useOperatorGroups = asBoolean(slot.use_operator_groups);
  return {
    ...(autofill !== undefined ? { autofill } : slot.autofill === null ? { autofill: null } : {}),
    ...(autofillSlots !== undefined ? { autofill_slots: autofillSlots } : {}),
    ...(candidates !== undefined ? { candidates } : {}),
    operators: projectContractMaaOperators(slot.operators),
    ...(product !== undefined ? { product } : slot.product === null ? { product: null } : {}),
    skip: Boolean(skip),
    sort: Boolean(sort),
    ...(useOperatorGroups !== undefined
      ? { use_operator_groups: useOperatorGroups }
      : slot.use_operator_groups === null ? { use_operator_groups: null } : {}),
  };
}

function projectContractMaaRecycleSlot(slot: unknown): ContractMaaRecycleSlot | null {
  if (!isObjectRecord(slot)) return null;
  const autofill = asBoolean(slot.autofill);
  const candidates = asStringArray(slot.candidates);
  const skip = asBoolean(slot.skip);
  const sort = asBoolean(slot.sort);
  const useOperatorGroups = asBoolean(slot.use_operator_groups);
  return {
    ...(autofill !== undefined ? { autofill } : slot.autofill === null ? { autofill: null } : {}),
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
  if (value === undefined) return undefined;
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

function projectContractMaaPlan(plan: unknown): ContractMaaPlan | null {
  if (!isObjectRecord(plan)) return null;
  const planDescription = asString(plan.description);
  const period = projectContractMaaPeriod(plan.period);
  const duration = asFiniteNumber(plan.duration);
  const groups = projectMaaGroups(plan.groups);
  const drones = projectContractMaaDrones(plan.drones);
  return {
    Fiammetta: projectContractMaaFiammetta(plan.Fiammetta),
    ...(planDescription !== undefined ? { description: sanitizePublicMessageText(planDescription) } : plan.description === null ? { description: null } : {}),
    ...(drones !== undefined ? { drones } : {}),
    ...(duration !== undefined ? { duration } : plan.duration === null ? { duration: null } : {}),
    ...(groups !== undefined ? { groups } : {}),
    name: asString(plan.name) ?? "",
    ...(period !== undefined ? { period } : {}),
    rooms: projectContractMaaRooms(plan.rooms),
  };
}

function projectContractMaaSchedule(maa: ContractMaaSchedule): ContractMaaSchedule {
  const source: Record<string, unknown> = isObjectRecord(maa) ? (maa as unknown as Record<string, unknown>) : {};
  const author = asString(source.author);
  const buildingType = asFiniteNumber(source.buildingType);
  const description = asString(source.description);
  const id = asFiniteNumber(source.id);
  const planTimes = asString(source.planTimes) ?? (asFiniteNumber(source.planTimes) !== undefined ? String(source.planTimes) : undefined);
  const title = asString(source.title);
  const plans = Array.isArray(source.plans)
    ? source.plans.map(projectContractMaaPlan).filter((item): item is ContractMaaPlan => item !== null)
    : [];
  return {
    ...(author !== undefined ? { author } : source.author === null ? { author: null } : {}),
    ...(buildingType !== undefined ? { buildingType } : source.buildingType === null ? { buildingType: null } : {}),
    ...(description !== undefined ? { description: sanitizePublicMessageText(description) } : source.description === null ? { description: null } : {}),
    ...(id !== undefined ? { id } : source.id === null ? { id: null } : {}),
    ...(planTimes !== undefined ? { planTimes } : source.planTimes === null ? { planTimes: null } : {}),
    ...(title !== undefined ? { title } : source.title === null ? { title: null } : {}),
    plans,
  };
}

function projectImportRoomBaseline(value: unknown): ContractScheduleImportRoomBaseline | null {
  if (!isObjectRecord(value) || typeof value.room_id !== "string") return null;
  const autofill = asBoolean(value.autofill);
  const autofillSlots = Array.isArray(value.autofill_slots)
    ? value.autofill_slots.filter((index): index is number => typeof index === "number" && Number.isInteger(index) && index >= 0)
    : undefined;
  const candidates = asStringArray(value.candidates);
  const locked = asBoolean(value.locked);
  const maaGroupName = asString(value.maa_group_name);
  const operators = Array.isArray(value.operators)
    ? value.operators.map((op) => (typeof op === "string" ? op : null))
    : undefined;
  const product = projectRoomProduct(value.product);
  const skillIndexes = Array.isArray(value.skill_indexes)
    ? value.skill_indexes.map((item) => (typeof item === "number" && Number.isInteger(item) ? item : null))
    : undefined;
  const skip = asBoolean(value.skip);
  const useGroups = asBoolean(value.use_groups);
  return {
    ...(autofill !== undefined ? { autofill } : value.autofill === null ? { autofill: null } : {}),
    ...(autofillSlots !== undefined ? { autofill_slots: autofillSlots } : {}),
    ...(candidates !== undefined ? { candidates } : {}),
    ...(locked !== undefined ? { locked } : {}),
    ...(maaGroupName !== undefined ? { maa_group_name: maaGroupName } : value.maa_group_name === null ? { maa_group_name: null } : {}),
    ...(operators !== undefined ? { operators } : {}),
    ...(product !== undefined ? { product } : value.product === null ? { product: null } : {}),
    room_id: value.room_id,
    ...(skillIndexes !== undefined ? { skill_indexes: skillIndexes } : {}),
    ...(skip !== undefined ? { skip } : {}),
    ...(useGroups !== undefined ? { use_groups: useGroups } : value.use_groups === null ? { use_groups: null } : {}),
  };
}

function projectImportShiftBaseline(value: unknown): ContractScheduleImportShiftBaseline | null {
  if (!isObjectRecord(value)) return null;
  const durationHours = asFiniteNumber(value.duration_hours);
  if (durationHours === undefined || durationHours <= 0) return null;
  const droneTargetRoomId = asString(value.drone_target_room_id);
  const emptyRecycle = asBoolean(value.empty_recycle);
  const fiammettaTarget = asString(value.fiammetta_target);
  const maaGroups = projectMaaGroups(value.maa_groups);
  const name = asString(value.name);
  const periods = projectSchedulePeriodsLenient(value.periods);
  const trainingAssist = asString(value.training_assist);
  return {
    ...(droneTargetRoomId !== undefined ? { drone_target_room_id: droneTargetRoomId } : value.drone_target_room_id === null ? { drone_target_room_id: null } : {}),
    duration_hours: durationHours,
    ...(emptyRecycle !== undefined ? { empty_recycle: emptyRecycle } : {}),
    ...(fiammettaTarget !== undefined ? { fiammetta_target: fiammettaTarget } : value.fiammetta_target === null ? { fiammetta_target: null } : {}),
    ...(maaGroups !== undefined ? { maa_groups: maaGroups } : {}),
    ...(name !== undefined ? { name } : value.name === null ? { name: null } : {}),
    ...(periods !== undefined ? { periods } : {}),
    ...(trainingAssist !== undefined ? { training_assist: trainingAssist } : value.training_assist === null ? { training_assist: null } : {}),
  };
}

function projectImportContext(value: unknown): ContractScheduleImportContext | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isObjectRecord(value)) return undefined;
  const author = asString(value.author);
  const buildingType = asFiniteNumber(value.building_type);
  const description = asString(value.description);
  const id = asFiniteNumber(value.id);
  const planTimes = asString(value.plan_times);
  const plans = Array.isArray(value.plans)
    ? value.plans.map(projectContractMaaPlan).filter((item): item is ContractMaaPlan => item !== null)
    : undefined;
  const shiftBaselines = Array.isArray(value.shift_baselines)
    ? value.shift_baselines.map(projectImportShiftBaseline).filter((item): item is ContractScheduleImportShiftBaseline => item !== null)
    : undefined;
  const shiftRoomBaselines = Array.isArray(value.shift_room_baselines)
    ? value.shift_room_baselines.map((shiftList) =>
        Array.isArray(shiftList)
          ? shiftList.map(projectImportRoomBaseline).filter((item): item is ContractScheduleImportRoomBaseline => item !== null)
          : [],
      )
    : undefined;
  const sourceIndexes = Array.isArray(value.source_indexes)
    ? value.source_indexes.map((idx) => (typeof idx === "number" && Number.isInteger(idx) ? idx : null))
    : undefined;
  const title = asString(value.title);
  return {
    ...(author !== undefined ? { author: sanitizePublicMessageText(author) } : value.author === null ? { author: null } : {}),
    ...(buildingType !== undefined ? { building_type: buildingType } : value.building_type === null ? { building_type: null } : {}),
    ...(description !== undefined ? { description: sanitizePublicMessageText(description) } : value.description === null ? { description: null } : {}),
    ...(id !== undefined ? { id } : value.id === null ? { id: null } : {}),
    ...(planTimes !== undefined ? { plan_times: planTimes } : value.plan_times === null ? { plan_times: null } : {}),
    ...(plans !== undefined ? { plans } : {}),
    ...(shiftBaselines !== undefined ? { shift_baselines: shiftBaselines } : {}),
    ...(shiftRoomBaselines !== undefined ? { shift_room_baselines: shiftRoomBaselines } : {}),
    ...(sourceIndexes !== undefined ? { source_indexes: sourceIndexes } : {}),
    ...(title !== undefined ? { title: sanitizePublicMessageText(title) } : value.title === null ? { title: null } : {}),
  };
}

function projectScheduleDraft(value: ContractScheduleDraft): ContractScheduleDraft {
  const externalNames = asStringArray(value.external_operator_names);
  const startTime = asString(value.start_time);
  return {
    ...(externalNames !== undefined ? { external_operator_names: externalNames } : {}),
    schedule_mode: value.schedule_mode === "period" ? "period" : "sequential",
    shifts: Array.isArray(value.shifts)
      ? value.shifts.map(projectExportShiftInput).filter((item): item is ContractScheduleExportShiftInput => item !== null)
      : [],
    ...(startTime !== undefined ? { start_time: startTime } : value.start_time === null ? { start_time: null } : {}),
  };
}

function projectMowerScalarMap(value: unknown): Record<string, ContractMowerConfigScalar> | undefined {
  if (!isObjectRecord(value)) return undefined;
  const entries = Object.entries(value).filter(
    ([, item]) => typeof item === "boolean" || typeof item === "number" || typeof item === "string",
  ) as Array<[string, ContractMowerConfigScalar]>;
  return Object.fromEntries(entries);
}

function projectMowerFacilityMap(value: unknown): Record<string, ContractMowerFacility | null> {
  if (!isObjectRecord(value)) return {};
  const result: Record<string, ContractMowerFacility | null> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null) {
      result[key] = null;
      continue;
    }
    if (!isObjectRecord(item)) continue;
    const name = asString(item.name);
    const product = asString(item.product);
    const plans = Array.isArray(item.plans)
      ? item.plans.filter(isObjectRecord).map((entry): ContractMowerPlanEntry => {
          const group = asString(entry.group);
          const replacement = asStringArray(entry.replacement);
          return {
            agent: asString(entry.agent) ?? "",
            ...(group !== undefined ? { group } : entry.group === null ? { group: null } : {}),
            ...(replacement !== undefined ? { replacement } : {}),
          };
        })
      : undefined;
    result[key] = {
      ...(name !== undefined ? { name } : item.name === null ? { name: null } : {}),
      ...(plans !== undefined ? { plans } : {}),
      ...(product !== undefined ? { product } : item.product === null ? { product: null } : {}),
    };
  }
  return result;
}

function projectMowerDocument(doc: ContractMowerPlanDocument): ContractMowerPlanDocument {
  const confSource: Record<string, unknown> = isObjectRecord(doc.conf) ? (doc.conf as unknown as Record<string, unknown>) : {};
  const conf: ContractMowerConf = {
    exhaust_require: asString(confSource.exhaust_require) ?? "",
    ling_xi: asFiniteNumber(confSource.ling_xi) ?? 1,
    ope_resting_priority: asString(confSource.ope_resting_priority) ?? "",
    refresh_drained: asString(confSource.refresh_drained) ?? "",
    refresh_trading: asString(confSource.refresh_trading) ?? "",
    rest_in_full: asString(confSource.rest_in_full) ?? "",
    resting_priority: asString(confSource.resting_priority) ?? "",
    workaholic: asString(confSource.workaholic) ?? "",
  };
  const backupPlans = Array.isArray(doc.backup_plans)
    ? doc.backup_plans.filter(isObjectRecord).map((bp): ContractMowerBackupPlan => {
        const confMap = projectMowerScalarMap(bp.conf);
        const planMap = isObjectRecord(bp.plan) ? projectMowerFacilityMap(bp.plan) : undefined;
        const taskMap = projectStringArrayRecord(bp.task as Record<string, string[]> | undefined);
        const triggerMap = projectMowerScalarMap(bp.trigger);
        return {
          ...(confMap !== undefined ? { conf: confMap } : {}),
          name: asString(bp.name) ?? "",
          ...(planMap !== undefined ? { plan: planMap } : {}),
          ...(isObjectRecord(bp.task) ? { task: taskMap } : {}),
          ...(triggerMap !== undefined ? { trigger: triggerMap } : {}),
          trigger_timing: asString(bp.trigger_timing) ?? "",
        };
      })
    : undefined;
  const defaultRoom = asString(doc.default);
  return {
    ...(backupPlans !== undefined ? { backup_plans: backupPlans } : {}),
    conf,
    ...(defaultRoom !== undefined ? { default: defaultRoom } : {}),
    plan1: projectMowerFacilityMap(doc.plan1),
  };
}

export function toPublicScheduleImportData(response: ScheduleImportResponse): ScheduleImportResponse {
  const importContext = projectImportContext(response.import_context);
  const lossyNotes = asStringArray(response.lossy_notes)?.map(sanitizePublicMessageText);
  return {
    detected_format: response.detected_format === "mower" ? "mower" : "maa",
    ...(importContext !== undefined ? { import_context: importContext } : {}),
    layout: projectBlueprint(response.layout),
    ...(lossyNotes !== undefined ? { lossy_notes: lossyNotes } : {}),
    schedule: projectScheduleDraft(response.schedule),
  };
}

export function toPublicScheduleExportData(response: ScheduleExportResponse): ScheduleExportResponse {
  const lossyNotes = asStringArray(response.lossy_notes)?.map(sanitizePublicMessageText);
  const maaDoc = isObjectRecord(response.maa_document)
    ? projectContractMaaSchedule(response.maa_document as unknown as ContractMaaSchedule)
    : undefined;
  const maaByCycle = Array.isArray(response.maa_documents_by_cycle)
    ? response.maa_documents_by_cycle
      .filter(isObjectRecord)
      .map((doc) => projectContractMaaSchedule(doc as unknown as ContractMaaSchedule))
    : undefined;
  const mowerDoc = isObjectRecord(response.mower_document)
    ? projectMowerDocument(response.mower_document as unknown as ContractMowerPlanDocument)
    : undefined;
  return {
    ...(lossyNotes !== undefined ? { lossy_notes: lossyNotes } : {}),
    ...(maaDoc !== undefined ? { maa_document: maaDoc } : response.maa_document === null ? { maa_document: null } : {}),
    ...(maaByCycle !== undefined ? { maa_documents_by_cycle: maaByCycle } : {}),
    ...(mowerDoc !== undefined ? { mower_document: mowerDoc } : response.mower_document === null ? { mower_document: null } : {}),
    target_format: response.target_format === "mower" ? "mower" : "maa",
  };
}
