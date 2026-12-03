import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import type DurationMessages from "../messages/zh-CN/RotationPresentation.json";
const durationText = createLocalizer<typeof DurationMessages>("RotationPresentation");
import type { AppLocale } from "@riic/contracts/locale";
import type {
  BaseBlueprint,
  BlueprintRoom,
  MaaJson,
  MaaOperatorSlot,
  MaaPlan,
  MaaPeriod,
  MaaRoom,
  MaaRooms,
  OperBoxEntry,
  RoomKind,
  RotationShift,
  TrainingRoomShift,
} from "@riic/arknights-domain/types";
import {
  DEFAULT_MANUAL_SHIFT_DURATIONS,
  DEFAULT_MANUAL_SHIFT_START_TIME,
  MANUAL_SCHEDULE_STORAGE_KEY,
  MAX_MANUAL_SHIFT_COUNT,
  MIN_MANUAL_SHIFT_COUNT,
} from "./manual-schedule-config.ts";
import { factoryRecipeFromMaaProduct, normalizeProductForLevel } from "@riic/arknights-domain/factory-recipes";
import { droneTargetShiftIndex } from "@riic/arknights-domain/drone-plan-mapping";
import { RECYCLING_ROOM_ID, manualEditableRooms, withRecyclingRoom, type EditableRoom } from "./recycling-room.ts";
import { planToRows, type RoomRow } from "./schedule.ts";

export {
  DEFAULT_MANUAL_SHIFT_DURATIONS,
  DEFAULT_MANUAL_SHIFT_START_TIME,
  MANUAL_SCHEDULE_STORAGE_KEY,
  MAX_MANUAL_SHIFT_COUNT,
  MIN_MANUAL_SHIFT_COUNT,
} from "./manual-schedule-config.ts";

export interface ManualRoomAssignment {
  operators: Array<string | null>;
  /** Preserve MAA choices that a single editable position cannot display. */
  maaSource?: {
    primary: (string | null)[];
    operators?: MaaRoom["operators"];
    useGroups?: boolean;
    candidates?: string[];
    skip?: boolean;
    kind?: keyof MaaPlan["rooms"];
    roomIndex?: number;
  };
  autofill?: boolean;
  /** Slots explicitly marked as automatic in the editor; MAA exports autofill per room. */
  autofillSlots?: number[];
  /** Per-shift production choice. Falls back to the base layout when absent. */
  product?: BlueprintRoom["product"];
  /** User-entered paper skill efficiency in percentage points, per shift and room. */
  manualSkillEfficiencyPct?: number;
  /** Synthesized default placeholder for an unconfigured dormitory; never represents an explicit room edit/clear. */
  implicitDefault?: boolean;
}

export function isImplicitRoomPlaceholder(assignment: ManualRoomAssignment | undefined): boolean {
  return Boolean(
    assignment
    && assignment.implicitDefault === true
    && assignment.autofill !== false
    && !assignment.maaSource
    && !assignment.autofillSlots?.length
    && assignment.manualSkillEfficiencyPct === undefined
    && assignment.operators.every((op) => op === null),
  );
}

export function manualRoomForShift(room: BlueprintRoom, assignment?: ManualRoomAssignment): BlueprintRoom {
  const product = assignment?.product;
  if (room.kind === "trade_post" && product && "trade" in product) {
    return { ...room, product: { trade: { order: normalizeProductForLevel(room.level, product.trade.order) } } };
  }
  if (room.kind === "factory" && product && "factory" in product) return { ...room, product };
  return room;
}

export function manualLayoutForShift(layout: BaseBlueprint, shift: ManualShift): BaseBlueprint {
  return { ...layout, rooms: layout.rooms.map(room => manualRoomForShift(room, shift.rooms[room.id])) };
}

export interface ManualShift {
  maaGroups?: MaaPlan["groups"];
  maaTraining?: NonNullable<MaaPlan["rooms"]["training"]>;
  emptyRecycle?: boolean;
  durationHours: number;
  rooms: Record<string, ManualRoomAssignment>;
  fiammettaTarget: string | null;
  droneTargetRoomId: string | null;
}

export interface ManualScheduleSource {
  kind: "calculator";
  variant: "baseline" | "progression-adjusted";
  createdAt: string;
}

export interface ManualScheduleDraft {
  version: 3;
  scheduleMode: ManualScheduleMode;
  externalOperatorNames: string[];
  startTime: string;
  activeShift: number;
  fiammettaEnabled: boolean;
  /** 宿舍锁定干员（0-based，例如 `"0:夜莺"` 或 `"0:1:阿米娅"`；缺失或为空表示无锁定）。 */
  dormLocks?: string[];
  shifts: ManualShift[];
  source?: ManualScheduleSource;
  /** Original MAA plans and their editable projection, used only when downloading. */
  maaImport?: string;
}

export interface ParsedDormLock {
  cycle: number | null;
  shiftIndex: number | null;
  operator: string;
}

export function formatDormLock(shiftIndex: number, operator: string): string {
  return `${shiftIndex}:${operator}`;
}

export function parseDormLock(raw: string): ParsedDormLock | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(":");
  if (parts.length === 1) {
    return { cycle: null, shiftIndex: null, operator: trimmed };
  }
  if (parts.length === 2) {
    const shiftIndex = /^\d+$/.test(parts[0] ?? "") ? Number(parts[0]) : Number.NaN;
    const operator = parts[1]?.trim() ?? "";
    if (!Number.isInteger(shiftIndex) || shiftIndex < 0 || !operator) return null;
    return { cycle: null, shiftIndex, operator };
  }
  const cycle = /^\d+$/.test(parts[0] ?? "") ? Number(parts[0]) : Number.NaN;
  const shiftIndex = /^\d+$/.test(parts[1] ?? "") ? Number(parts[1]) : Number.NaN;
  const operator = parts.slice(2).join(":").trim();
  if (!Number.isInteger(cycle) || cycle < 0 || !Number.isInteger(shiftIndex) || shiftIndex < 0 || !operator) {
    return null;
  }
  return { cycle, shiftIndex, operator };
}

export interface PruneDormLocksOptions {
  preserveMissingDormShifts?: boolean;
  sourceShifts?: readonly ManualShift[];
}

function dormOperatorsInShift(shift: ManualShift, layout: BaseBlueprint): Set<string> {
  const result = new Set<string>();
  for (const room of layout.rooms) {
    if (room.kind !== "dormitory") continue;
    for (const name of shift.rooms[room.id]?.operators ?? []) {
      if (typeof name !== "string") continue;
      const trimmed = name.trim();
      if (trimmed.length > 0) result.add(trimmed);
    }
  }
  return result;
}

function shiftHasMissingDormRoom(shift: ManualShift, layout: BaseBlueprint): boolean {
  for (const room of layout.rooms) {
    if (room.kind !== "dormitory") continue;
    const assignment = shift.rooms[room.id];
    if (!assignment || isImplicitRoomPlaceholder(assignment)) return true;
  }
  return false;
}

export function pruneDormLocks(
  dormLocks: readonly string[] | undefined,
  shifts: readonly ManualShift[],
  layout?: BaseBlueprint,
  options?: PruneDormLocksOptions,
): string[] | undefined {
  if (!dormLocks?.length) return undefined;
  const preserveMissingDormShifts = Boolean(options?.preserveMissingDormShifts);
  const sourceShifts = options?.sourceShifts;
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const raw of dormLocks) {
    if (typeof raw !== "string") continue;
    const parsed = parseDormLock(raw);
    if (!parsed) continue;
    if (parsed.shiftIndex !== null) {
      const shift = shifts[parsed.shiftIndex];
      if (!shift) continue;
      if (layout && !dormOperatorsInShift(shift, layout).has(parsed.operator)) {
        const sourceShift = sourceShifts?.[parsed.shiftIndex];
        const wasPresentInExplicitSourceDorm = sourceShift
          ? dormOperatorsInShift(sourceShift, layout).has(parsed.operator)
          : false;
        if (!(preserveMissingDormShifts && shiftHasMissingDormRoom(shift, layout) && !wasPresentInExplicitSourceDorm)) {
          continue;
        }
      }
      const canonical = parsed.cycle !== null
        ? `${parsed.cycle}:${parsed.shiftIndex}:${parsed.operator}`
        : formatDormLock(parsed.shiftIndex, parsed.operator);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      kept.push(canonical);
    } else {
      if (layout && !shifts.some((shift) => dormOperatorsInShift(shift, layout).has(parsed.operator))) {
        const preservedByMissingDorm = preserveMissingDormShifts && shifts.some((shift, idx) => {
          const sourceShift = sourceShifts?.[idx];
          const wasPresentInExplicitSourceDorm = sourceShift
            ? dormOperatorsInShift(sourceShift, layout).has(parsed.operator)
            : false;
          return shiftHasMissingDormRoom(shift, layout) && !wasPresentInExplicitSourceDorm;
        });
        if (!preservedByMissingDorm) continue;
      }
      if (seen.has(parsed.operator)) continue;
      seen.add(parsed.operator);
      kept.push(parsed.operator);
    }
  }
  return kept.length ? kept : undefined;
}

export function withPrunedDormLocks(
  draft: ManualScheduleDraft,
  layout?: BaseBlueprint,
  options?: PruneDormLocksOptions,
): ManualScheduleDraft {
  const nextOptions: PruneDormLocksOptions = {
    preserveMissingDormShifts: options?.preserveMissingDormShifts ?? true,
    ...(options?.sourceShifts !== undefined ? { sourceShifts: options.sourceShifts } : {}),
  };
  const nextLocks = pruneDormLocks(draft.dormLocks, draft.shifts, layout, nextOptions);
  const currentLocks = draft.dormLocks ?? [];
  if (JSON.stringify(nextLocks ?? []) === JSON.stringify(currentLocks)) return draft;
  const next = { ...draft };
  if (nextLocks?.length) next.dormLocks = nextLocks;
  else delete next.dormLocks;
  return next;
}

export function canonicalJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return canonicalJsonValue((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    return value.map((item) => (
      item === undefined || typeof item === "function" || typeof item === "symbol"
        ? null
        : canonicalJsonValue(item)
    ));
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
    result[key] = canonicalJsonValue(entry);
  }
  return result;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value));
}

function dormLockMatches(
  parsed: ParsedDormLock,
  shiftIndex: number,
  operator: string,
  cycle = 0,
): boolean {
  if (parsed.operator !== operator) return false;
  if (parsed.shiftIndex !== null && parsed.shiftIndex !== shiftIndex) return false;
  if (parsed.cycle !== null && parsed.cycle !== cycle) return false;
  return true;
}

export function isDormOperatorLocked(
  draft: ManualScheduleDraft,
  shiftIndex: number,
  operator: string,
  cycle = 0,
): boolean {
  if (!operator || !draft.dormLocks?.length) return false;
  return draft.dormLocks.some((raw) => {
    const parsed = parseDormLock(raw);
    return Boolean(parsed && dormLockMatches(parsed, shiftIndex, operator, cycle));
  });
}

