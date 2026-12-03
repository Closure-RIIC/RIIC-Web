import type {
  BaseBlueprint,
  MaaJson,
  MaaOperatorSlot,
  MaaPlan,
  MaaRoom,
  PlanApiResponse,
  PublicPlanData,
  RoomEfficiency,
  RotationJson,
  RotationProfile,
  RotationRoomLine,
  RotationShift,
  Severity,
  UserProfile,
  UserProfileAction,
  UserProfileComboSnapshot,
  UserProfileDomainMetric,
  UserProfileRotationSnapshot,
  UserProfileSummary,
} from "@riic/arknights-domain/types";
import type {
  ContractAutoRoomSummary,
  ContractAutoRotationMetadata,
  ContractDailyTotals,
  ContractFacilityKind,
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
  ManualOutputKind,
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
  SolverJsonValue,
} from "@riic/contracts/solver-http";
import { hasValidMaaShape, sanitizeMaaJson } from "@riic/arknights-domain/maa-safety";
import {
  DEFAULT_ROTATION_PROFILE,
  decodeRotationKey,
  isRotationProfile,
  rotationDurations,
} from "@riic/arknights-domain/rotation-settings";
import { isDebugToolsEnabled, PublicApiError } from "./api-contract.ts";
import {
  isValidAutoRotationShape,
  isValidRotationAutoContract,
  isValidRotationTimingOutput,
  normalizeRotationResult,
  rotationFallbackProfile,
} from "@riic/arknights-domain/rotation-result";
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

function projectProfileSummary(value: unknown): UserProfileSummary {
  const source = isObjectRecord(value) ? value : {};
  const manufacturePoolReady = asFiniteNumber(source.manufacture_pool_ready);
  const manuPoolReady = asFiniteNumber(source.manu_pool_ready);
  return {
    owned: asFiniteNumber(source.owned) ?? 0,
    tier_up_owned: asFiniteNumber(source.tier_up_owned) ?? 0,
    trade_pool_ready: asFiniteNumber(source.trade_pool_ready) ?? 0,
    ...(manufacturePoolReady !== undefined ? { manufacture_pool_ready: manufacturePoolReady } : {}),
    ...(manuPoolReady !== undefined ? { manu_pool_ready: manuPoolReady } : {}),
  };
}

function projectComboSnapshot(value: unknown): UserProfileComboSnapshot {
  const source = isObjectRecord(value) ? value : {};
  const finalEfficiency = asFiniteNumber(source.final_efficiency);
  const mechanicEquivalent = asFiniteNumber(source.mechanic_equivalent_efficiency);
  const score = asFiniteNumber(source.score);
  const tradePct = asFiniteNumber(source.trade_pct);
  const goldPct = asFiniteNumber(source.gold_pct);
  return {
    operators: asStringArray(source.operators) ?? [],
    ...(finalEfficiency !== undefined ? { final_efficiency: finalEfficiency } : {}),
    ...(mechanicEquivalent !== undefined ? { mechanic_equivalent_efficiency: mechanicEquivalent } : {}),
    ...(score !== undefined ? { score: score } : {}),
    ...(tradePct !== undefined ? { trade_pct: tradePct } : {}),
    ...(goldPct !== undefined ? { gold_pct: goldPct } : {}),
  };
}

function projectProfileSeverity(value: unknown): Severity {
  return value === "ok" || value === "warn" || value === "critical" ? value : "ok";
}

function projectProfileDomains(value: unknown): UserProfileDomainMetric[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObjectRecord).map((domain): UserProfileDomainMetric => ({
    id: asString(domain.id) ?? "",
    label: safeDisplayName(domain.label, "效率指标", 120),
    current: projectComboSnapshot(domain.current),
    baseline: projectComboSnapshot(domain.baseline),
    gap_ratio: asFiniteNumber(domain.gap_ratio) ?? 0,
    severity: projectProfileSeverity(domain.severity),
  }));
}

function projectProfileRotationSnapshot(value: unknown): UserProfileRotationSnapshot {
  const source = isObjectRecord(value) ? value : {};
  const dailyTradeEfficiency = asFiniteNumber(source.daily_trade_efficiency);
  const dailyManufactureEfficiency = asFiniteNumber(source.daily_manufacture_efficiency);
  const dailyPowerEfficiency = asFiniteNumber(source.daily_power_efficiency);
  const dailyTrade = asFiniteNumber(source.daily_trade);
  const dailyManu = asFiniteNumber(source.daily_manu);
  const dailyPower = asFiniteNumber(source.daily_power);
  return {
    ...(dailyTradeEfficiency !== undefined ? { daily_trade_efficiency: dailyTradeEfficiency } : {}),
    ...(dailyManufactureEfficiency !== undefined ? { daily_manufacture_efficiency: dailyManufactureEfficiency } : {}),
    ...(dailyPowerEfficiency !== undefined ? { daily_power_efficiency: dailyPowerEfficiency } : {}),
    ...(dailyTrade !== undefined ? { daily_trade: dailyTrade } : {}),
    ...(dailyManu !== undefined ? { daily_manu: dailyManu } : {}),
    ...(dailyPower !== undefined ? { daily_power: dailyPower } : {}),
  };
}

function projectProfileActions(value: unknown): UserProfileAction[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObjectRecord).map((action): UserProfileAction => {
    const currentElite = asFiniteNumber(action.current_elite);
    const tierUpRequirement = asString(action.tier_up_requirement);
    return {
      priority: asString(action.priority) ?? "",
      kind: asString(action.kind) ?? "",
      operator: asString(action.operator) ?? "",
      domain_id: asString(action.domain_id) ?? "",
      message: asString(action.message) ?? "",
      ...(currentElite !== undefined ? { current_elite: currentElite } : {}),
      ...(tierUpRequirement !== undefined ? { tier_up_requirement: tierUpRequirement } : {}),
    };
  });
}

function sanitizeProfile(
  profile: UserProfile,
  layoutLabel: string,
  sourceName: string,
  normalizedRotationProfile?: UserProfile["rotation_profile"],
): UserProfile {
  const source: Record<string, unknown> = isObjectRecord(profile) ? (profile as unknown as Record<string, unknown>) : {};
  const rotationProfile = normalizedRotationProfile
    ?? (isRotationProfile(source.rotation_profile) ? source.rotation_profile : undefined);
  return {
    schema_version: asFiniteNumber(source.schema_version) ?? 4,
    ...(rotationProfile ? { rotation_profile: rotationProfile } : {}),
    layout_label: safeDisplayName(layoutLabel, "当前布局"),
    operbox_label: safeDisplayName(sourceName, "已导入的干员数据"),
    baseline_label: "产品推荐基准",
    summary: projectProfileSummary(source.summary),
    domains: projectProfileDomains(source.domains),
    rotation: projectProfileRotationSnapshot(source.rotation),
    baseline_rotation: projectProfileRotationSnapshot(source.baseline_rotation),
    actions: projectProfileActions(source.actions),
    flags: asStringArray(source.flags) ?? [],
    narration_hints: asStringArray(source.narration_hints) ?? [],
  };
}

function publicDebugCommandLabel(command: string | undefined): string {
  if (
    typeof command === "string"
    && (command.includes("http-serve") || command.includes("http-solver") || command.includes("/v1/"))
  ) {
    return command.includes("/v1/jobs") ? "infra-cli http-serve POST /v1/jobs" : "infra-cli http-serve POST /v1/solve";
  }
  return "infra-cli serve";
}

function projectPublicMaaOperatorEntry(entry: unknown): string | MaaOperatorSlot | null | undefined {
  if (entry === null) return null;
  if (typeof entry === "string") return entry;
  if (!isObjectRecord(entry)) return undefined;
  const name = asString(entry.name);
  if (name === undefined || name.trim().length === 0) return undefined;
  if (entry.skill === undefined || entry.skill === null) return { name };
  if (typeof entry.skill !== "number" || !Number.isInteger(entry.skill) || entry.skill < 0 || entry.skill > 255) {
    return undefined;
  }
  return { name, skill: entry.skill };
}

type PublicMaaRoom = MaaRoom & { autofill_slots?: number[] };

function projectPublicMaaRoom(room: unknown): PublicMaaRoom | null {
  if (!isObjectRecord(room)) return null;
  const operators: Array<string | MaaOperatorSlot | null> = Array.isArray(room.operators)
    ? room.operators
      .map(projectPublicMaaOperatorEntry)
      .filter((entry): entry is string | MaaOperatorSlot | null => entry !== undefined)
    : [];
  const product = asString(room.product);
  const skip = asBoolean(room.skip);
  const sort = asBoolean(room.sort);
  const autofill = asBoolean(room.autofill);
  const autofillSlots = Array.isArray(room.autofill_slots)
    ? room.autofill_slots.filter((index): index is number => typeof index === "number" && Number.isInteger(index) && index >= 0)
    : undefined;
  const candidates = asStringArray(room.candidates);
  const useOperatorGroups = asBoolean(room.use_operator_groups);
  return {
    operators,
    ...(product !== undefined ? { product } : {}),
    ...(skip !== undefined ? { skip } : {}),
    ...(sort !== undefined ? { sort } : {}),
    ...(autofill !== undefined ? { autofill } : {}),
    ...(autofillSlots !== undefined ? { autofill_slots: autofillSlots } : {}),
    ...(candidates !== undefined ? { candidates } : {}),
    ...(useOperatorGroups !== undefined ? { use_operator_groups: useOperatorGroups } : {}),
  };
}

function projectPublicMaaRooms(rooms: unknown): MaaPlan["rooms"] {
  if (!isObjectRecord(rooms)) return {};
  const mapStandard = (value: unknown): MaaRoom[] | undefined => (
    Array.isArray(value)
      ? value.map(projectPublicMaaRoom).filter((item): item is MaaRoom => item !== null)
      : undefined
  );
  const trading = mapStandard(rooms.trading);
  const manufacture = mapStandard(rooms.manufacture);
  const power = mapStandard(rooms.power);
  const control = mapStandard(rooms.control);
  const dormitory = mapStandard(rooms.dormitory);
  const meeting = mapStandard(rooms.meeting);
  const hire = mapStandard(rooms.hire);
  const processing = mapStandard(rooms.processing);
  const recycle = mapStandard(rooms.recycle);
  const training = Array.isArray(rooms.training)
    ? rooms.training
      .filter(isObjectRecord)
      .map((slot) => {
        const operatorsA = asStringArray(slot.operatorsA);
        const operatorsB = asStringArray(slot.operatorsB);
        const skip = asBoolean(slot.skip);
        return {
          ...(operatorsA !== undefined ? { operatorsA } : {}),
          ...(operatorsB !== undefined ? { operatorsB } : {}),
          ...(skip !== undefined ? { skip } : {}),
        };
      })
    : undefined;
  return {
    ...(trading !== undefined ? { trading } : {}),
    ...(manufacture !== undefined ? { manufacture } : {}),
    ...(power !== undefined ? { power } : {}),
    ...(control !== undefined ? { control } : {}),
    ...(dormitory !== undefined ? { dormitory } : {}),
    ...(meeting !== undefined ? { meeting } : {}),
    ...(hire !== undefined ? { hire } : {}),
    ...(processing !== undefined ? { processing } : {}),
    ...(recycle !== undefined ? { recycle } : {}),
    ...(training !== undefined ? { training } : {}),
  };
}