export function toggleDormOperatorLock(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
  operator: string,
  cycle?: number,
  cycles?: number,
): ManualScheduleDraft {
  const shift = draft.shifts[shiftIndex];
  if (!shift || !operator || !dormOperatorsInShift(shift, layout).has(operator)) return draft;
  const targetCycle = cycle ?? 0;
  const key = cycle !== undefined
    ? `${cycle}:${shiftIndex}:${operator}`
    : formatDormLock(shiftIndex, operator);
  const current = draft.dormLocks ?? [];
  const hasMatchingLock = current.some((raw) => {
    const parsed = parseDormLock(raw);
    return Boolean(parsed && dormLockMatches(parsed, shiftIndex, operator, targetCycle));
  });
  let nextLocks: string[];
  if (hasMatchingLock) {
    let maxCycle = cycle !== undefined && Number.isInteger(cycle) && cycle >= 0 ? cycle : 0;
    if (cycle !== undefined) {
      for (const item of current) {
        const parsedItem = parseDormLock(item);
        if (parsedItem?.cycle !== null && parsedItem?.cycle !== undefined && parsedItem.cycle > maxCycle) {
          maxCycle = parsedItem.cycle;
        }
      }
    }
    const cycleList = typeof cycles === "number" && Number.isInteger(cycles) && cycles > 0
      ? Array.from({ length: cycles }, (_, idx) => idx)
      : Array.from({ length: maxCycle + 1 }, (_, idx) => idx);

    nextLocks = [];
    for (const raw of current) {
      const parsed = parseDormLock(raw);
      if (!parsed) continue;
      if (!dormLockMatches(parsed, shiftIndex, operator, targetCycle)) {
        nextLocks.push(raw);
        continue;
      }
      if (parsed.shiftIndex === shiftIndex) {
        if (cycle !== undefined && parsed.cycle === null) {
          // 显式按周期解锁无周期前缀锁时，保留其余已知周期的显式锁，避免误失锁。
          for (const c of cycleList) {
            if (c !== cycle) nextLocks.push(`${c}:${shiftIndex}:${operator}`);
          }
        }
        continue;
      }
      if (parsed.shiftIndex === null) {
        // 全局锁拆成其余班次的显式锁，避免误解锁其他班次或含缺失/占位宿舍的未知归属班次。
        for (let idx = 0; idx < draft.shifts.length; idx++) {
          if (idx === shiftIndex) continue;
          const otherShift = draft.shifts[idx]!;
          if (dormOperatorsInShift(otherShift, layout).has(operator) || shiftHasMissingDormRoom(otherShift, layout)) {
            nextLocks.push(formatDormLock(idx, operator));
          }
        }
        if (cycle !== undefined && parsed.cycle === null) {
          for (const c of cycleList) {
            if (c !== cycle) nextLocks.push(`${c}:${shiftIndex}:${operator}`);
          }
        }
        continue;
      }
      nextLocks.push(raw);
    }
  } else {
    nextLocks = [...current, key];
  }
  const pruned = pruneDormLocks(nextLocks, draft.shifts, layout, {
    preserveMissingDormShifts: true,
    sourceShifts: draft.shifts,
  });
  const next = structuredClone(draft);
  if (pruned?.length) next.dormLocks = pruned;
  else delete next.dormLocks;
  return next;
}

export function expandDormLocksForCycles(
  dormLocks: readonly string[] | undefined,
  shiftCount: number,
  cycles: number,
): string[] {
  if (!dormLocks?.length || shiftCount <= 0 || cycles <= 0) return [];
  const expanded: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (entry: string) => {
    if (!seen.has(entry)) {
      seen.add(entry);
      expanded.push(entry);
    }
  };
  for (const raw of dormLocks) {
    const parsed = parseDormLock(raw);
    if (!parsed) continue;
    if (parsed.shiftIndex !== null) {
      if (parsed.shiftIndex >= shiftCount) continue;
      if (parsed.cycle !== null) {
        if (parsed.cycle >= 0 && parsed.cycle < cycles) {
          pushUnique(`${parsed.cycle}:${parsed.shiftIndex}:${parsed.operator}`);
        }
      } else {
        for (let cycle = 0; cycle < cycles; cycle++) {
          pushUnique(`${cycle}:${parsed.shiftIndex}:${parsed.operator}`);
        }
      }
    } else {
      for (let cycle = 0; cycle < cycles; cycle++) {
        for (let shiftIndex = 0; shiftIndex < shiftCount; shiftIndex++) {
          pushUnique(`${cycle}:${shiftIndex}:${parsed.operator}`);
        }
      }
    }
  }
  return expanded;
}

export type ManualScheduleMode = "sequential" | "period";

export interface ManualOperatorConflict {
  roomId: string;
  slotIndex: number;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export const MAA_GROUP_BY_ROOM_KIND: Partial<Record<RoomKind, keyof MaaRooms>> = {
  control_center: "control",
  trade_post: "trading",
  factory: "manufacture",
  power_plant: "power",
  dormitory: "dormitory",
  office: "hire",
  meeting_room: "meeting",
  workshop: "processing",
  recycle: "recycle",
};

function supportsMaaAutofill(room: EditableRoom): boolean {
  return Boolean(MAA_GROUP_BY_ROOM_KIND[room.kind as RoomKind]);
}

export function hasRecycleFacilityInLayout(layout: BaseBlueprint): boolean {
  return manualEditableRooms(layout).some((room) => room.kind === "recycle");
}

export function normalizedAutofillSlots(
  value: unknown,
  capacity = 5,
  operators: readonly (string | null)[] = [],
  autofill?: boolean | null,
): number[] {
  if (autofill === false || !Array.isArray(value)) return [];
  return [...new Set(value.filter((index): index is number => {
    if (!Number.isInteger(index) || index < 0 || index >= capacity) return false;
    const op = operators[index];
    return typeof op !== "string" || op.trim().length === 0;
  }))].sort((left, right) => left - right);
}

const MINUTES_PER_DAY = 24 * 60;

const IMPORTED_LAYOUT_GROUPS: ReadonlyArray<{
  group: keyof MaaRooms;
  kind: RoomKind;
  idPrefix: string;
  level: number;
}> = [
  { group: "control", kind: "control_center", idPrefix: "control", level: 5 },
  { group: "trading", kind: "trade_post", idPrefix: "trade", level: 3 },
  { group: "manufacture", kind: "factory", idPrefix: "manu", level: 3 },
  { group: "power", kind: "power_plant", idPrefix: "power", level: 3 },
  { group: "dormitory", kind: "dormitory", idPrefix: "dorm", level: 5 },
  { group: "meeting", kind: "meeting_room", idPrefix: "meeting", level: 3 },
  { group: "hire", kind: "office", idPrefix: "office", level: 3 },
  { group: "processing", kind: "workshop", idPrefix: "workshop", level: 3 },
  { group: "recycle", kind: "recycle", idPrefix: RECYCLING_ROOM_ID, level: 3 },
];

function importedRoomProduct(
  maa: MaaJson,
  group: keyof MaaRooms,
  kind: RoomKind,
  roomIndex: number,
): BlueprintRoom["product"] | undefined {
  for (const plan of maa.plans) {
    const product = plan.rooms[group]?.[roomIndex]?.product;
    if (typeof product !== "string") continue;
    if (kind === "factory") {
      const recipe = product === "all" ? "all" : factoryRecipeFromMaaProduct(product);
      if (recipe) return { factory: { recipe } };
    }
    if (kind === "trade_post") {
      if (["LMD", "Gold", "gold", "龙门商法"].includes(product)) return { trade: { order: "gold" } };
      if (["Orundum", "Originium Shard", "originium", "开采协力"].includes(product)) return { trade: { order: "originium" } };
    }
  }
  return undefined;
}

export interface ManualShiftTimeRange {
  startTime: string;
  endTime: string;
  durationMinutes: number;
}

function parseTime(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours! < 0 || hours! > 23 || minutes! < 0 || minutes! > 59) return null;
  return hours! * 60 + minutes!;
}