function projectPublicMaaPlan(plan: unknown): MaaPlan | null {
  if (!isObjectRecord(plan)) return null;
  const description = asString(plan.description);
  const descriptionPost = asString(plan.description_post);
  const period = projectContractMaaPeriod(plan.period);
  const duration = asFiniteNumber(plan.duration);
  const groups = projectContractMaaGroups(plan.groups);
  const rawFiammetta = isObjectRecord(plan.Fiammetta) ? plan.Fiammetta : undefined;
  let fiammetta: MaaPlan["Fiammetta"] | undefined;
  if (rawFiammetta) {
    const targetStr = asString(rawFiammetta.target);
    const targetArr = asStringArray(rawFiammetta.target);
    const order = rawFiammetta.order === "pre" || rawFiammetta.order === "post" ? rawFiammetta.order : undefined;
    fiammetta = {
      enable: Boolean(rawFiammetta.enable),
      ...(targetStr !== undefined ? { target: targetStr } : targetArr !== undefined ? { target: targetArr } : {}),
      ...(order !== undefined ? { order } : {}),
    };
  }
  const rawDrones = isObjectRecord(plan.drones) ? plan.drones : undefined;
  let drones: MaaPlan["drones"] | undefined;
  if (
    rawDrones
    && (rawDrones.room === "trading" || rawDrones.room === "manufacture")
    && asFiniteNumber(rawDrones.index) !== undefined
    && (rawDrones.order === "pre" || rawDrones.order === "post")
  ) {
    const enable = asBoolean(rawDrones.enable);
    const rule = asString(rawDrones.rule);
    drones = {
      ...(enable !== undefined ? { enable } : {}),
      room: rawDrones.room,
      index: asFiniteNumber(rawDrones.index)!,
      ...(rule !== undefined ? { rule } : {}),
      order: rawDrones.order,
    };
  }
  return {
    name: asString(plan.name) ?? "",
    ...(description !== undefined ? { description } : {}),
    ...(descriptionPost !== undefined ? { description_post: descriptionPost } : {}),
    ...(period !== undefined ? { period } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(groups !== undefined ? { groups } : {}),
    rooms: projectPublicMaaRooms(plan.rooms),
    ...(fiammetta !== undefined ? { Fiammetta: fiammetta } : {}),
    ...(drones !== undefined ? { drones } : {}),
  };
}

function sanitizeMaa(maa: MaaJson, layoutLabel?: string, fallbackLayoutLabel = "当前布局"): MaaJson {
  const sanitized = sanitizeMaaJson(maa);
  const source: Record<string, unknown> = isObjectRecord(sanitized) ? (sanitized as unknown as Record<string, unknown>) : {};
  const author = asString(source.author);
  const buildingType = asFiniteNumber(source.buildingType);
  const id = asString(source.id) ?? asFiniteNumber(source.id);
  const description = asString(source.description);
  const planTimes = asString(source.planTimes) ?? asFiniteNumber(source.planTimes);
  const rawScheduleType = isObjectRecord(source.scheduleType) ? source.scheduleType : undefined;
  let scheduleType: MaaJson["scheduleType"] | undefined;
  if (rawScheduleType && asFiniteNumber(rawScheduleType.planTimes) !== undefined) {
    const trading = asFiniteNumber(rawScheduleType.trading);
    const manufacture = asFiniteNumber(rawScheduleType.manufacture);
    const power = asFiniteNumber(rawScheduleType.power);
    const dormitory = asFiniteNumber(rawScheduleType.dormitory);
    scheduleType = {
      planTimes: asFiniteNumber(rawScheduleType.planTimes)!,
      ...(trading !== undefined ? { trading } : {}),
      ...(manufacture !== undefined ? { manufacture } : {}),
      ...(power !== undefined ? { power } : {}),
      ...(dormitory !== undefined ? { dormitory } : {}),
    };
  }
  const MAA_TITLE_MAX_LENGTH = 80;
  const plans = Array.isArray(source.plans)
    ? source.plans.map(projectPublicMaaPlan).filter((plan): plan is MaaPlan => plan !== null)
    : [];
  const title = layoutLabel !== undefined
    ? safeDisplayName(
      `可露希尔基建终端 · ${safeDisplayName(layoutLabel, "当前布局", MAA_TITLE_MAX_LENGTH)}`,
      "可露希尔基建终端 · 当前布局",
      MAA_TITLE_MAX_LENGTH,
    )
    : safeDisplayName(
      source.title,
      `可露希尔基建终端 · ${safeDisplayName(fallbackLayoutLabel, "当前布局", MAA_TITLE_MAX_LENGTH)}`,
      MAA_TITLE_MAX_LENGTH,
    );
  const projected: MaaJson & { buildingType?: number } = {
    ...(author !== undefined ? { author } : {}),
    ...(buildingType !== undefined ? { buildingType } : {}),
    ...(id !== undefined ? { id } : {}),
    title,
    ...(description !== undefined ? { description } : {}),
    ...(planTimes !== undefined ? { planTimes } : {}),
    plans,
    ...(scheduleType !== undefined ? { scheduleType } : {}),
  };
  return projected;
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

const PUBLIC_ROOM_EFFICIENCY_FIELDS = [
  "final_efficiency",
  "total_efficiency",
  "order_multiplier",
  "base_efficiency",
  "equivalent_efficiency",
  "gold_equivalent_efficiency",
  "gold_output_multiplier",
  "global_efficiency",
  "trade_equivalent_efficiency",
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

const AUTO_ROOM_EFFICIENCY_NUMERIC_FIELDS = [
  "trade_base_efficiency",
  "trade_paper_efficiency",
  "trade_occupancy_efficiency",
  "trade_control_efficiency",
  "trade_total_efficiency",
  "trade_unit_output_multiplier",
  "trade_equivalent_skill_efficiency",
  "trade_equivalent_trade_efficiency",
  "trade_equivalent_gold_efficiency",
  "trade_combined_output_value",
  "trade_output_per_day",
  "trade_skill_efficiency",
  "trade_mechanic_equivalent_efficiency",
  "manufacture_base_efficiency",
  "manufacture_occupancy_efficiency",
  "manufacture_global_efficiency",
  "manufacture_skill_efficiency",
  "manufacture_total_efficiency",
  "manufacture_unit_output_per_day",
  "manufacture_output_per_day",
  "manufacture_storage_limit",
] as const;

function projectPublicRotationRoomLine(value: unknown): RotationRoomLine {
  const source = isObjectRecord(value) ? value : {};
  const line: RotationRoomLine = {
    room_id: asString(source.room_id) ?? "",
  };
  for (const field of PUBLIC_ROOM_EFFICIENCY_FIELDS) {
    const number = asFiniteNumber(source[field]);
    if (number !== undefined) line[field] = number;
  }
  return line;
}

function projectPublicRotationShift(value: unknown, fallbackIndex: number): RotationShift {
  const shift = isObjectRecord(value) ? value : {};
  const scores = isObjectRecord(shift.scores) ? shift.scores : {};
  const roomLines = Array.isArray(scores.room_lines) ? scores.room_lines : [];
  return {
    index: Number.isInteger(shift.index) && Number(shift.index) >= 0 ? Number(shift.index) : fallbackIndex,
    duration_hours: asFiniteNumber(shift.duration_hours) ?? 0,
    active_teams: asStringArray(shift.active_teams) ?? [],
    resting_team: asString(shift.resting_team) ?? "",
    scores: {
      trade_score: asFiniteNumber(scores.trade_score) ?? 0,
      manu_prod_sum: asFiniteNumber(scores.manu_prod_sum) ?? 0,
      power_charge_sum: asFiniteNumber(scores.power_charge_sum) ?? 0,
      room_lines: roomLines.map(projectPublicRotationRoomLine),
    },
    weighted_trade: asFiniteNumber(shift.weighted_trade) ?? 0,
    weighted_manu: asFiniteNumber(shift.weighted_manu) ?? 0,
    weighted_power: asFiniteNumber(shift.weighted_power) ?? 0,
  };
}

function projectAutoAssignedOperator(entry: unknown): SolverJsonValue | undefined {
  if (typeof entry === "string") return entry;
  if (!isObjectRecord(entry)) return undefined;
  const name = asString(entry.name);
  if (name === undefined) return undefined;
  const elite = asFiniteNumber(entry.elite);
  const level = asFiniteNumber(entry.level);
  const rarity = asFiniteNumber(entry.rarity);
  const workMood = asFiniteNumber(entry.work_mood);
  return {
    name,
    ...(elite !== undefined ? { elite } : {}),
    ...(level !== undefined ? { level } : {}),
    ...(rarity !== undefined ? { rarity } : {}),
    ...(workMood !== undefined ? { work_mood: workMood } : {}),
  };
}

function projectAutoRoomEfficiencySnapshot(value: unknown): SolverJsonValue | null {
  if (value === null) return null;
  if (!isObjectRecord(value)) return null;
  const result: Record<string, SolverJsonValue> = {};
  for (const field of AUTO_ROOM_EFFICIENCY_NUMERIC_FIELDS) {
    const number = asFiniteNumber(value[field]);
    if (number !== undefined) result[field] = number;
  }
  const tradeRuleId = asString(value.trade_rule_id);
  if (tradeRuleId !== undefined) result.trade_rule_id = tradeRuleId;
  return result;
}

function projectAutoRecycleEfficiency(value: unknown): SolverJsonValue | null {
  if (value === null || !isObjectRecord(value)) return null;
  return {
    operator_count: asFiniteNumber(value.operator_count) ?? 0,
    base_efficiency: asFiniteNumber(value.base_efficiency) ?? 0,
    operator_efficiency: asFiniteNumber(value.operator_efficiency) ?? 0,
    total_efficiency: asFiniteNumber(value.total_efficiency) ?? 0,
  };
}

function projectAutoControlEffects(value: unknown): SolverJsonValue | null {
  if (value === null || !isObjectRecord(value)) return null;
  return {
    trade_bonus_pct: asFiniteNumber(value.trade_bonus_pct) ?? 0,
    manufacture_gold_bonus_pct: asFiniteNumber(value.manufacture_gold_bonus_pct) ?? 0,
    manufacture_battle_record_bonus_pct: asFiniteNumber(value.manufacture_battle_record_bonus_pct) ?? 0,
    manufacture_originium_bonus_pct: asFiniteNumber(value.manufacture_originium_bonus_pct) ?? 0,
    office_speed_bonus_pct: asFiniteNumber(value.office_speed_bonus_pct) ?? 0,
    meeting_speed_bonus_pct: asFiniteNumber(value.meeting_speed_bonus_pct) ?? 0,
  };
}

function projectAutoRoomState(value: unknown): SolverJsonValue {
  if (value === null || value === undefined || !isObjectRecord(value)) return null;
  const operators = Array.isArray(value.operators)
    ? value.operators.map(projectAutoAssignedOperator).filter((item): item is SolverJsonValue => item !== undefined)
    : [];
  const efficiency = value.efficiency !== undefined ? projectAutoRoomEfficiencySnapshot(value.efficiency) : undefined;
  const powerCharge = value.power_charge_efficiency === null
    ? null
    : asFiniteNumber(value.power_charge_efficiency);
  const supportBonus = value.support_speed_bonus_pct === null
    ? null
    : asFiniteNumber(value.support_speed_bonus_pct);
  const recycleEfficiency = value.recycle_efficiency !== undefined
    ? projectAutoRecycleEfficiency(value.recycle_efficiency)
    : undefined;
  const controlEffects = value.control_effects !== undefined
    ? projectAutoControlEffects(value.control_effects)
    : undefined;
  const evaluationHours = asFiniteNumber(value.evaluation_hours);
  const firstRedFace = value.first_red_face === null ? null : asString(value.first_red_face);
  const missingSeats = asFiniteNumber(value.missing_seats);
  const complete = asBoolean(value.complete);
  return {
    operators,
    ...(efficiency !== undefined ? { efficiency } : {}),
    ...(powerCharge !== undefined ? { power_charge_efficiency: powerCharge } : {}),
    ...(supportBonus !== undefined ? { support_speed_bonus_pct: supportBonus } : {}),
    ...(recycleEfficiency !== undefined ? { recycle_efficiency: recycleEfficiency } : {}),
    ...(controlEffects !== undefined ? { control_effects: controlEffects } : {}),
    ...(evaluationHours !== undefined ? { evaluation_hours: evaluationHours } : {}),
    ...(firstRedFace !== undefined ? { first_red_face: firstRedFace } : {}),
    ...(missingSeats !== undefined ? { missing_seats: missingSeats } : {}),
    ...(complete !== undefined ? { complete } : {}),
  };
}

function projectAutoSlotFill(slot: unknown): SolverJsonValue | null {
  if (!isObjectRecord(slot)) return null;
  const kind = asString(slot.kind);
  const elite = asFiniteNumber(slot.elite);
  const facility = asFacilityKind(slot.facility);
  const roomId = slot.room_id === null ? null : asString(slot.room_id);
  if (kind === "fixed") {
    const operator = asString(slot.operator);
    if (operator === undefined || elite === undefined || !facility) return null;
    return { kind, operator, elite, facility, room_id: roomId ?? null };
  }
  if (kind === "pick_one") {
    const candidates = asStringArray(slot.candidates);
    if (!candidates || elite === undefined || !facility) return null;
    return { kind, candidates, elite, facility, room_id: roomId ?? null };
  }
  if (kind === "optional_fixed") {
    const operator = asString(slot.operator);
    if (operator === undefined || elite === undefined || !facility) return null;
    return { kind, operator, elite, facility };
  }
  return null;
}

function projectAutoAnchor(anchor: unknown): SolverJsonValue | null {
  if (!isObjectRecord(anchor)) return null;
  const systemId = asString(anchor.system_id);
  const operator = asString(anchor.operator);
  const elite = asFiniteNumber(anchor.elite);
  const facility = asFacilityKind(anchor.facility);
  if (systemId === undefined || operator === undefined || elite === undefined || !facility) return null;
  const roomId = anchor.room_id === null ? null : asString(anchor.room_id);
  const recipe = anchor.recipe === null ? null : asString(anchor.recipe);
  const tradeOrder = anchor.trade_order === null ? null : asString(anchor.trade_order);
  const workMood = asFiniteNumber(anchor.work_mood);
  const restFacility = asFacilityKind(anchor.rest_facility);
  let fillPolicy: SolverJsonValue = { kind: "plain" };
  if (isObjectRecord(anchor.fill_policy)) {
    const fpKind = asString(anchor.fill_policy.kind);
    if (fpKind === "trade_role") {
      const roleId = anchor.fill_policy.role_id === null ? null : asString(anchor.fill_policy.role_id);
      fillPolicy = { kind: "trade_role", role_id: roleId ?? null };
    } else if (fpKind === "manufacture_recipe") {
      fillPolicy = { kind: "manufacture_recipe" };
    }
  }
  return {
    system_id: systemId,
    operator,
    elite,
    facility,
    room_id: roomId ?? null,
    recipe: recipe ?? null,
    trade_order: tradeOrder ?? null,
    ...(workMood !== undefined ? { work_mood: workMood } : {}),
    ...(restFacility !== undefined ? { rest_facility: restFacility } : {}),
    fill_policy: fillPolicy,
  };
}

function projectAutoConstraint(constraint: unknown): SolverJsonValue | null {
  if (!isObjectRecord(constraint)) return null;
  const kind = asString(constraint.kind);
  if (kind === "forbid_same_room" || kind === "forbid_same_station") {
    const a = asString(constraint.a);
    const b = asString(constraint.b);
    if (a === undefined || b === undefined) return null;
    return { kind, a, b };
  }
  if (kind === "require_facility") {
    const facility = asFacilityKind(constraint.facility);
    if (!facility) return null;
    return { kind, facility };
  }
  return null;
}

function projectAutoAssignmentPlan(plan: unknown): SolverJsonValue | null {
  if (!isObjectRecord(plan)) return null;
  const mode = asString(plan.mode);
  const activated = Array.isArray(plan.activated)
    ? plan.activated
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const systemId = asString(item.system_id);
        const priority = asFiniteNumber(item.priority);
        const tier = asString(item.tier) ?? asFiniteNumber(item.tier);
        if (systemId === undefined || priority === undefined || tier === undefined) return null;
        const slots = Array.isArray(item.slots)
          ? item.slots.map(projectAutoSlotFill).filter((slot): slot is SolverJsonValue => slot !== null)
          : [];
        return { system_id: systemId, priority, tier, slots };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : [];
  const selectedRules = Array.isArray(plan.selected_rules)
    ? plan.selected_rules
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const ruleId = asString(item.rule_id);
        const alternativeId = asString(item.alternative_id);
        const priority = asFiniteNumber(item.priority);
        const operators = asStringArray(item.operators);
        if (ruleId === undefined || alternativeId === undefined || priority === undefined || !operators) return null;
        const conditionalPackId = asString(item.conditional_pack_id);
        return {
          rule_id: ruleId,
          alternative_id: alternativeId,
          ...(conditionalPackId !== undefined ? { conditional_pack_id: conditionalPackId } : {}),
          priority,
          operators,
        };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const anchors = Array.isArray(plan.anchors)
    ? plan.anchors.map(projectAutoAnchor).filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const producers = Array.isArray(plan.producers)
    ? plan.producers
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const systemId = asString(item.system_id);
        const operator = asString(item.operator);
        const elite = asFiniteNumber(item.elite);
        const facility = asFacilityKind(item.facility);
        if (systemId === undefined || operator === undefined || elite === undefined || !facility) return null;
        return { system_id: systemId, operator, elite, facility, optional: Boolean(item.optional) };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const constraints = Array.isArray(plan.constraints)
    ? plan.constraints.map(projectAutoConstraint).filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const excludedOperators = asStringArray(plan.excluded_operators);
  const controlExclusions = asStringArray(plan.control_exclusions);
  const degradations = Array.isArray(plan.degradations)
    ? plan.degradations
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const systemId = asString(item.system_id);
        const tierLabel = asString(item.tier_label);
        const priority = asFiniteNumber(item.priority);
        if (systemId === undefined || tierLabel === undefined || priority === undefined) return null;
        return {
          system_id: systemId,
          tier_label: tierLabel,
          priority,
          producers_present: asStringArray(item.producers_present) ?? [],
          producers_missing: asStringArray(item.producers_missing) ?? [],
        };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const shiftBinds = Array.isArray(plan.shift_binds)
    ? plan.shift_binds
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const operators = asStringArray(item.operators);
        const onShifts = asFiniteNumber(item.on_shifts);
        const offShifts = asFiniteNumber(item.off_shifts);
        if (!operators || onShifts === undefined || offShifts === undefined) return null;
        return { operators, on_shifts: onShifts, off_shifts: offShifts };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const activeDependencies = Array.isArray(plan.active_dependencies)
    ? plan.active_dependencies
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const consumers = asStringArray(item.consumers);
        const required = asStringArray(item.required);
        if (!consumers || !required) return null;
        return { consumers, required };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const resolvedProducerDependencies = Array.isArray(plan.resolved_producer_dependencies)
    ? plan.resolved_producer_dependencies
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const ruleId = asString(item.rule_id);
        const sourceBuffId = asString(item.source_buff_id);
        const producersList = asStringArray(item.producers);
        const consumersList = asStringArray(item.consumers);
        const targetFacility = asString(item.target_facility);
        const targetRooms = asStringArray(item.target_rooms);
        const relation = asString(item.relation);
        const onShifts = asFiniteNumber(item.on_shifts);
        const offShifts = asFiniteNumber(item.off_shifts);
        if (
          ruleId === undefined
          || sourceBuffId === undefined
          || !producersList
          || !consumersList
          || targetFacility === undefined
          || !targetRooms
          || relation === undefined
          || onShifts === undefined
          || offShifts === undefined
        ) return null;
        const effectiveContribution = asFiniteNumber(item.effective_contribution);
        return {
          rule_id: ruleId,
          source_buff_id: sourceBuffId,
          producers: producersList,
          consumers: consumersList,
          target_facility: targetFacility,
          target_rooms: targetRooms,
          relation,
          on_shifts: onShifts,
          off_shifts: offShifts,
          ...(effectiveContribution !== undefined ? { effective_contribution: effectiveContribution } : {}),
        };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const continuousRoles = Array.isArray(plan.continuous_roles)
    ? plan.continuous_roles
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const operator = asString(item.operator);
        const facility = asFacilityKind(item.facility);
        const roomId = asString(item.room_id);
        if (operator === undefined || !facility || roomId === undefined) return null;
        return { operator, facility, room_id: roomId };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const rotationReserves = Array.isArray(plan.rotation_reserves)
    ? plan.rotation_reserves
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const systemId = asString(item.system_id);
        const reserveId = asString(item.reserve_id);
        const roleId = asString(item.role_id);
        const facility = asFacilityKind(item.facility);
        const operators = asStringArray(item.operators);
        const eligibleRooms = asStringArray(item.eligible_rooms);
        const reusePolicy = asString(item.reuse_policy);
        if (
          systemId === undefined
          || reserveId === undefined
          || roleId === undefined
          || !facility
          || !operators
          || !eligibleRooms
          || reusePolicy === undefined
        ) return null;
        return {
          system_id: systemId,
          reserve_id: reserveId,
          role_id: roleId,
          facility,
          operators,
          eligible_rooms: eligibleRooms,
          reuse_policy: reusePolicy,
          require_pre_split_halves: Boolean(item.require_pre_split_halves),
        };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : undefined;
  const controlCandidateRequirements = Array.isArray(plan.control_candidate_requirements)
    ? plan.control_candidate_requirements
      .filter(isObjectRecord)
      .map((item): SolverJsonValue | null => {
        const candidates = asStringArray(item.candidates);
        const minCount = asFiniteNumber(item.min_count);
        if (!candidates || minCount === undefined) return null;
        return { candidates, min_count: minCount };
      })
      .filter((item): item is SolverJsonValue => item !== null)
    : undefined;

  return {
    ...(mode !== undefined ? { mode } : {}),
    activated,
    ...(selectedRules !== undefined ? { selected_rules: selectedRules } : {}),
    ...(anchors !== undefined ? { anchors } : {}),
    ...(producers !== undefined ? { producers } : {}),
    ...(constraints !== undefined ? { constraints } : {}),
    ...(excludedOperators !== undefined ? { excluded_operators: excludedOperators } : {}),
    ...(controlExclusions !== undefined ? { control_exclusions: controlExclusions } : {}),
    ...(degradations !== undefined ? { degradations } : {}),
    ...(shiftBinds !== undefined ? { shift_binds: shiftBinds } : {}),
    ...(activeDependencies !== undefined ? { active_dependencies: activeDependencies } : {}),
    ...(resolvedProducerDependencies !== undefined ? { resolved_producer_dependencies: resolvedProducerDependencies } : {}),
    ...(continuousRoles !== undefined ? { continuous_roles: continuousRoles } : {}),
    ...(rotationReserves !== undefined ? { rotation_reserves: rotationReserves } : {}),
    ...(controlCandidateRequirements !== undefined ? { control_candidate_requirements: controlCandidateRequirements } : {}),
  };
}

function projectAutoFiammetta(value: unknown): SolverJsonValue {
  if (value === null || value === undefined || !isObjectRecord(value)) return null;
  if (typeof value.enabled === "boolean") {
    const dormRoomId = value.dorm_room_id === null ? null : asString(value.dorm_room_id);
    return {
      enabled: value.enabled,
      available: Boolean(value.available),
      priority: asStringArray(value.priority) ?? [],
      targets: Array.isArray(value.targets)
        ? value.targets
          .filter(isObjectRecord)
          .map((item) => ({
            target: asString(item.target) ?? "",
            room_id: asString(item.room_id) ?? "",
            state: asString(item.state) ?? "",
          }))
        : [],
      dorm_room_id: dormRoomId ?? null,
      service_period_hours: asFiniteNumber(value.service_period_hours) ?? 0,
      recovery_per_hour: asFiniteNumber(value.recovery_per_hour) ?? 0,
      exchanges: Array.isArray(value.exchanges)
        ? value.exchanges
          .filter(isObjectRecord)
          .map((item) => ({
            target: asString(item.target) ?? "",
            at_hours: asFiniteNumber(item.at_hours) ?? 0,
            target_mood_before: asFiniteNumber(item.target_mood_before) ?? 0,
            target_mood_after: asFiniteNumber(item.target_mood_after) ?? 0,
            fiammetta_mood_before: asFiniteNumber(item.fiammetta_mood_before) ?? 0,
            fiammetta_mood_after: asFiniteNumber(item.fiammetta_mood_after) ?? 0,
            ready_after_hours: asFiniteNumber(item.ready_after_hours) ?? 0,
          }))
        : [],
    };
  }
  if (typeof value.enable === "boolean") {
    const order = asString(value.order);
    const target = asString(value.target);
    return {
      enable: value.enable,
      ...(order !== undefined ? { order } : {}),
      ...(target !== undefined ? { target } : {}),
    };
  }
  return null;
}

function projectAutoRotation(
  value: ContractAutoRotationMetadata | null | undefined,
): ContractAutoRotationMetadata | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isObjectRecord(value) || !isValidAutoRotationShape(value)) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const rawHours = value.timing.shift_hours;
  const shiftHours: [number, number] = [Number(rawHours[0]), Number(rawHours[1])];
  const constantDormSupport: [string, string[]][] = Array.isArray(value.constant_dorm_support)
    ? (value.constant_dorm_support as unknown[])
      .filter((entry): entry is [string, unknown[]] => Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1]))
      .map(([roomId, ops]) => [roomId, ops.filter((op): op is string => typeof op === "string")])
    : [];
  if (!Array.isArray(value.rooms)) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const rooms: ContractAutoRoomSummary[] = value.rooms.map((room): ContractAutoRoomSummary => {
    if (!isObjectRecord(room)) {
      throw new PublicApiError("AIC-PLAN-3004");
    }
    const roomId = asString(room.room_id);
    const facility = asFacilityKind(room.facility);
    if (roomId === undefined || !facility) {
      throw new PublicApiError("AIC-PLAN-3004");
    }
    return {
      room_id: roomId,
      facility,
      main: projectAutoRoomState(room.main),
      main_complete: room.main_complete === true,
      main_missing_seats: asFiniteNumber(room.main_missing_seats) ?? 0,
      backup: projectAutoRoomState(room.backup),
      backup_complete: room.backup_complete === true,
      backup_missing_seats: asFiniteNumber(room.backup_missing_seats) ?? 0,
    };
  });
  return {
    assignment_plans: Array.isArray(value.assignment_plans)
      ? value.assignment_plans.map(projectAutoAssignmentPlan).filter((plan): plan is SolverJsonValue => plan !== null)
      : [],
    complete: value.complete === true,
    constant_dorm_support: constantDormSupport,
    fiammetta: projectAutoFiammetta(value.fiammetta),
    maa_execution_complete: value.maa_execution_complete === true,
    mode: "auto_rotation",
    rooms,
    timing: { shift_hours: shiftHours },
  };
}

function projectPublicRotation(
  rotation: RotationJson & { daily_is_estimate?: boolean; maa_execution_complete?: boolean },
): RotationJson & { daily_is_estimate?: boolean; maa_execution_complete?: boolean } {
  const autoRotation = projectAutoRotation(rotation.auto_rotation);
  const rotationMode = rotation.rotation_mode === "auto_rotation" || rotation.rotation_mode === "timed"
    ? rotation.rotation_mode
    : undefined;
  const warnings = asStringArray(rotation.warnings);
  const dailyIsEstimate = asBoolean(rotation.daily_is_estimate);
  const maaExecutionComplete = asBoolean(rotation.maa_execution_complete);
  const rawDaily: Record<string, unknown> = isObjectRecord(rotation.daily)
    ? (rotation.daily as unknown as Record<string, unknown>)
    : {};
  const rawProd = isObjectRecord(rawDaily.production) ? rawDaily.production : undefined;
  const rawDroneProd = isObjectRecord(rawDaily.drone_production) ? rawDaily.drone_production : undefined;
  const eqGold = rawProd ? asFiniteNumber(rawProd.equivalent_gold) : undefined;
  const production = rawProd
    && asFiniteNumber(rawProd.lmd) !== undefined
    && asFiniteNumber(rawProd.pure_gold) !== undefined
    && asFiniteNumber(rawProd.battle_records) !== undefined
    && asFiniteNumber(rawProd.originium_shards) !== undefined
    && asFiniteNumber(rawProd.orundum) !== undefined
    ? {
        lmd: Number(rawProd.lmd),
        pure_gold: Number(rawProd.pure_gold),
        battle_records: Number(rawProd.battle_records),
        originium_shards: Number(rawProd.originium_shards),
        orundum: Number(rawProd.orundum),
        ...(eqGold !== undefined && eqGold >= 0 ? { equivalent_gold: eqGold } : {}),
      }
    : undefined;
  const droneProduction = rawDroneProd
    && asFiniteNumber(rawDroneProd.lmd) !== undefined
    && asFiniteNumber(rawDroneProd.pure_gold) !== undefined
    && asFiniteNumber(rawDroneProd.battle_records) !== undefined
    ? {
        lmd: Number(rawDroneProd.lmd),
        pure_gold: Number(rawDroneProd.pure_gold),
        battle_records: Number(rawDroneProd.battle_records),
      }
    : undefined;

  return {
    profile: isRotationProfile(rotation.profile) ? rotation.profile : DEFAULT_ROTATION_PROFILE,
    ...(rotationMode !== undefined ? { rotation_mode: rotationMode } : {}),
    ...(autoRotation !== undefined ? { auto_rotation: autoRotation } : {}),
    ...(warnings !== undefined ? { warnings } : {}),
    ...(dailyIsEstimate !== undefined ? { daily_is_estimate: dailyIsEstimate } : {}),
    ...(maaExecutionComplete !== undefined ? { maa_execution_complete: maaExecutionComplete } : {}),
    shifts: Array.isArray(rotation.shifts)
      ? rotation.shifts.map((shift, index) => projectPublicRotationShift(shift, index))
      : [],
    daily: {
      trade: asFiniteNumber(rawDaily.trade) ?? null,
      manufacture: asFiniteNumber(rawDaily.manufacture) ?? null,
      power: asFiniteNumber(rawDaily.power) ?? null,
      ...(production ? { production } : {}),
      ...(droneProduction ? { drone_production: droneProduction } : {}),
    },
  };
}