function formatTime(totalMinutes: number): string {
  const normalized = ((Math.round(totalMinutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return `${String(Math.floor(normalized / 60)).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
}

function normalizeStartTime(value: unknown): string {
  return value === "" ? "" : formatTime(parseTime(value) ?? parseTime(DEFAULT_MANUAL_SHIFT_START_TIME)!);
}

function normalizedDurationMinutes(durations: readonly number[]): number[] {
  const source = durations.length ? durations : DEFAULT_MANUAL_SHIFT_DURATIONS;
  const minutes = source.slice(0, MAX_MANUAL_SHIFT_COUNT).map((duration) => (
    Math.max(1, Math.round(finitePositive(duration, 1) * 60))
  ));
  if (minutes.length === 1) return [MINUTES_PER_DAY];
  // Keep each entered shift duration. A poster can describe a multi-day cycle
  // such as 24/24 or 12/12/12; the editor must not silently move the remainder
  // into the last shift.
  return minutes;
}

export function normalizeManualShiftDurations(durations: readonly number[]): number[] {
  return normalizedDurationMinutes(durations).map((minutes) => minutes / 60);
}

/** Quantize an explicitly edited timeline, retaining one hour for every shift. */
export function snapManualShiftDurationsToHours(durations: readonly number[]): number[] {
  const minutes = normalizedDurationMinutes(durations);
  const cycleHours = minutes.reduce((sum, duration) => sum + duration, 0) / 60;
  let elapsed = 0;
  let previous = 0;
  return minutes.map((duration, index) => {
    elapsed += duration;
    const boundary = index === minutes.length - 1 ? cycleHours
      : Math.max(previous + 1, Math.min(cycleHours - (minutes.length - index - 1), Math.round(elapsed / 60)));
    const hours = boundary - previous;
    previous = boundary;
    return hours;
  });
}

/**
 * 顺序轮换只用一个「每班时长」输入框：所有班次时长相同才返回该值，否则 null。
 *
 * 时间轴（自定义时间区间）允许各班长短不一，此时输入框回退为不可用。
 */
export function uniformManualShiftHours(durations: readonly number[]): number | null {
  const minutes = normalizedDurationMinutes(durations);
  const first = minutes[0]!;
  return minutes.every((duration) => duration === first) ? first / 60 : null;
}

/** 所有班次都用同一个时长。 */
export function manualShiftDurationsOf(shifts: number, hours: number): number[] {
  const count = Math.max(MIN_MANUAL_SHIFT_COUNT, Math.min(MAX_MANUAL_SHIFT_COUNT, Math.trunc(shifts)));
  const each = Math.max(1, Math.round(hours));
  return Array.from({ length: count }, () => each);
}

export function moveManualShiftBoundaryByHour(durations: readonly number[], index: number, hour: number): number[] {
  if (!Number.isFinite(hour) || !Number.isInteger(index) || index < 0 || index >= durations.length - 1) return [...durations];
  const next = snapManualShiftDurationsToHours(durations);
  const previous = next.slice(0, index).reduce((sum, duration) => sum + duration, 0);
  const end = previous + next[index]! + next[index + 1]!;
  const boundary = Math.max(previous + 1, Math.min(end - 1, Math.round(hour)));
  next[index] = boundary - previous;
  next[index + 1] = end - boundary;
  return next;
}

export function manualShiftTimeRanges(
  startTime: string,
  durations: readonly number[],
): ManualShiftTimeRange[] {
  const firstStart = parseTime(startTime) ?? parseTime(DEFAULT_MANUAL_SHIFT_START_TIME)!;
  let elapsed = 0;
  return normalizedDurationMinutes(durations).map((durationMinutes) => {
    const range = {
      startTime: formatTime(firstStart + elapsed),
      endTime: formatTime(firstStart + elapsed + durationMinutes - 1),
      durationMinutes,
    };
    elapsed += durationMinutes;
    return range;
  });
}

export function updateManualShiftBoundary(
  startTime: string,
  durations: readonly number[],
  shiftIndex: number,
  endTime: string,
): number[] | null {
  const ranges = manualShiftTimeRanges(startTime, durations);
  if (shiftIndex < 0 || shiftIndex >= ranges.length - 1) return null;
  const firstStart = parseTime(startTime) ?? parseTime(DEFAULT_MANUAL_SHIFT_START_TIME)!;
  const selected = parseTime(endTime);
  if (selected === null) return null;
  let selectedOffset = selected - firstStart + 1;
  if (selectedOffset <= 0) selectedOffset += MINUTES_PER_DAY;
  const previousOffset = ranges.slice(0, shiftIndex).reduce((sum, range) => sum + range.durationMinutes, 0);
  const nextOffset = previousOffset + ranges[shiftIndex]!.durationMinutes + ranges[shiftIndex + 1]!.durationMinutes;
  if (selectedOffset <= previousOffset || selectedOffset >= nextOffset) return null;
  const nextMinutes = ranges.map((range) => range.durationMinutes);
  nextMinutes[shiftIndex] = selectedOffset - previousOffset;
  nextMinutes[shiftIndex + 1] = nextOffset - selectedOffset;
  return nextMinutes.map((minutes) => minutes / 60);
}

export function resizeManualShiftDurations(durations: readonly number[], count: number): number[] {
  const target = Math.max(MIN_MANUAL_SHIFT_COUNT, Math.min(MAX_MANUAL_SHIFT_COUNT, Math.trunc(count || 1)));
  const minutes = normalizedDurationMinutes(durations);
  while (minutes.length < target) {
    const last = minutes.pop() ?? MINUTES_PER_DAY;
    const firstHalf = Math.max(1, Math.floor(last / 2));
    minutes.push(firstHalf, Math.max(1, last - firstHalf));
  }
  while (minutes.length > target) {
    const removed = minutes.pop()!;
    minutes[minutes.length - 1] = (minutes[minutes.length - 1] ?? 0) + removed;
  }
  return minutes.map((duration) => duration / 60);
}

export function formatManualShiftDuration(minutes: number, en: AppLocale): string {
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return durationText.text(en, "manualDuration", { hours, minutes: remainingMinutes });
}

function finitePositive(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number * 100) / 100 : fallback;
}

export function manualRoomCapacity(room: EditableRoom): number {
  if (room.kind === "recycle") return room.level >= 2 ? 2 : 1;
  if (room.kind === "control_center") return Math.max(1, Math.min(5, room.level));
  if (room.kind === "trade_post" || room.kind === "factory") return Math.max(1, Math.min(3, room.level));
  if (room.kind === "meeting_room" || room.kind === "training_room") return 2;
  if (room.kind === "dormitory") return Math.max(1, Math.min(5, room.dorm_beds ?? 5));
  return 1;
}

function emptyShift(durationHours: number): ManualShift {
  return { durationHours, rooms: {}, fiammettaTarget: null, droneTargetRoomId: null };
}

function roomProduct(room: BlueprintRoom): BlueprintRoom["product"] {
  return room.product ? structuredClone(room.product) : undefined;
}

type ManualProductRoom = {
  kind: EditableRoom["kind"];
  level: number;
  product?: BlueprintRoom["product"];
};

function normalizedManualProduct(
  room: ManualProductRoom,
  product: BlueprintRoom["product"] | undefined,
  layout: BaseBlueprint,
): BlueprintRoom["product"] | undefined {
  if (room.kind === "trade_post") {
    const order = product && "trade" in product ? product.trade.order : room.product && "trade" in room.product ? room.product.trade.order : "gold";
    return { trade: { order: normalizeProductForLevel(room.level, order) } };
  }
  if (room.kind === "factory") {
    const recipe = product && "factory" in product ? product.factory.recipe : room.product && "factory" in room.product ? room.product.factory.recipe : "gold";
    const unlocked = layout.rooms.some((candidate) => candidate.kind === "factory" && candidate.level >= 3);
    return { factory: { recipe: unlocked || recipe !== "originium" ? recipe : "gold" } };
  }
  return undefined;
}

export function createManualScheduleDraft(
  durations: readonly number[] = DEFAULT_MANUAL_SHIFT_DURATIONS,
  startTime = DEFAULT_MANUAL_SHIFT_START_TIME,
  scheduleMode: ManualScheduleMode = "sequential",
): ManualScheduleDraft {
  const normalized = normalizeManualShiftDurations(durations);
  return {
    version: 3,
    scheduleMode,
    externalOperatorNames: [],
    startTime: normalizeStartTime(startTime),
    activeShift: 0,
    fiammettaEnabled: false,
    shifts: normalized.slice(0, MAX_MANUAL_SHIFT_COUNT).map((duration) => emptyShift(finitePositive(duration, 12))),
  };
}

function maaOperatorName(
  operator: string | MaaOperatorSlot | null,
  groups?: ReadonlyMap<string, readonly string[]>,
  owned?: ReadonlySet<string>,
): string | null {
  const name = typeof operator === "string"
    ? operator.trim()
    : operator && typeof operator.name === "string"
      ? operator.name.trim()
      : "";
  if (!name) return null;
  const candidates = groups?.get(name);
  if (!candidates?.length) return name;
  return candidates.find((candidate) => owned?.has(candidate)) ?? candidates[0] ?? null;
}

function maaPeriodDurationMinutes(period: MaaPeriod[] | undefined): number | null {
  if (!Array.isArray(period) || period.length === 0) return null;
  let total = 0;
  for (const range of period) {
    if (!Array.isArray(range) || range.length !== 2) return null;
    const start = parseTime(range[0]);
    const end = parseTime(range[1]);
    if (start === null || end === null) return null;
    total += ((end - start + MINUTES_PER_DAY) % MINUTES_PER_DAY) + 1;
  }
  return total > 0 && total <= MINUTES_PER_DAY ? total : null;
}

function legacyMaaShiftHours(plan: MaaPlan | undefined): number | undefined {
  if (!plan) return undefined;
  const text = [plan.name, plan.description].filter((value): value is string => typeof value === "string").join("\n");
  if (!text) return undefined;
  const match = /(?:本班\s*(\d+(?:\.\d+)?)\s*小[时時]|(?:第\s*\d+\s*班|Shift\s*\d+)\s*[·•:-]?\s*(\d+(?:\.\d+)?)\s*h\b)/i.exec(text);
  const raw = match?.[1] ?? match?.[2];
  const hours = raw ? Number(raw) : NaN;
  return Number.isFinite(hours) && hours > 0 ? Math.round(hours * 100) / 100 : undefined;
}

/** Keep quoted URLs and escaped quotes intact when reading an annotated example. */
export function parseScheduleJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, "").replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith("/") ? " " : token));
}

export function parseMaaScheduleText(text: string): MaaJson {
  let parsed: unknown;
  try {
    parsed = parseScheduleJson(text);
  } catch {
    throw new Error("排班 JSON 无法解析，请确认文件内容完整。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("排班文件顶层必须是 JSON 对象。");
  }
  const candidate = parsed as Partial<MaaJson>;
  if (!Array.isArray(candidate.plans) || candidate.plans.length === 0) {
    throw new Error("排班文件缺少非空的 plans 数组。");
  }
  candidate.plans.forEach((plan, index) => {
    // The protocol example abbreviates an empty named plan to just its name.
    if (plan && typeof plan.name === "string" && plan.rooms === undefined) plan.rooms = {};
    if (!plan || typeof plan !== "object" || Array.isArray(plan) || !plan.rooms || typeof plan.rooms !== "object" || Array.isArray(plan.rooms)) {
      throw new Error(`第 ${index + 1} 个班次缺少有效的 rooms 对象。`);
    }
    for (const [roomKind, rooms] of Object.entries(plan.rooms)) {
      if ((roomKind === "training" || roomKind === "recycle") && Array.isArray(rooms) && rooms.length > 1) {
        throw new Error(`第 ${index + 1} 个班次的 ${roomKind} 超出了单间设施的数量。`);
      }
      if (!Array.isArray(rooms)) throw new Error(`第 ${index + 1} 个班次的 ${roomKind} 必须是房间数组。`);
      rooms.forEach((room, roomIndex) => {
        if (!room || typeof room !== "object" || Array.isArray(room)) {
          throw new Error(`第 ${index + 1} 个班次的 ${roomKind}[${roomIndex}] 不是有效房间。`);
        }
        if (roomKind === "training") {
          for (const field of ["operatorsA", "operatorsB"] as const) {
            const list = (room as NonNullable<MaaPlan["rooms"]["training"]>[number])[field];
            if (list !== undefined && (!Array.isArray(list) || list.some(name => typeof name !== "string"))) {
              throw new Error(`第 ${index + 1} 个班次的 training.${field} 必须是干员名数组。`);
            }
          }
        }
        if ("operators" in room && !Array.isArray(room.operators)) {
          throw new Error(`第 ${index + 1} 个班次的 ${roomKind}[${roomIndex}].operators 必须是数组。`);
        }
      });
    }
  });
  return parsed as MaaJson;
}

function periodForSegment(start: number, duration: number): MaaPeriod[] {
  if (duration >= MINUTES_PER_DAY) return [["00:00", "23:59"]];
  const end = (start + duration - 1) % MINUTES_PER_DAY;
  return start <= end
    ? [[formatTime(start), formatTime(end)]]
    : [[formatTime(start), "23:59"], ["00:00", formatTime(end)]];
}

/**
 * 将 MAA 的时间选择规则展开成编辑器可表示的连续 24 小时时间线。
 * 对齐 MAA Windows 客户端：重叠时取首个匹配计划，空档回退文件中的首个计划。
 * 同一计划的跨午夜相邻区间会合并；真正不连续的重复区间会复制为不同班次。
 */
export function normalizeMaaScheduleForManualImport(maa: MaaJson, sourceIndexes?: number[]): MaaJson {
  const timedPlans = maa.plans.filter((plan) => Array.isArray(plan.period) && plan.period.length > 0);
  if (timedPlans.length === 0) {
    if (maa.plans.length > MAX_MANUAL_SHIFT_COUNT) throw new Error(`手动排班最多支持 ${MAX_MANUAL_SHIFT_COUNT} 班。`);
    sourceIndexes?.push(...maa.plans.map((_, i) => i));
    return structuredClone(maa);
  }
  const coverage = new Int16Array(MINUTES_PER_DAY).fill(-1);
  maa.plans.forEach((plan, planIndex) => {
    for (const range of plan.period ?? []) {
      const start = parseTime(range[0]);
      const end = parseTime(range[1]);
      if (start === null || end === null) throw new Error(`第 ${planIndex + 1} 个班次包含无效时间区间。`);
      const duration = ((end - start + MINUTES_PER_DAY) % MINUTES_PER_DAY) + 1;
      for (let offset = 0; offset < duration; offset += 1) {
        const minute = (start + offset) % MINUTES_PER_DAY;
        if (coverage[minute] === -1) coverage[minute] = planIndex;
      }
    }
  });
  // period is a plan-selection window, not a requirement to cover the entire day.
  // Untimed plans do not compete with timed matches; plan 0 is the fallback.
  for (let minute = 0; minute < coverage.length; minute += 1) {
    if (coverage[minute] === -1) coverage[minute] = 0;
  }

  const preferredStart = parseTime(maa.plans[0]?.period?.[0]?.[0]) ?? 0;
  let cycleStart = preferredStart;
  if (coverage[cycleStart] === coverage[(cycleStart + MINUTES_PER_DAY - 1) % MINUTES_PER_DAY]) {
    const boundary = Array.from({ length: MINUTES_PER_DAY }, (_, minute) => minute).find((minute) => (
      coverage[minute] !== coverage[(minute + MINUTES_PER_DAY - 1) % MINUTES_PER_DAY]
    ));
    if (boundary !== undefined) cycleStart = boundary;
  }

  const segments: Array<{ planIndex: number; start: number; duration: number }> = [];
  for (let elapsed = 0; elapsed < MINUTES_PER_DAY;) {
    const start = (cycleStart + elapsed) % MINUTES_PER_DAY;
    const planIndex = coverage[start]!;
    let duration = 1;
    while (elapsed + duration < MINUTES_PER_DAY && coverage[(start + duration) % MINUTES_PER_DAY] === planIndex) duration += 1;
    segments.push({ planIndex, start, duration });
    elapsed += duration;
  }
  if (segments.length > MAX_MANUAL_SHIFT_COUNT) {
    throw new Error(`排班文件展开后共有 ${segments.length} 个时间班次，超过页面支持的 ${MAX_MANUAL_SHIFT_COUNT} 班。`);
  }

  sourceIndexes?.push(...segments.map(segment => segment.planIndex));
  return {
    ...structuredClone(maa),
    plans: segments.map((segment, index) => ({
      ...structuredClone(maa.plans[segment.planIndex]!),
      name: `班次 ${index + 1}`,
      period: periodForSegment(segment.start, segment.duration),
      duration: segment.duration,
    })),
  };
}

/** 用排班文件明确给出的房间数组和产物覆盖对应设施；文件未涉及的设施沿用当前布局。 */
export function layoutFromMaaSchedule(maa: MaaJson, current: BaseBlueprint): BaseBlueprint {
  const rooms: BlueprintRoom[] = [];
  for (const definition of IMPORTED_LAYOUT_GROUPS) {
    const specifiedPlans = maa.plans.filter((plan) => Object.prototype.hasOwnProperty.call(plan.rooms, definition.group));
    if (specifiedPlans.length === 0) {
      rooms.push(...current.rooms.filter((room) => room.kind === definition.kind).map((room) => structuredClone(room)));
      continue;
    }
    const existing = current.rooms.filter((room) => room.kind === definition.kind);
    // The arrays configure shifts, not demolition: [] means keep all existing rooms idle.
    const count = Math.max(existing.length, ...specifiedPlans.map(plan => plan.rooms[definition.group]?.length ?? 0));
    for (let index = 0; index < count; index += 1) {
      const previous = existing[index];
      const room: BlueprintRoom = previous
        ? structuredClone(previous)
        : {
            id: definition.kind === "control_center" ? "control"
              : definition.kind === "recycle" ? RECYCLING_ROOM_ID : `${definition.idPrefix}_${index + 1}`,
            kind: definition.kind,
            level: definition.level,
            ...(definition.kind === "dormitory" ? { dorm_beds: 5 } : {}),
            ...(definition.kind === "trade_post" ? { product: { trade: { order: "gold" as const } } } : {}),
            ...(definition.kind === "factory" ? { product: { factory: { recipe: "gold" as const } } } : {}),
          };
      const importedProduct = importedRoomProduct(maa, definition.group, definition.kind, index);
      rooms.push(importedProduct
        ? {
            ...room,
            product: "trade" in importedProduct
              ? { trade: { order: normalizeProductForLevel(room.level, importedProduct.trade.order) } }
              : importedProduct,
          }
        : room);
    }
  }
  const training = current.rooms.find(room => room.kind === "training_room");
  if (training) rooms.push(structuredClone(training));
  else if (maa.plans.some(plan => plan.rooms.training?.length)) rooms.push({ id: "training_room", kind: "training_room", level: 3 });
  const trading = rooms.filter((room) => room.kind === "trade_post").length;
  const manufacture = rooms.filter((room) => room.kind === "factory").length;
  const power = rooms.filter((room) => room.kind === "power_plant").length;
  return {
    ...structuredClone(current),
    template: trading > 0 && manufacture > 0 && power > 0 ? `${trading}${manufacture}${power}` : "imported",
    rooms,
  };
}

export function createManualScheduleDraftFromCalculator(input: {
  layout: BaseBlueprint;
  maa?: MaaJson | null;
  fallbackDurations: readonly number[];
  fiammettaEnabled: boolean;
  trainingRoomShifts?: readonly TrainingRoomShift[];
  source?: ManualScheduleSource;
  ownedOperatorNames?: readonly string[];
  preferMaaTiming?: boolean;
  timingOverride?: { scheduleMode: ManualScheduleMode; startTime?: string };
  preserveExternalOperators?: boolean;
}): ManualScheduleDraft {
  const planCount = input.maa?.plans.length ?? 0;
  const firstPlan = input.maa?.plans[0];
  const firstPeriodMinutes = maaPeriodDurationMinutes(firstPlan?.period);
  const firstMaaHours = finitePositive(
    firstPeriodMinutes === null ? undefined : firstPeriodMinutes / 60,
    finitePositive(
      typeof firstPlan?.duration === "number" ? firstPlan.duration / 60 : undefined,
      legacyMaaShiftHours(firstPlan) ?? 0,
    ),
  );
  const hasSingleFullDayPlan = planCount === 1
    && (
      firstPeriodMinutes === MINUTES_PER_DAY
      || firstPlan?.duration === MINUTES_PER_DAY
      || Math.abs(firstMaaHours - 24) < 1e-6
    )
    && (Boolean(input.preferMaaTiming) || input.fallbackDurations.length <= 1);
  const shiftCount = hasSingleFullDayPlan
    ? 1
    : Math.max(planCount, input.fallbackDurations.length, MIN_MANUAL_SHIFT_COUNT);
  const durations = Array.from(
    { length: shiftCount },
    (_, index) => {
      const plan = input.maa?.plans[index];
      const periodMinutes = maaPeriodDurationMinutes(plan?.period);
      const maaDuration = finitePositive(
        periodMinutes === null ? undefined : periodMinutes / 60,
        finitePositive(
          typeof plan?.duration === "number" ? plan.duration / 60 : undefined,
          legacyMaaShiftHours(plan) ?? 12,
        ),
      );
      return input.preferMaaTiming
        ? maaDuration
        : finitePositive(input.fallbackDurations[index], maaDuration);
    },
  );
  const scheduleMode: ManualScheduleMode = input.timingOverride?.scheduleMode
    ?? (input.maa?.plans.some((plan) => Array.isArray(plan.period) && plan.period.length > 0)
      ? "period"
      : "sequential");
  const startTime = input.timingOverride?.startTime ?? input.maa?.plans[0]?.period?.[0]?.[0];
  // 逐班时长原样保留：调用方给的 fallback / MAA 时长已经是真实排班，
  // 不再压回 24 小时一天，否则 24/12/12 这类多日周期会被改写成 12/6/6。
  const draft = createManualScheduleDraft(durations, startTime, scheduleMode);
  draft.fiammettaEnabled = input.fiammettaEnabled;
  if (input.source) draft.source = { ...input.source };
  const owned = input.ownedOperatorNames ? new Set(input.ownedOperatorNames) : undefined;

  input.maa?.plans.forEach((plan, shiftIndex) => {
    const shift = draft.shifts[shiftIndex];
    if (!shift) return;
    const groups = new Map((plan.groups ?? []).map((group) => [group.name, group.operators]));
    const groupIndexes: Partial<Record<keyof MaaPlan["rooms"], number>> = {};
    if (plan.groups) shift.maaGroups = structuredClone(plan.groups);
    if (plan.rooms.recycle?.length === 0) shift.emptyRecycle = true;
    if (plan.rooms.training) {
      shift.maaTraining = structuredClone(plan.rooms.training);
      const training = plan.rooms.training[0];
      const room = input.layout.rooms.find(room => room.kind === "training_room");
      if (training && room) shift.rooms[room.id] = { operators: [training.operatorsB?.[0] ?? null, training.operatorsA?.[0] ?? null] };
    }
    for (const room of manualEditableRooms(input.layout)) {
      const group = MAA_GROUP_BY_ROOM_KIND[room.kind];
      if (!group) continue;
      const roomIndex = groupIndexes[group] ?? 0;
      groupIndexes[group] = roomIndex + 1;
      const sourceRoom = plan.rooms?.[group]?.[roomIndex];
      if (!sourceRoom) continue;
      const roomOperators = sourceRoom.operators ?? [];
      const sourceOperators = sourceRoom.use_operator_groups
        ? roomOperators
            .map((operator) => typeof operator === "string" ? operator : operator?.name)
            .flatMap((groupName) => groupName ? [groups.get(groupName)] : [])
            .find((operators) => operators && (!owned || operators.every((name) => owned.has(name))))
          ?? roomOperators
            .map((operator) => typeof operator === "string" ? operator : operator?.name)
            .flatMap((groupName) => groupName ? [groups.get(groupName)] : [])
            .find(Boolean)
          ?? []
        : roomOperators;
      const importedProduct = typeof sourceRoom.product === "string"
        ? (room.kind === "factory"
          ? (() => {
              const recipe = sourceRoom.product === "all" ? "all" : factoryRecipeFromMaaProduct(sourceRoom.product);
              return recipe ? { factory: { recipe } } : undefined;
            })()
          : room.kind === "trade_post"
            ? (["Orundum", "Originium Shard", "originium", "开采协力"].includes(sourceRoom.product)
              ? { trade: { order: "originium" as const } }
              : ["LMD", "Gold", "gold", "龙门商法"].includes(sourceRoom.product)
                ? { trade: { order: "gold" as const } }
                : undefined)
            : undefined)
        : undefined;
      const operators = Array.from({ length: manualRoomCapacity(room) }, (_, i) => maaOperatorName(sourceOperators[i] ?? null));
      const autofill = supportsMaaAutofill(room)
        ? sourceRoom.autofill ?? (room.kind === "dormitory")
        : undefined;
      const autofillSlots = supportsMaaAutofill(room)
        ? normalizedAutofillSlots(
            (sourceRoom as { autofill_slots?: unknown }).autofill_slots,
            operators.length,
            operators,
            autofill,
          )
        : [];
      shift.rooms[room.id] = {
        operators,
        ...(group === "recycle" || sourceRoom.use_operator_groups || sourceRoom.candidates || sourceRoom.skip || roomOperators.some(op => typeof op === "object" && op !== null)
          ? { maaSource: { primary: operators.slice(), operators: structuredClone(roomOperators), useGroups: sourceRoom.use_operator_groups,
              candidates: sourceRoom.candidates?.slice(), skip: sourceRoom.skip, kind: group, roomIndex } } : {}),
        ...(typeof autofill === "boolean" ? { autofill } : {}),
        ...(autofillSlots.length ? { autofillSlots } : {}),
        ...(importedProduct ? { product: normalizedManualProduct(room, importedProduct, input.layout) } : {}),
      };
    }
    const target = plan.Fiammetta?.target;
    shift.fiammettaTarget = plan.Fiammetta && plan.Fiammetta.enable !== false
      ? (Array.isArray(target) ? target.find(Boolean) : target) ?? null
      : null;
    const drones = plan.drones;
    if (drones && drones.enable !== false && (drones.room === "trading" || drones.room === "manufacture")) {
      const targetShift = draft.shifts[droneTargetShiftIndex(shiftIndex, draft.shifts.length)];
      if (!targetShift) return;
      targetShift.droneTargetRoomId = input.layout.rooms.filter(
        (room) => MAA_GROUP_BY_ROOM_KIND[room.kind] === drones.room,
      )[drones.index - 1]?.id ?? null;
    }
  });

  if (input.preserveExternalOperators) {
    draft.externalOperatorNames = [...new Set(draft.shifts.flatMap((shift) => [
      ...Object.values(shift.rooms).flatMap((room) => room.operators.flatMap((name) => name ? [name] : [])),
      ...(shift.fiammettaTarget ? [shift.fiammettaTarget] : []),
    ]))];
  }

  const trainingRoom = input.layout.rooms.find((room) => room.kind === "training_room");
  if (trainingRoom) {
    input.trainingRoomShifts?.forEach((trainingShift, shiftIndex) => {
      const shift = draft.shifts[shiftIndex];
      if (!shift) return;
      shift.rooms[trainingRoom.id] = { operators: [trainingShift.trainee, trainingShift.trainer] };
    });
  }
  return draft;
}

export function loadManualScheduleDraft(storage: StorageLike): ManualScheduleDraft | null {
  try {
    const value = JSON.parse(storage.getItem(MANUAL_SCHEDULE_STORAGE_KEY) ?? "null") as unknown;
    if (!value || typeof value !== "object" || !("shifts" in value) || !Array.isArray(value.shifts)) return null;
    const rawShifts = value.shifts.slice(0, MAX_MANUAL_SHIFT_COUNT);
    // The setup minimum applies to new configurations; saved one-shift drafts
    // must remain readable so upgrading cannot discard their assignments.
    if (!rawShifts.length) return null;
    const parsedShifts = rawShifts.map((raw): ManualShift => {
      const candidate = raw && typeof raw === "object" ? raw as Partial<ManualShift> : {};
      const rooms = candidate.rooms && typeof candidate.rooms === "object" && !Array.isArray(candidate.rooms)
        ? Object.fromEntries(Object.entries(candidate.rooms).flatMap(([roomId, assignment]) => {
          if (!assignment || typeof assignment !== "object" || !Array.isArray((assignment as ManualRoomAssignment).operators)) return [];
          const manualSkillEfficiencyPct = Number((assignment as ManualRoomAssignment).manualSkillEfficiencyPct);
          const operators = (assignment as ManualRoomAssignment).operators.map((name) => {
            if (typeof name !== "string") return null;
            const trimmed = name.trim();
            return trimmed.length > 0 ? trimmed : null;
          });
          const autofill = typeof (assignment as ManualRoomAssignment).autofill === "boolean"
            ? (assignment as ManualRoomAssignment).autofill
            : undefined;
          const autofillSlots = normalizedAutofillSlots(
            (assignment as ManualRoomAssignment).autofillSlots,
            5,
            operators,
            autofill,
          );
          const rawProduct = (assignment as ManualRoomAssignment).product;
          const product = rawProduct && typeof rawProduct === "object" && !Array.isArray(rawProduct)
            ? structuredClone(rawProduct)
            : undefined;
          const normalizedAssignment: ManualRoomAssignment = {
            ...(Array.isArray(assignment.maaSource?.primary) ? { maaSource: assignment.maaSource } : {}),
            operators,
            ...(typeof autofill === "boolean" ? { autofill } : {}),
            ...(autofillSlots.length ? { autofillSlots } : {}),
            ...(Number.isFinite(manualSkillEfficiencyPct) && manualSkillEfficiencyPct >= 0
              ? { manualSkillEfficiencyPct: Math.round(manualSkillEfficiencyPct * 100) / 100 }
              : {}),
            ...(product ? { product } : {}),
            ...((assignment as ManualRoomAssignment).implicitDefault === true ? { implicitDefault: true } : {}),
          };
          if (normalizedAssignment.implicitDefault && !isImplicitRoomPlaceholder(normalizedAssignment)) {
            delete normalizedAssignment.implicitDefault;
          }
          return [[roomId, normalizedAssignment]];
        }))
        : {};
      const rawFiammetta = typeof candidate.fiammettaTarget === "string" ? candidate.fiammettaTarget.trim() : "";
      return {
        ...(Array.isArray(candidate.maaTraining) ? { maaTraining: candidate.maaTraining } : {}),
        ...(Array.isArray(candidate.maaGroups) ? { maaGroups: candidate.maaGroups } : {}),
        ...(candidate.emptyRecycle ? { emptyRecycle: true } : {}),
        durationHours: finitePositive(candidate.durationHours, 12),
        rooms,
        fiammettaTarget: rawFiammetta || null,
        droneTargetRoomId: typeof candidate.droneTargetRoomId === "string" ? candidate.droneTargetRoomId : null,
      };
    });
    const normalizedDurations = normalizeManualShiftDurations(parsedShifts.map((shift) => shift.durationHours));
    const shifts = parsedShifts.map((shift, index) => ({ ...shift, durationHours: normalizedDurations[index]! }));
    const activeShift = "activeShift" in value && Number.isInteger(value.activeShift)
      ? Math.max(0, Math.min(shifts.length - 1, Number(value.activeShift)))
      : 0;
    const rawSource = "source" in value && value.source && typeof value.source === "object"
      ? value.source as Partial<ManualScheduleSource>
      : null;
    const source = rawSource?.kind === "calculator"
      && (rawSource.variant === "baseline" || rawSource.variant === "progression-adjusted")
      && typeof rawSource.createdAt === "string"
      && Number.isFinite(Date.parse(rawSource.createdAt))
      ? {
          kind: "calculator" as const,
          variant: rawSource.variant,
          createdAt: new Date(rawSource.createdAt).toISOString(),
        }
      : undefined;
    const rawDormLocks = "dormLocks" in value && Array.isArray(value.dormLocks)
      ? pruneDormLocks(value.dormLocks, shifts)
      : undefined;
    return {
      version: 3,
      scheduleMode: "scheduleMode" in value && value.scheduleMode === "period" ? "period" : "sequential",
      externalOperatorNames: "externalOperatorNames" in value && Array.isArray(value.externalOperatorNames)
        ? value.externalOperatorNames.map((name) => (typeof name === "string" ? name.trim() : "")).filter(Boolean)
        : [],
      startTime: normalizeStartTime("startTime" in value ? value.startTime : null),
      activeShift,
      fiammettaEnabled: "fiammettaEnabled" in value && value.fiammettaEnabled === true,
      ...(rawDormLocks?.length ? { dormLocks: rawDormLocks } : {}),
      shifts,
      ...("maaImport" in value && typeof value.maaImport === "string" ? { maaImport: value.maaImport } : {}),
      ...(source ? { source } : {}),
    };
  } catch {
    return null;
  }
}

export function persistManualScheduleDraft(storage: StorageLike, draft: ManualScheduleDraft): void {
  storage.setItem(MANUAL_SCHEDULE_STORAGE_KEY, JSON.stringify(draft));
}

function resizeMaaImport(raw: string, normalizedDurations: readonly number[]): string | undefined {
  let original: MaaJson;
  let baseline: MaaJson;
  let sourceIndexes: (number | null)[];
  let originalPlanCount: number | undefined;
  let originalShiftCount: number | undefined;
  let shiftCountChanged = false;
  try {
    const record = JSON.parse(raw);
    original = parseMaaScheduleText(JSON.stringify(record.original));
    baseline = parseMaaScheduleText(JSON.stringify(record.baseline));
    const indexes: unknown = record.sourceIndexes;
    if (
      !Array.isArray(indexes)
      || indexes.length !== baseline.plans.length
      || !indexes.every((i) => i === null || (Number.isInteger(i) && i >= 0 && i < original.plans.length))
    ) {
      return raw;
    }
    sourceIndexes = indexes;
    if (
      typeof record.originalPlanCount === "number"
      && Number.isInteger(record.originalPlanCount)
      && record.originalPlanCount >= original.plans.length
    ) {
      originalPlanCount = record.originalPlanCount;
    }
    if (
      typeof record.originalShiftCount === "number"
      && Number.isInteger(record.originalShiftCount)
      && record.originalShiftCount > 0
    ) {
      originalShiftCount = record.originalShiftCount;
    }
    if (record.shiftCountChanged === true) {
      shiftCountChanged = true;
    }
    if (originalShiftCount === undefined && originalPlanCount !== undefined) {
      try {
        const expandedShiftCount = normalizeMaaScheduleForManualImport(original).plans.length;
        if (expandedShiftCount > baseline.plans.length) {
          originalShiftCount = expandedShiftCount;
          shiftCountChanged = true;
        }
      } catch {
        // Ignore malformed period metadata in legacy records.
      }
    }
  } catch {
    return raw;
  }

  const count = normalizedDurations.length;
  if (count === sourceIndexes.length && count === baseline.plans.length) {
    return raw;
  }

  const nextOriginalShiftCount = originalShiftCount ?? baseline.plans.length;
  const nextShiftCountChanged = shiftCountChanged || count !== nextOriginalShiftCount || count !== sourceIndexes.length;

  if (count < sourceIndexes.length) {
    const slicedIndexes = sourceIndexes.slice(0, count);
    const nextBaselinePlans = baseline.plans.slice(0, count);
    const previouslyMapped = new Set(sourceIndexes.filter((i): i is number => typeof i === "number"));
    const stillMapped = new Set(slicedIndexes.filter((i): i is number => typeof i === "number"));
    const droppedOriginalIndexes = new Set([...previouslyMapped].filter((i) => !stillMapped.has(i)));

    const indexRemap = new Map<number, number>();
    const nextOriginalPlans: MaaPlan[] = [];
    original.plans.forEach((plan, oldIndex) => {
      if (droppedOriginalIndexes.has(oldIndex)) return;
      indexRemap.set(oldIndex, nextOriginalPlans.length);
      nextOriginalPlans.push(plan);
    });

    if (nextOriginalPlans.length === 0) return undefined;

    const nextSourceIndexes = slicedIndexes.map((si) => (si === null ? null : (indexRemap.get(si) ?? null)));
    const nextOriginal: MaaJson = { ...original, plans: nextOriginalPlans };
    if (nextOriginalPlans.length !== original.plans.length || nextOriginalPlans.length === count || nextShiftCountChanged) {
      nextOriginal.planTimes = `${nextOriginalPlans.length}班`;
    }
    return JSON.stringify({
      original: nextOriginal,
      baseline: { ...baseline, plans: nextBaselinePlans },
      sourceIndexes: nextSourceIndexes,
      originalPlanCount: originalPlanCount ?? original.plans.length,
      originalShiftCount: nextOriginalShiftCount,
      ...(nextShiftCountChanged ? { shiftCountChanged: true } : {}),
    });
  }

  const nextSourceIndexes: (number | null)[] = [...sourceIndexes];
  const nextBaselinePlans: MaaPlan[] = [...baseline.plans];
  for (let index = sourceIndexes.length; index < count; index += 1) {
    nextSourceIndexes.push(null);
    nextBaselinePlans.push({
      name: `班次 ${index + 1}`,
      duration: Math.round(normalizedDurations[index]! * 60),
      rooms: {},
    });
  }
  return JSON.stringify({
    original,
    baseline: { ...baseline, plans: nextBaselinePlans },
    sourceIndexes: nextSourceIndexes,
    ...(originalPlanCount !== undefined ? { originalPlanCount } : {}),
    originalShiftCount: nextOriginalShiftCount,
    ...(nextShiftCountChanged ? { shiftCountChanged: true } : {}),
  });
}

export function resizeManualScheduleDraft(
  draft: ManualScheduleDraft,
  durations: readonly number[],
  startTime = draft.startTime,
): ManualScheduleDraft {
  const normalizedDurations = normalizeManualShiftDurations(durations);
  const count = normalizedDurations.length;
  const shifts = Array.from({ length: count }, (_, index) => ({
    ...(draft.shifts[index] ?? emptyShift(normalizedDurations[index]!)),
    durationHours: normalizedDurations[index]!,
  }));
  const dormLocks = pruneDormLocks(draft.dormLocks, shifts);
  const maaImport = draft.maaImport ? resizeMaaImport(draft.maaImport, normalizedDurations) : undefined;
  return {
    version: 3,
    scheduleMode: draft.scheduleMode,
    externalOperatorNames: [...draft.externalOperatorNames],
    startTime: normalizeStartTime(startTime),
    activeShift: Math.min(draft.activeShift, shifts.length - 1),
    fiammettaEnabled: draft.fiammettaEnabled,
    ...(dormLocks?.length ? { dormLocks } : {}),
    shifts,
    ...(maaImport ? { maaImport } : {}),
    ...(draft.source ? { source: { ...draft.source } } : {}),
  };
}

export function reconcileManualScheduleDraft(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  operbox?: OperBoxEntry[] | null,
  preserveImportedPositions = Boolean(draft.maaImport),
): ManualScheduleDraft {
  const normalizedExternalNames = [
    ...new Set(draft.externalOperatorNames.map((name) => name.trim()).filter(Boolean)),
  ];
  const owned = operbox ? new Set([
    ...operbox.filter((entry) => entry.own).map((entry) => entry.name.trim()),
    ...normalizedExternalNames,
  ]) : null;
  const normalizedDurations = normalizeManualShiftDurations(draft.shifts.map((shift) => shift.durationHours));
  const reconciled: ManualScheduleDraft = {
    version: 3,
    scheduleMode: draft.scheduleMode === "period" ? "period" : "sequential",
    externalOperatorNames: normalizedExternalNames,
    startTime: normalizeStartTime(draft.startTime),
    activeShift: Math.min(Math.max(0, draft.activeShift), Math.max(0, draft.shifts.length - 1)),
    fiammettaEnabled: draft.fiammettaEnabled === true,
    ...(draft.dormLocks?.length ? { dormLocks: [...draft.dormLocks] } : {}),
    ...(draft.maaImport ? { maaImport: draft.maaImport } : {}),
    ...(draft.source ? { source: { ...draft.source } } : {}),
    shifts: draft.shifts.map((shift, shiftIndex) => {
      const assigned = new Set<string>();
      const rawFiammetta = typeof shift.fiammettaTarget === "string" ? shift.fiammettaTarget.trim() : "";
      return {
        ...(shift.maaTraining ? { maaTraining: structuredClone(shift.maaTraining) } : {}),
        ...(shift.maaGroups ? { maaGroups: structuredClone(shift.maaGroups) } : {}),
        ...(shift.emptyRecycle ? { emptyRecycle: true } : {}),
        durationHours: normalizedDurations[shiftIndex]!,
        fiammettaTarget: rawFiammetta && (!owned || owned.has(rawFiammetta))
          ? rawFiammetta
          : null,
        droneTargetRoomId: layout.rooms.some((room) => (
          room.id === shift.droneTargetRoomId && (room.kind === "trade_post" || room.kind === "factory")
        )) ? shift.droneTargetRoomId : null,
        rooms: Object.fromEntries(manualEditableRooms(layout).flatMap((room): Array<[string, ManualRoomAssignment]> => {
          const assignment = shift.rooms[room.id];
          const capacity = manualRoomCapacity(room);
          if (!assignment || isImplicitRoomPlaceholder(assignment)) {
            if (!draft.maaImport) {
              const product = normalizedManualProduct(room, assignment?.product, layout);
              return [[room.id, {
                operators: Array.from({ length: capacity }, () => null),
                ...(supportsMaaAutofill(room) && room.kind === "dormitory" ? { autofill: true } : {}),
                ...(product ? { product } : {}),
                implicitDefault: true,
              } satisfies ManualRoomAssignment]];
            }
            return [];
          }
          const rawValid = assignment.operators.map((raw) => {
            if (typeof raw !== "string") return null;
            const trimmed = raw.trim();
            if (trimmed.length === 0) return null;
            if (owned && !owned.has(trimmed)) return null;
            return trimmed;
          });
          const validEntries: Array<[number, string]> = [];
          const localSeen = new Set<string>();
          for (let index = 0; index < rawValid.length; index += 1) {
            const name = rawValid[index];
            if (!name) continue;
            if (!preserveImportedPositions && (assigned.has(name) || localSeen.has(name))) continue;
            localSeen.add(name);
            validEntries.push([index, name]);
            if (validEntries.length >= capacity) break;
          }
          for (const [, name] of validEntries) assigned.add(name);

          const preTruncatedSlots = Array.from(
            { length: Math.max(capacity, rawValid.length) },
            () => null as string | null,
          );
          for (const [idx, name] of validEntries) {
            preTruncatedSlots[idx] = name;
          }
          const manualSkillEfficiencyPct = Number(assignment.manualSkillEfficiencyPct);
          const isProductionRoom = room.kind === "trade_post" || room.kind === "factory" || room.kind === "power_plant";
          const product = normalizedManualProduct(room, assignment.product, layout);
          const autofill = supportsMaaAutofill(room)
            ? room.kind === "dormitory"
              ? assignment.autofill ?? true
              : assignment.autofill
            : undefined;
          const kind = MAA_GROUP_BY_ROOM_KIND[room.kind] ?? "control";
          const projected = projectManualRoomOperatorsAndSlots(
            kind,
            preTruncatedSlots,
            capacity,
            assignment.autofillSlots,
            autofill,
          );
          const operators = Array.from(
            { length: capacity },
            (_, index) => projected.positionalOperators[index] ?? null,
          );
          const autofillSlots = supportsMaaAutofill(room) ? projected.autofillSlots : [];
          return [[room.id, {
            ...(assignment.maaSource ? { maaSource: structuredClone(assignment.maaSource) } : {}),
            operators,
            ...(typeof autofill === "boolean" ? { autofill } : {}),
            ...(autofillSlots.length ? { autofillSlots } : {}),
            ...(product ? { product } : {}),
            ...(isProductionRoom && Number.isFinite(manualSkillEfficiencyPct) && manualSkillEfficiencyPct >= 0
              ? { manualSkillEfficiencyPct: Math.round(manualSkillEfficiencyPct * 100) / 100 }
              : {}),
          } satisfies ManualRoomAssignment]];
        })),
      };
    }),
  };
  return withPrunedDormLocks(reconciled, layout, {
    preserveMissingDormShifts: true,
    sourceShifts: draft.shifts,
  });
}

export function manualScheduleDraftContentEqual(
  left: ManualScheduleDraft,
  right: ManualScheduleDraft,
): boolean {
  return canonicalJsonStringify({
    scheduleMode: left.scheduleMode,
    startTime: left.startTime,
    fiammettaEnabled: left.fiammettaEnabled,
    dormLocks: left.dormLocks ?? [],
    shifts: left.shifts,
  }) === canonicalJsonStringify({
    scheduleMode: right.scheduleMode,
    startTime: right.startTime,
    fiammettaEnabled: right.fiammettaEnabled,
    dormLocks: right.dormLocks ?? [],
    shifts: right.shifts,
  });
}

export function findManualOperatorConflict(
  shift: ManualShift,
  operator: string,
  targetRoomId: string,
  targetSlotIndex: number,
): ManualOperatorConflict | null {
  for (const [roomId, assignment] of Object.entries(shift.rooms)) {
    const slotIndex = assignment.operators.findIndex((name, index) => (
      name === operator && (roomId !== targetRoomId || index !== targetSlotIndex)
    ));
    if (slotIndex >= 0) return { roomId, slotIndex };
  }
  return null;
}

export function assignManualOperator(input: {
  draft: ManualScheduleDraft;
  layout: BaseBlueprint;
  shiftIndex: number;
  roomId: string;
  slotIndex: number;
  operator: string | null;
  moveExisting?: boolean;
}): { draft: ManualScheduleDraft; conflict: ManualOperatorConflict | null } {
  const { layout, shiftIndex, roomId, slotIndex, operator } = input;
  const room = manualEditableRooms(layout).find((candidate) => candidate.id === roomId);
  const shift = input.draft.shifts[shiftIndex];
  if (!room || !shift || slotIndex < 0 || slotIndex >= manualRoomCapacity(room)) {
    return { draft: input.draft, conflict: null };
  }
  const currentAssignment = shift.rooms[roomId];
  const currentOperator = currentAssignment?.operators[slotIndex] ?? null;
  if (operator !== null && operator === currentOperator) return { draft: input.draft, conflict: null };

  const conflict = operator ? findManualOperatorConflict(shift, operator, roomId, slotIndex) : null;
  if (conflict?.roomId === roomId) {
    const next = structuredClone(input.draft);
    const assignment = next.shifts[shiftIndex]!.rooms[roomId]!;
    delete assignment.implicitDefault;
    const operators = assignment.operators;
    operators[slotIndex] = operator;
    operators[conflict.slotIndex] = currentOperator;
    assignment.autofillSlots = (assignment.autofillSlots ?? []).filter((index) => index !== slotIndex);
    if (!assignment.autofillSlots.length) delete assignment.autofillSlots;
    return { draft: next, conflict: null };
  }
  if (conflict && !input.moveExisting) return { draft: input.draft, conflict };

  const next = structuredClone(input.draft);
  const nextShift = next.shifts[shiftIndex]!;
  if (conflict) {
    const previous = nextShift.rooms[conflict.roomId];
    if (previous) {
      delete previous.implicitDefault;
      previous.operators[conflict.slotIndex] = null;
    }
  }
  const assignment = nextShift.rooms[roomId] ?? {
    operators: Array.from({ length: manualRoomCapacity(room) }, () => null),
    ...(room.kind === "dormitory" ? { autofill: true } : {}),
  };
  delete assignment.implicitDefault;
  assignment.operators = Array.from(
    { length: manualRoomCapacity(room) },
    (_, index) => index === slotIndex ? operator : assignment.operators[index] ?? null,
  );
  assignment.autofillSlots = (assignment.autofillSlots ?? []).filter((index) => index !== slotIndex);
  if (!assignment.autofillSlots.length) delete assignment.autofillSlots;
  if (room.kind === "dormitory" && operator === null) {
    assignment.autofill = false;
    delete assignment.autofillSlots;
  }
  nextShift.rooms[roomId] = assignment;
  return {
    draft: withPrunedDormLocks(next, layout, {
      preserveMissingDormShifts: true,
      sourceShifts: input.draft.shifts,
    }),
    conflict,
  };
}

export function swapManualOperators(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
  roomId: string,
  firstSlotIndex: number,
  secondSlotIndex: number,
): ManualScheduleDraft {
  const room = manualEditableRooms(layout).find((candidate) => candidate.id === roomId);
  const assignment = draft.shifts[shiftIndex]?.rooms[roomId];
  if (!room || !assignment || firstSlotIndex === secondSlotIndex) return draft;
  if (
    !Number.isInteger(firstSlotIndex)
    || !Number.isInteger(secondSlotIndex)
    || firstSlotIndex < 0
    || secondSlotIndex < 0
    || firstSlotIndex >= manualRoomCapacity(room)
    || secondSlotIndex >= manualRoomCapacity(room)
  ) return draft;
  const next = structuredClone(draft);
  const nextAssignment = next.shifts[shiftIndex]!.rooms[roomId]!;
  delete nextAssignment.implicitDefault;
  const operators = nextAssignment.operators;
  [operators[firstSlotIndex], operators[secondSlotIndex]] = [operators[secondSlotIndex], operators[firstSlotIndex]];
  if (nextAssignment.autofillSlots?.length) {
    const filtered = normalizedAutofillSlots(nextAssignment.autofillSlots, operators.length, operators, nextAssignment.autofill);
    if (filtered.length) nextAssignment.autofillSlots = filtered;
    else delete nextAssignment.autofillSlots;
  }
  return next;
}

export function setManualRoomSkillEfficiency(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
  roomId: string,
  value: number | null,
): ManualScheduleDraft {
  const room = layout.rooms.find((candidate) => candidate.id === roomId);
  if (!room || !draft.shifts[shiftIndex] || (room.kind !== "trade_post" && room.kind !== "factory" && room.kind !== "power_plant")) return draft;
  const next = structuredClone(draft);
  const shift = next.shifts[shiftIndex]!;
  const assignment = shift.rooms[roomId] ?? {
    operators: Array.from({ length: manualRoomCapacity(room) }, () => null),
  };
  delete assignment.implicitDefault;
  if (value === null || !Number.isFinite(value) || value < 0) {
    delete assignment.manualSkillEfficiencyPct;
  } else {
    assignment.manualSkillEfficiencyPct = Math.round(value * 100) / 100;
  }
  shift.rooms[roomId] = assignment;
  return next;
}

export function setManualRoomProduct(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
  roomId: string,
  product: BlueprintRoom["product"],
): ManualScheduleDraft {
  const room = layout.rooms.find((candidate) => candidate.id === roomId);
  const normalized = room ? normalizedManualProduct(room, product, layout) : undefined;
  if (!room || !normalized || !draft.shifts[shiftIndex] || (room.kind !== "trade_post" && room.kind !== "factory")) return draft;
  const next = structuredClone(draft);
  const assignment = next.shifts[shiftIndex]!.rooms[roomId] ?? {
    operators: Array.from({ length: manualRoomCapacity(room) }, () => null),
  };
  delete assignment.implicitDefault;
  assignment.product = normalized;
  next.shifts[shiftIndex]!.rooms[roomId] = assignment;
  return next;
}

export function setManualDormAutofill(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
  roomId: string,
  enabled: boolean,
): ManualScheduleDraft {
  const room = layout.rooms.find((candidate) => candidate.id === roomId && candidate.kind === "dormitory");
  if (!room || !draft.shifts[shiftIndex]) return draft;
  const next = structuredClone(draft);
  const shift = next.shifts[shiftIndex]!;
  const assignment = shift.rooms[roomId] ?? {
    operators: Array.from({ length: manualRoomCapacity(room) }, () => null),
  };
  delete assignment.implicitDefault;
  assignment.autofill = enabled;
  if (!enabled) delete assignment.autofillSlots;
  shift.rooms[roomId] = assignment;
  return next;
}

export function setManualDroneTarget(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
  roomId: string | null,
): ManualScheduleDraft {
  const room = roomId ? layout.rooms.find((candidate) => candidate.id === roomId) : null;
  if (!draft.shifts[shiftIndex] || (room && room.kind !== "trade_post" && room.kind !== "factory")) return draft;
  const next = structuredClone(draft);
  next.shifts[shiftIndex]!.droneTargetRoomId = room?.id ?? null;
  return next;
}

export function clearManualRoom(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
  roomId: string,
): ManualScheduleDraft {
  const room = manualEditableRooms(layout).find((candidate) => candidate.id === roomId);
  if (!room || !draft.shifts[shiftIndex]) return draft;
  const next = structuredClone(draft);
  if (room.kind === "training_room") delete next.shifts[shiftIndex]!.maaTraining;
  if (room.kind === "recycle") delete next.shifts[shiftIndex]!.emptyRecycle;
  const previousProduct = next.shifts[shiftIndex]!.rooms[roomId]?.product;
  next.shifts[shiftIndex]!.rooms[roomId] = {
    operators: Array.from({ length: manualRoomCapacity(room) }, () => null),
    ...(supportsMaaAutofill(room) ? { autofill: false } : {}),
    ...((room.kind === "trade_post" || room.kind === "factory")
      ? { product: previousProduct ? structuredClone(previousProduct) : roomProduct(room) }
      : {}),
  };
  return withPrunedDormLocks(next, layout, {
    preserveMissingDormShifts: true,
    sourceShifts: draft.shifts,
  });
}

export function clearManualShift(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
): ManualScheduleDraft {
  if (!draft.shifts[shiftIndex]) return draft;
  const next = structuredClone(draft);
  const shift = next.shifts[shiftIndex]!;
  shift.droneTargetRoomId = null;
  delete shift.maaTraining;
  delete shift.maaGroups;
  delete shift.emptyRecycle;
  shift.rooms = Object.fromEntries(manualEditableRooms(layout).map((room) => {
    const previousProduct = shift.rooms[room.id]?.product;
    return [room.id, {
      operators: Array.from({ length: manualRoomCapacity(room) }, () => null),
      ...(supportsMaaAutofill(room) ? { autofill: false } : {}),
      ...((room.kind === "trade_post" || room.kind === "factory")
        ? { product: previousProduct ? structuredClone(previousProduct) : roomProduct(room) }
        : {}),
    } satisfies ManualRoomAssignment];
  }));
  return withPrunedDormLocks(next, layout, {
    preserveMissingDormShifts: true,
    sourceShifts: draft.shifts,
  });
}

/** Fill current shift dormitories with previous-shift workers who are off this shift. */
export function restPreviousShiftOperators(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
): ManualScheduleDraft {
  if (shiftIndex <= 0 || !draft.shifts[shiftIndex] || !draft.shifts[shiftIndex - 1]) return draft;
  const previous = draft.shifts[shiftIndex - 1]!;
  const current = draft.shifts[shiftIndex]!;
  const dormitories = layout.rooms.filter((room) => room.kind === "dormitory");
  const workingOperators = (shift: typeof current) => new Set(
    Object.entries(shift.rooms)
      .filter(([roomId]) => layout.rooms.find((room) => room.id === roomId)?.kind !== "dormitory")
      .flatMap(([, assignment]) => assignment?.operators ?? [])
      .filter((name): name is string => Boolean(name)),
  );
  const currentOperators = workingOperators(current);
  const available: string[] = [];
  const seen = new Set<string>();
  for (const [roomId, assignment] of Object.entries(previous.rooms)) {
    if (layout.rooms.find((room) => room.id === roomId)?.kind === "dormitory") continue;
    for (const name of assignment?.operators ?? []) {
      if (name && !currentOperators.has(name) && !seen.has(name)) { seen.add(name); available.push(name); }
    }
  }
  const next = structuredClone(draft);
  let cursor = 0;
  for (const room of dormitories) {
    const count = manualRoomCapacity(room);
    next.shifts[shiftIndex]!.rooms[room.id] = {
      operators: Array.from({ length: count }, () => available[cursor++] ?? null),
      autofill: false,
    };
  }
  return withPrunedDormLocks(next, layout, {
    preserveMissingDormShifts: true,
    sourceShifts: draft.shifts,
  });
}

function maaProduct(room: BlueprintRoom, productOverride?: BlueprintRoom["product"]): string | undefined {
  if (room.kind === "trade_post") {
    const product = productOverride ?? room.product;
    const order = product && "trade" in product ? product.trade.order : "gold";
    return order === "originium" ? "Orundum" : "LMD";
  }
  if (room.kind !== "factory") return undefined;
  const product = productOverride ?? room.product;
  const recipe = product && "factory" in product ? product.factory.recipe : "gold";
  if (recipe === "battle_record") return "Battle Record";
  if (recipe === "originium") return "Originium Shard";
  if (recipe === "all") return "all";
  return "Pure Gold";
}

export function maaOperatorSlotName(entry: string | { name?: string } | null | undefined): string | null {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (entry && typeof entry === "object" && typeof entry.name === "string") {
    const trimmed = entry.name.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

export function sameAssignedSlots(
  left: readonly (string | null | undefined)[],
  right: readonly (string | null | undefined)[],
): boolean {
  const maxLen = Math.max(left.length, right.length);
  for (let index = 0; index < maxLen; index += 1) {
    const l = typeof left[index] === "string" && left[index]!.trim().length > 0 ? left[index]!.trim() : null;
    const r = typeof right[index] === "string" && right[index]!.trim().length > 0 ? right[index]!.trim() : null;
    if (l !== r) return false;
  }
  return true;
}

export function roomGroupConflictsWithAutofillSlots(input: {
  capacity: number;
  groupOperators: readonly (string | { name?: string } | null | undefined)[];
  planGroups?: MaaPlan["groups"];
  autofill?: boolean | null;
  autofillSlots?: readonly number[];
}): boolean {
  if (input.autofill === false || !input.autofillSlots?.length) return false;
  const validSlots = input.autofillSlots.filter(
    (idx) => Number.isInteger(idx) && idx >= 0 && idx < input.capacity,
  );
  if (validSlots.length === 0) return false;
  const groupMap = new Map(
    (input.planGroups ?? [])
      .filter((group) => typeof group?.name === "string" && Array.isArray(group.operators))
      .map((group) => [group.name.trim(), group.operators]),
  );
  const candidateOccupiedSlots = new Set<number>();
  for (const entry of input.groupOperators) {
    const groupName = (typeof entry === "string" ? entry : entry?.name ?? "").trim();
    const members = groupName ? groupMap.get(groupName) : undefined;
    if (!members) continue;
    members.slice(0, input.capacity).forEach((member, idx) => {
      if (maaOperatorSlotName(member)) candidateOccupiedSlots.add(idx);
    });
  }
  return validSlots.some((idx) => candidateOccupiedSlots.has(idx));
}

export function roomGroupConflictsWithDormLocks(input: {
  roomKind: EditableRoom["kind"];
  capacity: number;
  groupOperators: readonly (string | { name?: string } | null | undefined)[];
  planGroups?: MaaPlan["groups"];
  lockedInThisDorm: ReadonlySet<string>;
  allDormLockedInShift: ReadonlySet<string>;
}): boolean {
  if (input.allDormLockedInShift.size === 0 && input.lockedInThisDorm.size === 0) {
    return false;
  }
  const groupNames = input.groupOperators
    .map((entry) => (typeof entry === "string" ? entry : entry?.name ?? "").trim())
    .filter(Boolean);
  if (groupNames.length === 0) return input.roomKind === "dormitory" && input.lockedInThisDorm.size > 0;
  const groupMap = new Map(
    (input.planGroups ?? [])
      .filter((group) => typeof group?.name === "string" && Array.isArray(group.operators))
      .map((group) => [group.name.trim(), group.operators]),
  );
  for (const groupName of groupNames) {
    const members = groupMap.get(groupName);
    if (!members) return true;
    const activeMembers = members
      .slice(0, input.capacity)
      .map((name) => maaOperatorSlotName(name))
      .filter((name): name is string => Boolean(name));
    const allMembers = members
      .map((name) => maaOperatorSlotName(name))
      .filter((name): name is string => Boolean(name));
    if (input.roomKind === "dormitory") {
      for (const locked of input.lockedInThisDorm) {
        if (!activeMembers.includes(locked)) return true;
      }
      for (const member of allMembers) {
        if (input.allDormLockedInShift.has(member) && !input.lockedInThisDorm.has(member)) return true;
      }
    } else {
      for (const member of allMembers) {
        if (input.allDormLockedInShift.has(member)) return true;
      }
    }
  }
  return false;
}

const layoutByGeneratedMaa = new WeakMap<MaaJson, BaseBlueprint>();

export function layoutForGeneratedMaa(maa: MaaJson): BaseBlueprint | undefined {
  return layoutByGeneratedMaa.get(maa);
}

function importedRecycleOperatorsByShift(
  maaImportRaw: string | undefined,
  shiftCount: number,
  roomIndex = 0,
): Array<MaaRoom["operators"] | undefined> {
  const result: Array<MaaRoom["operators"] | undefined> = Array.from({ length: shiftCount }, () => undefined);
  if (!maaImportRaw) return result;
  try {
    const parsed = JSON.parse(maaImportRaw) as {
      original?: { plans?: MaaPlan[] };
      sourceIndexes?: Array<number | null>;
    };
    const origPlans = parsed?.original?.plans;
    const sourceIndexes = parsed?.sourceIndexes;
    if (!Array.isArray(origPlans) || !Array.isArray(sourceIndexes)) return result;
    for (let shiftIndex = 0; shiftIndex < shiftCount; shiftIndex += 1) {
      const si = sourceIndexes[shiftIndex];
      if (typeof si !== "number" || !Number.isInteger(si) || si < 0 || si >= origPlans.length) continue;
      const origRecycle = origPlans[si]?.rooms?.recycle?.[roomIndex];
      if (origRecycle && origRecycle.use_operator_groups !== true && Array.isArray(origRecycle.operators)) {
        result[shiftIndex] = origRecycle.operators;
      }
    }
  } catch {
    // Ignore malformed maaImport metadata here; downloadManualMaa validates it separately.
  }
  return result;
}

export function assignmentMatchesOriginalGroupSelection(
  assignment: ManualRoomAssignment | undefined,
): boolean {
  const source = assignment?.maaSource;
  return Boolean(
    source?.useGroups === true
    && Array.isArray(source.operators)
    && sameAssignedSlots(source.primary, assignment?.operators ?? []),
  );
}

export function projectManualRoomOperatorsAndSlots(
  kind: keyof MaaPlan["rooms"],
  rawOperators: readonly (string | null)[] | undefined,
  capacity: number,
  rawAutofillSlots?: readonly number[],
  autofill?: boolean,
): {
  operators: MaaRoom["operators"];
  positionalOperators: Array<string | null>;
  compactOperators: string[];
  autofillSlots: number[];
  occupiedCount: number;
} {
  const rawSlots = rawOperators ?? [];
  const occupiedEntries: Array<[number, string]> = [];
  rawSlots.forEach((operator, index) => {
    if (typeof operator !== "string") return;
    const trimmed = operator.trim();
    if (trimmed.length > 0) occupiedEntries.push([index, trimmed]);
  });
  const boundedOccupied = occupiedEntries.slice(0, capacity);
  const validAutofillSlots = normalizedAutofillSlots(
    rawAutofillSlots,
    capacity,
    rawSlots,
    autofill,
  );

  const fitsPositionally = boundedOccupied.every(([index]) => index < capacity);
  let positionalOperators: Array<string | null>;
  let remappedAutofillSlots: number[];
  if (fitsPositionally) {
    const maxOcc = boundedOccupied.reduce((max, [index]) => Math.max(max, index + 1), 0);
    positionalOperators = Array.from({ length: maxOcc }, () => null);
    for (const [index, name] of boundedOccupied) {
      positionalOperators[index] = name;
    }
    remappedAutofillSlots = validAutofillSlots;
  } else {
    positionalOperators = boundedOccupied.map(([, name]) => name);
    const used = new Set<number>(Array.from({ length: positionalOperators.length }, (_, i) => i));
    const remap = new Map<number, number>();
    for (const rawIndex of validAutofillSlots) {
      if (rawIndex >= positionalOperators.length && rawIndex < capacity && !used.has(rawIndex)) {
        used.add(rawIndex);
        remap.set(rawIndex, rawIndex);
      }
    }
    for (const rawIndex of validAutofillSlots) {
      if (remap.has(rawIndex)) continue;
      for (let candidate = positionalOperators.length; candidate < capacity; candidate += 1) {
        if (!used.has(candidate)) {
          used.add(candidate);
          remap.set(rawIndex, candidate);
          break;
        }
      }
    }
    remappedAutofillSlots = [...new Set(
      validAutofillSlots.flatMap((rawIndex) => {
        const mapped = remap.get(rawIndex);
        return mapped !== undefined ? [mapped] : [];
      }),
    )].sort((left, right) => left - right);
  }
  const compactOperators = boundedOccupied.map(([, name]) => name);
  return {
    operators: kind === "recycle" ? compactOperators : positionalOperators,
    positionalOperators,
    compactOperators,
    autofillSlots: remappedAutofillSlots,
    occupiedCount: boundedOccupied.length,
  };
}

function maaRoom(
  room: EditableRoom,
  assignment: ManualRoomAssignment | undefined,
  options?: {
    planGroups?: MaaPlan["groups"];
    lockedInThisDorm?: ReadonlySet<string>;
    allDormLockedInShift?: ReadonlySet<string>;
    importedRecycleOperators?: MaaRoom["operators"];
  },
): MaaRoom {
  const capacity = manualRoomCapacity(room);
  const rawSlots = assignment?.operators ?? [];
  const kind = MAA_GROUP_BY_ROOM_KIND[room.kind] ?? "control";
  const projected = projectManualRoomOperatorsAndSlots(
    kind,
    rawSlots,
    capacity,
    assignment?.autofillSlots,
    assignment?.autofill,
  );
  const { positionalOperators, compactOperators, autofillSlots: remappedAutofillSlots, occupiedCount } = projected;

  const product = room.kind === "recycle" ? undefined : maaProduct(manualRoomForShift(room, assignment));
  const source = assignment?.maaSource;
  let keepSelection = Boolean(
    source?.operators && (
      source.useGroups
        ? assignmentMatchesOriginalGroupSelection(assignment)
        : (
            sameAssignedSlots(source.operators.map(maaOperatorSlotName), rawSlots)
            && !source.operators.slice(capacity).some((op) => maaOperatorSlotName(op) !== null)
          )
    ),
  );
  if (keepSelection && source?.useGroups && source.operators) {
    const groupAutofillConflict = roomGroupConflictsWithAutofillSlots({
      capacity,
      groupOperators: source.operators,
      planGroups: options?.planGroups,
      autofill: assignment?.autofill,
      autofillSlots: remappedAutofillSlots,
    });
    const groupDormLockConflict = roomGroupConflictsWithDormLocks({
      roomKind: room.kind,
      capacity,
      groupOperators: source.operators,
      planGroups: options?.planGroups,
      lockedInThisDorm: options?.lockedInThisDorm ?? new Set(),
      allDormLockedInShift: options?.allDormLockedInShift ?? new Set(),
    });
    if (groupAutofillConflict || groupDormLockConflict) {
      keepSelection = false;
    }
  }

  const isDorm = room.kind === "dormitory";
  const hasLockedInDorm = isDorm && (options?.lockedInThisDorm?.size ?? 0) > 0;
  const freeBeds = Math.max(0, capacity - occupiedCount);
  const baseAutofill = assignment?.autofill === true
    || remappedAutofillSlots.length > 0
    || (isDorm && assignment?.autofill !== false);
  const effectiveAutofill = hasLockedInDorm && freeBeds === 0 ? false : baseAutofill;
  const finalAutofillSlots = hasLockedInDorm && freeBeds === 0 ? [] : remappedAutofillSlots;
  const importedRecycleMatches = Boolean(
    !keepSelection
    && room.kind === "recycle"
    && occupiedCount > 0
    && options?.importedRecycleOperators
    && !options.importedRecycleOperators.slice(capacity).some((op) => maaOperatorSlotName(op) !== null)
    && sameAssignedSlots(options.importedRecycleOperators.map(maaOperatorSlotName), rawSlots),
  );

  const filteredCandidates = source?.candidates?.filter((name) => {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed) return false;
    return !options?.allDormLockedInShift?.has(trimmed) || Boolean(options?.lockedInThisDorm?.has(trimmed));
  });

  return {
    operators: keepSelection
      ? structuredClone(source!.operators!)
      : importedRecycleMatches
        ? structuredClone(options!.importedRecycleOperators!)
        : room.kind === "recycle"
          ? compactOperators
          : positionalOperators,
    ...(keepSelection && source?.useGroups ? { use_operator_groups: true } : {}),
    ...(filteredCandidates?.length ? { candidates: filteredCandidates } : {}),
    sort: true,
    skip: source?.skip ?? false,
    autofill: effectiveAutofill,
    ...(room.kind !== "recycle" && finalAutofillSlots.length > 0 ? { autofill_slots: finalAutofillSlots } : {}),
    ...(product ? { product } : {}),
  };
}

export function manualScheduleToMaa(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  fiammettaEnabled: boolean,
  exportCycle = 0,
): MaaJson {
  const cycleIndex = typeof exportCycle === "number" && Number.isInteger(exportCycle) && exportCycle >= 0
    ? exportCycle
    : 0;
  const ranges = manualShiftTimeRanges(draft.startTime, draft.shifts.map((shift) => shift.durationHours));
  const cycleMinutes = ranges.reduce((sum, range) => sum + range.durationMinutes, 0);
  const useDailyPeriods = draft.scheduleMode === "period" && cycleMinutes === MINUTES_PER_DAY;
  const importedRecycleByShift = importedRecycleOperatorsByShift(draft.maaImport, draft.shifts.length);
  const generated: MaaJson = {
    title: `手动排班 · ${layout.template}`,
    description: "由可露希尔基建终端手动排班生成",
    planTimes: `${draft.shifts.length}班`,
    plans: draft.shifts.map((shift, shiftIndex) => {
      const range = ranges[shiftIndex]!;
      const start = parseTime(range.startTime)!;
      const period: MaaPeriod[] = range.durationMinutes >= MINUTES_PER_DAY
        ? [["00:00", "23:59"]]
        : start + range.durationMinutes <= MINUTES_PER_DAY
          ? [[range.startTime, range.endTime]]
          : [[range.startTime, "23:59"], ["00:00", range.endTime]];
      const droneTargetShift = draft.shifts[droneTargetShiftIndex(shiftIndex, draft.shifts.length)];
      const droneRoom = layout.rooms.find((room) => room.id === droneTargetShift?.droneTargetRoomId);
      const droneGroup = droneRoom ? MAA_GROUP_BY_ROOM_KIND[droneRoom.kind] : undefined;
      const droneIndex = droneGroup === "trading" || droneGroup === "manufacture"
        ? layout.rooms.filter((room) => MAA_GROUP_BY_ROOM_KIND[room.kind] === droneGroup).findIndex((room) => room.id === droneRoom?.id) + 1
        : 0;
      const lockedByDormRoom = new Map<string, Set<string>>();
      const allDormLockedInShift = new Set<string>();
      for (const room of layout.rooms) {
        if (room.kind !== "dormitory") continue;
        const locked = new Set<string>();
        for (const op of shift.rooms[room.id]?.operators ?? []) {
          if (typeof op !== "string") continue;
          const trimmed = op.trim();
          if (trimmed.length > 0 && isDormOperatorLocked(draft, shiftIndex, trimmed, cycleIndex)) {
            locked.add(trimmed);
            allDormLockedInShift.add(trimmed);
          }
        }
        lockedByDormRoom.set(room.id, locked);
      }
      const rooms: MaaPlan["rooms"] = {};
      const recyclingRoom = manualEditableRooms(layout).find(room => room.kind === "recycle");
      if (recyclingRoom) {
        const recycling = shift.rooms[recyclingRoom.id];
        if (recycling?.operators.some(Boolean) || recycling?.maaSource || recycling?.autofill || recycling?.autofillSlots?.length) {
          rooms.recycle = [maaRoom(recyclingRoom, recycling, {
            planGroups: shift.maaGroups,
            allDormLockedInShift,
            importedRecycleOperators: !shift.emptyRecycle ? importedRecycleByShift[shiftIndex] : undefined,
          })];
        } else if (shift.emptyRecycle) rooms.recycle = [];
      }
      const trainingRoom = layout.rooms.find(room => room.kind === "training_room");
      const positions = trainingRoom && shift.rooms[trainingRoom.id]?.operators;
      if (positions?.some(Boolean) || shift.maaTraining?.length) {
        const original = shift.maaTraining?.[0];
        const candidates = (value: string | null | undefined, list?: string[]) => {
          const primary = typeof value === "string" ? value.trim() : "";
          if (!primary) return [];
          const seen = new Set<string>([primary]);
          const rest: string[] = [];
          for (const raw of (list ?? []).slice(1)) {
            const name = typeof raw === "string" ? raw.trim() : "";
            if (!name || seen.has(name) || allDormLockedInShift.has(name)) continue;
            seen.add(name);
            rest.push(name);
          }
          return [primary, ...rest];
        };
        rooms.training = [{ operatorsB: candidates(positions?.[0], original?.operatorsB),
          operatorsA: candidates(positions?.[1], original?.operatorsA), ...(original?.skip !== undefined ? { skip: original.skip } : {}) }];
      } else if (shift.maaTraining) rooms.training = [];
      for (const room of layout.rooms) {
        if (room.kind === "recycle") continue;
        const group = MAA_GROUP_BY_ROOM_KIND[room.kind];
        if (!group) continue;
        const groupRooms = rooms[group] ?? [];
        groupRooms.push(maaRoom(room, shift.rooms[room.id], {
          planGroups: shift.maaGroups,
          lockedInThisDorm: lockedByDormRoom.get(room.id),
          allDormLockedInShift,
        }));
        rooms[group] = groupRooms;
      }
      return {
        name: `班次 ${shiftIndex + 1}`,
        ...(shift.maaGroups ? { groups: structuredClone(shift.maaGroups) } : {}),
        ...(useDailyPeriods ? { period } : {}),
        duration: range.durationMinutes,
        rooms,
        Fiammetta: fiammettaEnabled && shift.fiammettaTarget
          ? { enable: true, target: shift.fiammettaTarget, order: "pre" as const }
          : { enable: false, target: "", order: "pre" as const },
        ...(droneIndex > 0 && (droneGroup === "trading" || droneGroup === "manufacture") ? {
          drones: { enable: true, room: droneGroup, index: droneIndex, rule: "all", order: "pre" as const },
        } : {}),
      };
    }),
  };
  layoutByGeneratedMaa.set(generated, layout);
  return generated;
}

export function buildManualEditorRows(input: {
  layout: BaseBlueprint;
  draft: ManualScheduleDraft;
  activeShift: number;
  activePlan: MaaPlan | undefined;
  activeEvaluationShift?: RotationShift;
  activeTrainingRoomShift?: TrainingRoomShift;
  recyclingRoomLevel?: number;
}): RoomRow[] {
  const { layout, draft, activeShift, activePlan, activeEvaluationShift, activeTrainingRoomShift, recyclingRoomLevel = 3 } = input;
  const recycleRoom = layout.rooms.find((room) => room.kind === "recycle");
  const baseRows = planToRows(activePlan, activeEvaluationShift, layout, activeTrainingRoomShift);
  const editableRows = recycleRoom
    ? withRecyclingRoom(baseRows, recycleRoom.level ?? recyclingRoomLevel, recycleRoom.id)
    : baseRows.filter((row) => row.group !== "recycle");
  const editableRooms = manualEditableRooms(layout, recyclingRoomLevel);
  return editableRows.map((row) => {
    const assignment = draft.shifts[activeShift]?.rooms[row.roomId];
    const room = editableRooms.find((candidate) => candidate.id === row.roomId)
      ?? (row.group === "recycle" ? recycleRoom : undefined);
    const capacity = room ? manualRoomCapacity(room) : 0;
    const visibleSlots = row.group === "control" ? 5 : row.group === "trading" || row.group === "manufacture" ? 3 : capacity;
    return {
      ...row,
      ...(row.group === "recycle" ? {
        operators: (assignment?.operators ?? []).filter((name): name is string => Boolean(name)),
        operatorSlots: (assignment?.operators ?? []).flatMap((name) => name ? [{ name, label: name }] : []),
      } : {}),
      ...(row.positionSlots ? {} : {
        slotAssignments: Array.from(
          { length: visibleSlots },
          (_, index) => {
            const name = index < capacity ? assignment?.operators[index] : undefined;
            return name ? { name, label: name } : undefined;
          },
        ),
        unavailableSlotIndices: Array.from({ length: Math.max(0, visibleSlots - capacity) }, (_, index) => capacity + index),
      }),
      autofill: Boolean((room?.kind === "dormitory" ? (assignment?.autofill ?? true) : assignment?.autofill) || assignment?.autofillSlots?.length),
      autofillSlotIndices: assignment?.autofillSlots,
      ...(room?.kind === "trade_post" || room?.kind === "factory" || room?.kind === "power_plant"
        ? { manualSkillEfficiencyPct: assignment?.manualSkillEfficiencyPct }
        : {}),
    };
  });
}