function resolveFallbackRotationForPublic(
  rotationKey: string | undefined,
  rotation: Record<string, unknown>,
  profile: Record<string, unknown>,
  topLevelMode?: unknown,
): { profile: RotationProfile; durations?: number[] } | null {
  if (rotationKey && isRotationProfile(rotationKey)) {
    return { profile: rotationKey };
  }
  const decoded = rotationKey ? decodeRotationKey(rotationKey) : null;
  if (decoded && typeof decoded !== "string") {
    if (decoded.topology === "auto") return { profile: "auto", durations: [...decoded.shift_hours] };
    if (decoded.topology === "main_backup") return { profile: "generic_main_backup", durations: [...decoded.shift_hours] };
    return { profile: "generic_abc", durations: [...decoded.shift_hours] };
  }
  if (isRotationProfile(rotation.profile)) return { profile: rotation.profile };
  if (isRotationProfile(rotation.rotation)) return { profile: rotation.rotation };
  if (isRotationProfile(profile.rotation_profile)) return { profile: profile.rotation_profile };
  if (rotation.rotation_mode === "auto_rotation" || topLevelMode === "auto_rotation") return { profile: "auto" };
  return null;
}

function fillMissingShiftDurationsForStoredPlan(
  rotation: Record<string, unknown>,
  decodedKey: ReturnType<typeof decodeRotationKey>,
): Record<string, unknown> {
  if (!decodedKey || !Array.isArray(rotation.shifts)) return rotation;
  const expectedShiftHours = typeof decodedKey === "string"
    ? rotationDurations(decodedKey)
    : decodedKey.shift_hours;
  if (!expectedShiftHours.length) return rotation;
  let changed = false;
  const filledShifts = rotation.shifts.map((shift, index) => {
    if (
      isObjectRecord(shift)
      && shift.duration_hours === undefined
      && expectedShiftHours[index] !== undefined
    ) {
      changed = true;
      return { ...shift, duration_hours: expectedShiftHours[index] };
    }
    return shift;
  });
  return changed ? { ...rotation, shifts: filledShifts } : rotation;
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
    requireMatchingPlanShiftCount: boolean;
    requireStrictTiming: boolean;
    fillMissingShiftDurationsFromKey?: boolean;
  },
): PublicPlanData | null {
  if (!isObjectRecord(value)) return null;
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
  if (!rawProfile || !rawMaa || !rawRotation) return null;
  if (!hasValidMaaShape(rawMaa, { requireNonEmptyRooms: options.requireNonEmptyRooms }) || !Array.isArray(rawRotation.shifts)) {
    return null;
  }
  if (options.requireMatchingPlanShiftCount && rawMaa.plans.length !== rawRotation.shifts.length) {
    return null;
  }

  const topLevelMode = value.rotation_mode;
  let expectedMode: "auto_rotation" | "timed" | undefined;
  let rotationInput = rawRotation;
  if (options.rotationKey !== undefined && options.rotationKey !== "") {
    const decodedKey = decodeRotationKey(options.rotationKey);
    if (!decodedKey) return null;
    if (options.fillMissingShiftDurationsFromKey) {
      rotationInput = fillMissingShiftDurationsForStoredPlan(rawRotation, decodedKey);
    }
    expectedMode = decodedKey === "auto" || (typeof decodedKey !== "string" && decodedKey.topology === "auto")
      ? "auto_rotation"
      : "timed";
    if (options.requireStrictTiming) {
      if (!isValidRotationTimingOutput({
        rotation: rotationInput,
        requested: decodedKey,
        profile: rawProfile,
        topLevelMode,
        allowLegacyProfileAlias: true,
      })) {
        return null;
      }
    } else if (!isValidRotationAutoContract({ rotation: rotationInput, profile: rawProfile, topLevelMode, expectedMode })) {
      return null;
    }
  } else if (!isValidRotationAutoContract({ rotation: rotationInput, profile: rawProfile, topLevelMode })) {
    return null;
  }

  const resolvedFallback = resolveFallbackRotationForPublic(options.rotationKey, rotationInput, rawProfile, topLevelMode);
  if (!resolvedFallback) return null;

  let trainingAdvice: PublicPlanData["trainingAdvice"];
  const rawTrainingAdvice = value.trainingAdvice ?? value.trainingAdviceJson;
  if (rawTrainingAdvice !== undefined) {
    try {
      trainingAdvice = parseTrainingAdviceReport(rawTrainingAdvice);
    } catch {
      trainingAdvice = undefined;
    }
  }

  let trainingRoom: PublicPlanData["trainingRoom"];
  const rawTrainingRoom = value.trainingRoom ?? value.trainingRoomJson;
  if (rawTrainingRoom !== undefined) {
    try {
      trainingRoom = parseTrainingRoomSchedule(rawTrainingRoom, rawMaa as unknown as MaaJson);
    } catch {
      trainingRoom = undefined;
    }
  }

  try {
    const normalizedRotation = normalizeRotationResult({
      source: rotationInput,
      profile: rawProfile,
      fallbackProfile: resolvedFallback.profile,
      fallbackDurations: resolvedFallback.durations,
      expectedMode,
      topLevelMode,
    });
    const rotation = projectPublicRotation(normalizedRotation);
    const layoutLabel = options.layoutLabel ?? asString(rawProfile.layout_label) ?? "当前布局";
    const sourceName = options.sourceName ?? asString(rawProfile.operbox_label) ?? "已导入的干员数据";
    const projectedMaa = sanitizeMaa(rawMaa as unknown as MaaJson, options.layoutLabel, layoutLabel);
    if (!hasValidMaaShape(projectedMaa, { requireNonEmptyRooms: options.requireNonEmptyRooms })) {
      return null;
    }
    if (options.requireMatchingPlanShiftCount && projectedMaa.plans.length !== rotation.shifts.length) {
      return null;
    }

    return {
      profile: sanitizeProfile(rawProfile as unknown as UserProfile, layoutLabel, sourceName, rotation.profile),
      maa: projectedMaa,
      ...(trainingRoom ? { trainingRoom } : {}),
      ...(trainingAdvice ? { trainingAdvice } : {}),
      rotation,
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
    requireMatchingPlanShiftCount: true,
    requireStrictTiming: true,
  });
}

/** 历史云存档专用公开 DTO 脱敏：允许兼容合法空房间 `rooms: {}` 与预设缺失 `duration_hours`，仍严格执行字段白名单、班次数与上下文轮换约束校验。 */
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
    requireMatchingPlanShiftCount: true,
    requireStrictTiming: hasRotationKey,
    fillMissingShiftDurationsFromKey: hasRotationKey,
  });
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
  if (!hasValidMaaShape(result.maaJson, { requireNonEmptyRooms: true })) {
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

  const hasRotationKey = input.rotationKey !== undefined && input.rotationKey !== "";
  const decodedKey = hasRotationKey ? decodeRotationKey(input.rotationKey!) : null;
  if (hasRotationKey && !decodedKey) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const fallbackDurations = decodedKey && typeof decodedKey !== "string" ? [...decodedKey.shift_hours] : undefined;
  const requestedProfile = decodedKey === "auto" || (decodedKey && typeof decodedKey !== "string" && decodedKey.topology === "auto")
    ? "auto"
    : typeof decodedKey === "string"
      ? decodedKey
      : undefined;
  const rawRotationSource = result.rotationJson as unknown as Record<string, unknown>;
  if (!Array.isArray(rawRotationSource.shifts) || result.maaJson.plans.length !== rawRotationSource.shifts.length) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const enrichedRotationSource: Record<string, unknown> = {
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

  const expectedMode: "auto_rotation" | "timed" | undefined = decodedKey
    ? (requestedProfile === "auto" ? "auto_rotation" : "timed")
    : undefined;
  const contractValid = decodedKey
    ? isValidRotationTimingOutput({
        rotation: enrichedRotationSource,
        requested: decodedKey,
        profile: result.profileJson,
        topLevelMode: result.rotation_mode,
        allowLegacyProfileAlias: true,
      })
    : isValidRotationAutoContract({
        rotation: enrichedRotationSource,
        profile: result.profileJson,
        topLevelMode: result.rotation_mode,
        expectedMode,
      });
  if (!contractValid) {
    throw new PublicApiError("AIC-PLAN-3004");
  }

  const normalizedRotation = normalizeRotationResult({
    source: enrichedRotationSource,
    profile: result.profileJson,
    layout: input.layout,
    fallbackProfile: requestedProfile ?? rotationFallbackProfile(result.profileJson, DEFAULT_ROTATION_PROFILE),
    fallbackDurations,
    expectedMode,
    topLevelMode: result.rotation_mode,
  });
  if (input.layout && normalizedRotation.daily.production) {
    normalizedRotation.daily.production.equivalent_gold = equivalentGoldForRotation(normalizedRotation);
    normalizedRotation.daily.drone_production = droneProductionForRotation({
      layout: input.layout,
      maa: result.maaJson,
      rotation: normalizedRotation,
    });
  }
  const rotation = projectPublicRotation(normalizedRotation);
  const maaWithDrones = input.layout
    ? applyDroneAllocationsToMaa({ layout: input.layout, maa: result.maaJson, rotation })
    : result.maaJson;
  const projectedMaa = sanitizeMaa(maaWithDrones, input.layoutLabel);
  if (!hasValidMaaShape(projectedMaa, { requireNonEmptyRooms: true }) || projectedMaa.plans.length !== rotation.shifts.length) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const data: PublicPlanData = {
    profile: sanitizeProfile(result.profileJson, input.layoutLabel, input.sourceName, rotation.profile),
    maa: projectedMaa,
    ...(trainingRoom ? { trainingRoom } : {}),
    ...(trainingAdvice ? { trainingAdvice } : {}),
    rotation,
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
      ...(eqGold !== undefined ? { equivalent_gold: eqGold } : {}),
    },
    ...(droneProd
      ? {
          drone_production: {
            battle_records: asFiniteNumber(droneProd.battle_records) ?? 0,
            lmd: asFiniteNumber(droneProd.lmd) ?? 0,
            pure_gold: asFiniteNumber(droneProd.pure_gold) ?? 0,
          },
        }
      : {}),
  };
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

function projectDroneAccounting(accounting: ManualDroneAccounting): ManualDroneAccounting {
  return {
    per_shift: Array.isArray(accounting.per_shift)
      ? accounting.per_shift
        .filter(isObjectRecord)
        .map((item): ManualShiftDroneSummary => {
          const targetFacility = asFacilityKind(item.target_facility);
          if (item.target_facility !== undefined && item.target_facility !== null && !targetFacility) {
            throw new PublicApiError("AIC-PLAN-3004");
          }
          const targetRoomId = asString(item.target_room_id);
          return {
            battle_records_per_day: asFiniteNumber(item.battle_records_per_day) ?? 0,
            lmd_per_day: asFiniteNumber(item.lmd_per_day) ?? 0,
            pure_gold_per_day: asFiniteNumber(item.pure_gold_per_day) ?? 0,
            shift_index: asFiniteNumber(item.shift_index) ?? 0,
            ...(targetFacility !== undefined ? { target_facility: targetFacility } : item.target_facility === null ? { target_facility: null } : {}),
            ...(targetRoomId !== undefined ? { target_room_id: targetRoomId } : item.target_room_id === null ? { target_room_id: null } : {}),
          };
        })
      : [],
    total_battle_records_per_day: asFiniteNumber(accounting.total_battle_records_per_day) ?? 0,
    total_lmd_per_day: asFiniteNumber(accounting.total_lmd_per_day) ?? 0,
    total_pure_gold_per_day: asFiniteNumber(accounting.total_pure_gold_per_day) ?? 0,
  };
}

function projectRoomEvaluation(room: ManualRoomEvaluation): ManualRoomEvaluation {
  const facility = asFacilityKind(room.facility);
  if (!facility) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const dailyOutput = asFiniteNumber(room.daily_output);
  const goldOutputMultiplier = asFiniteNumber(room.gold_output_multiplier);
  const outputKind = asManualOutputKind(room.output_kind);
  if (room.output_kind !== undefined && room.output_kind !== null && !outputKind) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  const ruleId = asString(room.rule_id);
  const tradeEquivalentEfficiency = asFiniteNumber(room.trade_equivalent_efficiency);
  return {
    base_efficiency: asFiniteNumber(room.base_efficiency) ?? 0,
    ...(dailyOutput !== undefined ? { daily_output: dailyOutput } : room.daily_output === null ? { daily_output: null } : {}),
    facility,
    final_efficiency: asFiniteNumber(room.final_efficiency) ?? 0,
    global_efficiency: asFiniteNumber(room.global_efficiency) ?? 0,
    gold_equivalent_efficiency: asFiniteNumber(room.gold_equivalent_efficiency) ?? 0,
    ...(goldOutputMultiplier !== undefined ? { gold_output_multiplier: goldOutputMultiplier } : room.gold_output_multiplier === null ? { gold_output_multiplier: null } : {}),
    members: Array.isArray(room.members) ? room.members.filter((member): member is string => typeof member === "string") : [],
    order_multiplier: asFiniteNumber(room.order_multiplier) ?? 0,
    ...(outputKind !== undefined ? { output_kind: outputKind } : room.output_kind === null ? { output_kind: null } : {}),
    room_id: asString(room.room_id) ?? "",
    ...(ruleId !== undefined ? { rule_id: ruleId } : room.rule_id === null ? { rule_id: null } : {}),
    skill_efficiency: asFiniteNumber(room.skill_efficiency) ?? 0,
    total_efficiency: asFiniteNumber(room.total_efficiency) ?? 0,
    ...(tradeEquivalentEfficiency !== undefined ? { trade_equivalent_efficiency: tradeEquivalentEfficiency } : room.trade_equivalent_efficiency === null ? { trade_equivalent_efficiency: null } : {}),
  };
}

function projectManualShiftSummary(shift: ManualShiftSummary): ManualShiftSummary {
  return {
    duration_hours: asFiniteNumber(shift.duration_hours) ?? 0,
    index: asFiniteNumber(shift.index) ?? 0,
    manufacture_efficiency: asFiniteNumber(shift.manufacture_efficiency) ?? 0,
    power_efficiency: asFiniteNumber(shift.power_efficiency) ?? 0,
    trade_efficiency: asFiniteNumber(shift.trade_efficiency) ?? 0,
    weighted_manufacture: asFiniteNumber(shift.weighted_manufacture) ?? 0,
    weighted_power: asFiniteNumber(shift.weighted_power) ?? 0,
    weighted_trade: asFiniteNumber(shift.weighted_trade) ?? 0,
  };
}

function projectManualWarning(warning: ManualEvaluationWarning): ManualEvaluationWarning {
  const operator = asString(warning.operator);
  const operators = asStringArray(warning.operators);
  const roomId = asString(warning.room_id);
  const shiftIndex = asFiniteNumber(warning.shift_index);
  return {
    code: asString(warning.code) ?? "",
    message: asString(warning.message) ?? "",
    ...(operator !== undefined ? { operator } : warning.operator === null ? { operator: null } : {}),
    ...(operators !== undefined ? { operators } : {}),
    ...(roomId !== undefined ? { room_id: roomId } : warning.room_id === null ? { room_id: null } : {}),
    ...(shiftIndex !== undefined ? { shift_index: shiftIndex } : warning.shift_index === null ? { shift_index: null } : {}),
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
        .map((item): MoodRateItem => {
          if (item.side !== "consume" && item.side !== "recover") {
            throw new PublicApiError("AIC-PLAN-3004");
          }
          return {
            applied: Boolean(item.applied),
            delta: asFiniteNumber(item.delta) ?? 0,
            label: asString(item.label) ?? "",
            ...(asString(item.owner) !== undefined ? { owner: asString(item.owner) } : item.owner === null ? { owner: null } : {}),
            rule_id: asString(item.rule_id) ?? "",
            scope: asString(item.scope) ?? "",
            side: item.side,
            ...(asString(item.skill) !== undefined ? { skill: asString(item.skill) } : item.skill === null ? { skill: null } : {}),
          };
        })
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
  if (response.mode !== "schedule" && response.mode !== "efficiency") {
    throw new PublicApiError("AIC-PLAN-3004");
  }
  if (
    !hasValidMaaShape(response.maa_plan)
    || (Array.isArray(response.maa_plans_by_cycle) && !response.maa_plans_by_cycle.every((plan) => hasValidMaaShape(plan)))
  ) {
    throw new PublicApiError("AIC-PLAN-3004");
  }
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
          const kind = asMoodEventKind(event.kind);
          if (!kind) {
            throw new PublicApiError("AIC-PLAN-3004");
          }
          const reason = asString(event.reason);
          const room = asString(event.room);
          const target = asString(event.target);
          return {
            cycle: asFiniteNumber(event.cycle) ?? 0,
            kind,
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
