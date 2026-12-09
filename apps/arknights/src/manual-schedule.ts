import { createLocalizer } from "@riic/arknights-domain/i18n/localize";
import type DurationMessages from "../messages/zh-CN/RotationPresentation.json";
const durationText = createLocalizer<typeof DurationMessages>("RotationPresentation");
import type { AppLocale } from "@riic/contracts/locale";
import type {
  ContractMaaGroup,
  ContractScheduleDraft,
  ContractScheduleExportRoomInput,
  ContractScheduleExportShiftInput,
  ContractScheduleImportContext,
  ContractScheduleModel,
  ContractScheduleShift,
  ContractShiftSlotAssignment,
  ScheduleImportResponse,
} from "@riic/contracts/solver-http";
import type {
  BaseBlueprint,
  BlueprintRoom,
  OperBoxEntry,
} from "@riic/arknights-domain/types";
import {
  DEFAULT_MANUAL_SHIFT_DURATIONS,
  DEFAULT_MANUAL_SHIFT_START_TIME,
  MANUAL_SCHEDULE_STORAGE_KEY,
  MAX_MANUAL_SHIFT_COUNT,
  MIN_MANUAL_SHIFT_COUNT,
} from "./manual-schedule-config.ts";
import { normalizeProductForLevel } from "@riic/arknights-domain/factory-recipes";
import { LEGACY_RECYCLE_ROOM_IDS } from "@riic/arknights-domain/blueprint";
import {
  RECYCLING_ROOM_ID,
  manualEditableRooms,
  withRecyclingRoom,
  type EditableRoom,
} from "./recycling-room.ts";
import { shiftToRows, type RoomRow } from "./schedule.ts";
import {
  applyDormLocks,
  dormLocksAt,
  dormSlotLocksAt,
  readManualDormLocks,
  scheduledShiftWithDormLocks,
  slotLocksToDormLockStrings,
  type ManualDormLock,
} from "./manual-dorm-locks.ts";

export {
  applyDormLocks,
  dormLocksAt,
  dormSlotLocksAt,
  readManualDormLocks,
  scheduledShiftWithDormLocks,
  slotLocksToDormLockStrings,
  type ManualDormLock,
};

export {
  DEFAULT_MANUAL_SHIFT_DURATIONS,
  DEFAULT_MANUAL_SHIFT_START_TIME,
  MANUAL_SCHEDULE_STORAGE_KEY,
  MAX_MANUAL_SHIFT_COUNT,
  MIN_MANUAL_SHIFT_COUNT,
} from "./manual-schedule-config.ts";

export interface ManualRoomAssignment {
  operators: Array<string | null>;
  skillIndexes?: Array<number | null>;
  autofill?: boolean;
  /** Slots explicitly marked as automatic in the editor; MAA exports autofill per room. */
  autofillSlots?: number[];
  candidates?: string[];
  skip?: boolean;
  useGroups?: boolean;
  maaGroupName?: string | null;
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
    && !assignment.candidates?.length
    && assignment.skip !== true
    && assignment.useGroups !== true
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
  name?: string | null;
  periods?: [string, string][];
  maaGroups?: ContractMaaGroup[];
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

export const MANUAL_SCHEDULE_STORAGE_VERSION = 4 as const;

export interface ManualScheduleDraft {
  version: typeof MANUAL_SCHEDULE_STORAGE_VERSION;
  scheduleMode: ManualScheduleMode;
  externalOperatorNames: string[];
  startTime: string;
  activeShift: number;
  fiammettaEnabled: boolean;
  /** 宿舍锁定干员（0-based，例如 `"0:夜莺"` 或 `"0:1:阿米娅"`；缺失或为空表示无锁定）。 */
  dormLocks?: string[];
  /** 前端逐床位宿舍锁（含空床位锁）；不随请求发送给后端契约，只用于本地编辑与回放展示。 */
  dormSlotLocks?: ManualDormLock[];
  shifts: ManualShift[];
  source?: ManualScheduleSource;
  /** Backend-provided roundtrip metadata from /api/schedule/import. */
  importContext?: ContractScheduleImportContext | null;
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
  dormSlotLocks?: readonly ManualDormLock[];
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

function effectiveShiftForDormLocks(
  shift: ManualShift,
  shiftIndex: number,
  slotLocks: readonly ManualDormLock[] | undefined,
): ManualShift {
  if (!slotLocks?.length) return shift;
  const active = slotLocks.filter((lock) => lock.fromShift <= shiftIndex);
  return active.length ? applyDormLocks(shift, active) : shift;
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
  const slotLocks = options?.dormSlotLocks;
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const raw of dormLocks) {
    if (typeof raw !== "string") continue;
    const parsed = parseDormLock(raw);
    if (!parsed) continue;
    if (parsed.shiftIndex !== null) {
      const rawShift = shifts[parsed.shiftIndex];
      if (!rawShift) continue;
      const shift = effectiveShiftForDormLocks(rawShift, parsed.shiftIndex, slotLocks);
      if (layout && !dormOperatorsInShift(shift, layout).has(parsed.operator)) {
        const sourceShift = sourceShifts?.[parsed.shiftIndex];
        const effectiveSource = sourceShift
          ? effectiveShiftForDormLocks(sourceShift, parsed.shiftIndex, slotLocks)
          : undefined;
        const wasPresentInExplicitSourceDorm = effectiveSource
          ? dormOperatorsInShift(effectiveSource, layout).has(parsed.operator)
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
      if (
        layout
        && !shifts.some((rawShift, idx) => dormOperatorsInShift(effectiveShiftForDormLocks(rawShift, idx, slotLocks), layout).has(parsed.operator))
      ) {
        const preservedByMissingDorm = preserveMissingDormShifts && shifts.some((rawShift, idx) => {
          const shift = effectiveShiftForDormLocks(rawShift, idx, slotLocks);
          const sourceShift = sourceShifts?.[idx];
          const effectiveSource = sourceShift
            ? effectiveShiftForDormLocks(sourceShift, idx, slotLocks)
            : undefined;
          const wasPresentInExplicitSourceDorm = effectiveSource
            ? dormOperatorsInShift(effectiveSource, layout).has(parsed.operator)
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
    ...(options?.dormSlotLocks !== undefined
      ? { dormSlotLocks: options.dormSlotLocks }
      : draft.dormSlotLocks?.length
        ? { dormSlotLocks: draft.dormSlotLocks }
        : {}),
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

function reconcileDormSlotLocks(
  slotLocks: readonly ManualDormLock[] | undefined,
  shifts: readonly ManualShift[],
  layout?: BaseBlueprint,
  owned?: ReadonlySet<string> | null,
): ManualDormLock[] | undefined {
  const valid = readManualDormLocks(slotLocks, shifts.length);
  if (!valid.length) return undefined;
  const filtered: ManualDormLock[] = [];
  for (const lock of valid) {
    if (layout) {
      const room = layout.rooms.find((candidate) => candidate.id === lock.roomId && candidate.kind === "dormitory");
      if (!room || lock.slotIndex >= manualRoomCapacity(room)) continue;
    }
    filtered.push({
      ...lock,
      operator: lock.operator && owned && !owned.has(lock.operator) ? null : lock.operator,
    });
  }
  return filtered.length ? filtered : undefined;
}

function unlockDormOperatorAcrossShifts(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  fromShift: number,
  operator: string,
  cycle?: number,
  cycles?: number,
): string[] | undefined {
  let current = draft.dormLocks ?? [];
  if (!current.length) return undefined;
  for (let shiftIndex = fromShift; shiftIndex < draft.shifts.length; shiftIndex += 1) {
    const temp = toggleDormOperatorLock(
      { ...draft, dormLocks: current },
      layout,
      shiftIndex,
      operator,
      cycle,
      cycles,
    );
    current = temp.dormLocks ?? [];
  }
  return current.length ? current : undefined;
}

export function toggleDormOperatorLock(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
  operator: string,
  cycle?: number,
  cycles?: number,
): ManualScheduleDraft {
  const rawShift = draft.shifts[shiftIndex];
  const shift = rawShift ? effectiveShiftForDormLocks(rawShift, shiftIndex, draft.dormSlotLocks) : undefined;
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
          const otherShift = effectiveShiftForDormLocks(draft.shifts[idx]!, idx, draft.dormSlotLocks);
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
  const next = structuredClone(draft);
  if (hasMatchingLock && (cycle === undefined || cycle === 0) && next.dormSlotLocks?.length) {
    const remainingSlotLocks = next.dormSlotLocks.filter(
      (lock) => !(lock.operator === operator && lock.fromShift <= shiftIndex),
    );
    if (remainingSlotLocks.length) next.dormSlotLocks = remainingSlotLocks;
    else delete next.dormSlotLocks;
  }
  const pruned = pruneDormLocks(nextLocks, draft.shifts, layout, {
    preserveMissingDormShifts: true,
    sourceShifts: draft.shifts,
    ...(next.dormSlotLocks?.length ? { dormSlotLocks: next.dormSlotLocks } : {}),
  });
  if (pruned?.length) next.dormLocks = pruned;
  else delete next.dormLocks;
  return next;
}

export function toggleManualDormLock(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  shiftIndex: number,
  roomId: string,
  slotIndex: number,
  cycle?: number,
  cycles?: number,
): ManualScheduleDraft {
  const room = layout.rooms.find((candidate) => candidate.id === roomId && candidate.kind === "dormitory");
  const rawShift = draft.shifts[shiftIndex];
  if (!room || !rawShift || !Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= manualRoomCapacity(room)) {
    return draft;
  }
  const effectiveShift = scheduledShiftWithDormLocks(draft, shiftIndex) ?? rawShift;
  const slotLocks = draft.dormSlotLocks ?? [];
  const matchesBed = (lock: ManualDormLock) => lock.roomId === roomId && lock.slotIndex === slotIndex;
  const activeBedLock = slotLocks.find((lock) => matchesBed(lock) && lock.fromShift <= shiftIndex);
  const currentOperator = effectiveShift.rooms[roomId]?.operators[slotIndex] ?? null;

  if (activeBedLock) {
    const remainingSlotLocks = slotLocks.filter((lock) => !matchesBed(lock));
    const next = structuredClone(draft);
    if (remainingSlotLocks.length) next.dormSlotLocks = remainingSlotLocks;
    else delete next.dormSlotLocks;
    if (activeBedLock.operator) {
      const nextDormLocks = unlockDormOperatorAcrossShifts(
        next,
        layout,
        activeBedLock.fromShift,
        activeBedLock.operator,
        cycle,
        cycles,
      );
      if (nextDormLocks?.length) next.dormLocks = nextDormLocks;
      else delete next.dormLocks;
    }
    return next;
  }

  // If this bed's current operator is locked via string `dormLocks`, toggle that operator lock off cleanly.
  if (currentOperator && isDormOperatorLocked(draft, shiftIndex, currentOperator, cycle ?? 0)) {
    return toggleDormOperatorLock(draft, layout, shiftIndex, currentOperator, cycle, cycles);
  }

  const remainingSlotLocks = slotLocks.filter((lock) => !matchesBed(lock));
  if (currentOperator && remainingSlotLocks.some((lock) => lock.operator === currentOperator)) {
    return draft;
  }

  const next = structuredClone(draft);
  const nextSlotLocks: ManualDormLock[] = [
    ...remainingSlotLocks,
    { roomId, slotIndex, fromShift: shiftIndex, operator: currentOperator },
  ];
  next.dormSlotLocks = nextSlotLocks;

  if (currentOperator) {
    const nextLocks = [...(next.dormLocks ?? [])];
    const targetCycle = cycle ?? 0;
    for (let s = shiftIndex; s < next.shifts.length; s += 1) {
      if (!isDormOperatorLocked({ ...next, dormLocks: nextLocks }, s, currentOperator, targetCycle)) {
        nextLocks.push(cycle !== undefined ? `${cycle}:${s}:${currentOperator}` : formatDormLock(s, currentOperator));
      }
    }
    const pruned = pruneDormLocks(nextLocks, next.shifts, layout, {
      preserveMissingDormShifts: true,
      sourceShifts: next.shifts,
      dormSlotLocks: nextSlotLocks,
    });
    if (pruned?.length) next.dormLocks = pruned;
    else delete next.dormLocks;
  }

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

export function inferCycleCountFromDormLocks(
  dormLocks: readonly string[] | undefined,
  explicitCycles?: number | null,
): number {
  let maxCycleCount = 1;
  if (dormLocks?.length) {
    for (const raw of dormLocks) {
      const parsed = parseDormLock(raw);
      if (parsed?.cycle !== null && parsed?.cycle !== undefined && parsed.cycle >= 0) {
        maxCycleCount = Math.max(maxCycleCount, parsed.cycle + 1);
      }
    }
  }
  const explicit = typeof explicitCycles === "number" && Number.isInteger(explicitCycles) && explicitCycles > 0
    ? explicitCycles
    : 1;
  return Math.min(7, Math.max(1, explicit, maxCycleCount));
}

export type ManualScheduleMode = "sequential" | "period";

export interface ManualOperatorConflict {
  roomId: string;
  slotIndex: number;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function supportsMaaAutofill(room: EditableRoom): boolean {
  return room.kind !== "training_room";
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
    version: MANUAL_SCHEDULE_STORAGE_VERSION,
    scheduleMode,
    externalOperatorNames: [],
    startTime: normalizeStartTime(startTime),
    activeShift: 0,
    fiammettaEnabled: false,
    shifts: normalized.slice(0, MAX_MANUAL_SHIFT_COUNT).map((duration) => emptyShift(finitePositive(duration, 12))),
  };
}

/** Keep quoted URLs and escaped quotes intact when reading an annotated example. */
export function parseScheduleJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, "").replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith("/") ? " " : token));
}

function mapContractExportShiftToManualShift(
  layout: BaseBlueprint,
  sourceShift: ContractScheduleExportShiftInput,
  importMode: boolean,
): ManualShift {
  const editableRooms = manualEditableRooms(layout);
  const roomById = new Map(editableRooms.map((room) => [room.id, room]));
  const rooms: Record<string, ManualRoomAssignment> = {};
  for (const rawRoom of sourceShift.rooms ?? []) {
    const room = roomById.get(rawRoom.room_id);
    if (!room) continue;
    const capacity = manualRoomCapacity(room);
    const rawSlots = rawRoom.slots ?? [];
    const operators = Array.from({ length: capacity }, (_, index) => {
      const op = rawSlots[index]?.operator;
      return typeof op === "string" && op.trim().length > 0 ? op.trim() : null;
    });
    const hasSkillIndexes = rawSlots.some((slot) => typeof slot.skill_index === "number");
    const skillIndexes = hasSkillIndexes
      ? Array.from({ length: capacity }, (_, index) => (
        typeof rawSlots[index]?.skill_index === "number" ? rawSlots[index]!.skill_index! : null
      ))
      : undefined;
    const autofill = supportsMaaAutofill(room) && typeof rawRoom.autofill === "boolean"
      ? rawRoom.autofill
      : undefined;
    const autofillSlots = supportsMaaAutofill(room)
      ? normalizedAutofillSlots(rawRoom.autofill_slots, capacity, operators, autofill)
      : [];
    const product = rawRoom.product ? normalizedManualProduct(room, rawRoom.product, layout) : undefined;
    const manualSkillEfficiencyPct = typeof rawRoom.manual_skill_efficiency_pct === "number"
      && Number.isFinite(rawRoom.manual_skill_efficiency_pct)
      && rawRoom.manual_skill_efficiency_pct >= 0
      ? Math.round(rawRoom.manual_skill_efficiency_pct * 100) / 100
      : undefined;
    rooms[room.id] = {
      operators,
      ...(skillIndexes ? { skillIndexes } : {}),
      ...(typeof autofill === "boolean" ? { autofill } : {}),
      ...(autofillSlots.length ? { autofillSlots } : {}),
      ...(rawRoom.candidates?.length ? { candidates: [...rawRoom.candidates] } : {}),
      ...(typeof rawRoom.skip === "boolean" ? { skip: rawRoom.skip } : {}),
      ...(typeof rawRoom.use_groups === "boolean" ? { useGroups: rawRoom.use_groups } : {}),
      ...(rawRoom.maa_group_name !== undefined ? { maaGroupName: rawRoom.maa_group_name } : {}),
      ...(product ? { product } : {}),
      ...(manualSkillEfficiencyPct !== undefined ? { manualSkillEfficiencyPct } : {}),
    };
  }
  const trainingRoom = layout.rooms.find((room) => room.kind === "training_room");
  if (trainingRoom && sourceShift.training_assist) {
    const existing = rooms[trainingRoom.id]?.operators ?? [null, null];
    if (!existing[1]) {
      rooms[trainingRoom.id] = {
        ...rooms[trainingRoom.id],
        operators: [existing[0] ?? null, sourceShift.training_assist.trim() || null],
      };
    }
  }
  if (!importMode) {
    for (const room of editableRooms) {
      if (!rooms[room.id]) {
        const capacity = manualRoomCapacity(room);
        const product = normalizedManualProduct(room, undefined, layout);
        rooms[room.id] = {
          operators: Array.from({ length: capacity }, () => null),
          ...(supportsMaaAutofill(room) && room.kind === "dormitory" ? { autofill: true } : {}),
          ...(product ? { product } : {}),
          implicitDefault: true,
        };
      }
    }
  }
  return {
    ...(sourceShift.name !== undefined ? { name: sourceShift.name } : {}),
    ...(sourceShift.periods?.length ? { periods: structuredClone(sourceShift.periods) } : {}),
    ...(sourceShift.maa_groups ? { maaGroups: structuredClone(sourceShift.maa_groups) } : {}),
    ...(sourceShift.empty_recycle ? { emptyRecycle: true } : {}),
    durationHours: finitePositive(sourceShift.duration_hours, 12),
    rooms,
    fiammettaTarget: sourceShift.fiammetta_target?.trim() || null,
    droneTargetRoomId: typeof sourceShift.drone_target_room_id === "string" && sourceShift.drone_target_room_id.trim()
      ? sourceShift.drone_target_room_id
      : null,
  };
}

export function createManualScheduleDraftFromImportResponse(
  response: ScheduleImportResponse,
  currentOperbox?: readonly OperBoxEntry[] | null,
): {
  layout: BaseBlueprint;
  draft: ManualScheduleDraft;
  detectedFormat: "maa" | "mower";
  lossyNotes: string[];
} {
  const layout = structuredClone(response.layout) as BaseBlueprint;
  const importedSchedule: ContractScheduleDraft = response.schedule;
  const durations = importedSchedule.shifts.map((shift) => finitePositive(shift.duration_hours, 12));
  const draft = createManualScheduleDraft(
    durations,
    importedSchedule.start_time ?? "",
    importedSchedule.schedule_mode,
  );
  const ownedNames = new Set(
    (currentOperbox ?? []).filter((entry) => entry.own).map((entry) => entry.name.trim()).filter(Boolean),
  );
  const externalSet = new Set<string>(
    (importedSchedule.external_operator_names ?? []).map((name) => name.trim()).filter(Boolean),
  );
  for (const shift of importedSchedule.shifts) {
    for (const room of shift.rooms ?? []) {
      for (const slot of room.slots ?? []) {
        const op = slot.operator?.trim();
        if (op && !ownedNames.has(op)) externalSet.add(op);
      }
    }
    const fiammetta = shift.fiammetta_target?.trim();
    if (fiammetta && !ownedNames.has(fiammetta)) externalSet.add(fiammetta);
    const assist = shift.training_assist?.trim();
    if (assist && !ownedNames.has(assist)) externalSet.add(assist);
  }
  draft.externalOperatorNames = [...externalSet];
  draft.fiammettaEnabled = importedSchedule.shifts.some((shift) => Boolean(shift.fiammetta_target?.trim()));
  if (response.import_context !== undefined) {
    draft.importContext = structuredClone(response.import_context);
  }
  draft.shifts = importedSchedule.shifts.map((shift) => mapContractExportShiftToManualShift(layout, shift, true));
  return {
    layout,
    draft,
    detectedFormat: response.detected_format,
    lossyNotes: [...(response.lossy_notes ?? [])],
  };
}

export function createManualScheduleDraftFromScheduleModel(input: {
  layout: BaseBlueprint;
  schedule: ContractScheduleModel;
  fiammettaEnabled?: boolean;
  source?: ManualScheduleSource;
  ownedOperatorNames?: readonly string[];
  timingOverride?: { scheduleMode: ManualScheduleMode; startTime?: string };
  preserveExternalOperators?: boolean;
}): ManualScheduleDraft {
  const durations = input.schedule.shifts
    .map((shift) => finitePositive(shift.duration_hours, 12))
    .filter((duration) => Number.isFinite(duration) && duration > 0);
  const effectiveDurations = durations.length ? durations : [...DEFAULT_MANUAL_SHIFT_DURATIONS];
  const scheduleMode: ManualScheduleMode = input.timingOverride?.scheduleMode
    ?? input.schedule.schedule_mode
    ?? (input.schedule.shifts.some((shift) => Array.isArray(shift.periods) && shift.periods.length > 0)
      ? "period"
      : "sequential");
  const startTime = input.timingOverride?.startTime
    ?? input.schedule.start_time
    ?? input.schedule.shifts[0]?.periods?.[0]?.[0]
    ?? DEFAULT_MANUAL_SHIFT_START_TIME;
  const draft = createManualScheduleDraft(effectiveDurations, startTime, scheduleMode);
  draft.fiammettaEnabled = input.fiammettaEnabled
    ?? input.schedule.shifts.some((shift) => Boolean(shift.events?.fiammetta_applied || shift.events?.fiammetta_target));
  if (input.source) draft.source = { ...input.source };
  const owned = input.ownedOperatorNames ? new Set(input.ownedOperatorNames) : undefined;
  const editableRooms = manualEditableRooms(input.layout);
  const editableRoomMap = new Map(editableRooms.map((room) => [room.id, room]));

  input.schedule.shifts.forEach((shift, shiftIndex) => {
    const targetShift = draft.shifts[shiftIndex];
    if (!targetShift) return;
    if (shift.name !== undefined) targetShift.name = shift.name;
    if (shift.periods?.length) targetShift.periods = structuredClone(shift.periods);
    if (shift.maa_groups) targetShift.maaGroups = structuredClone(shift.maa_groups);
    if (shift.events?.empty_recycle) targetShift.emptyRecycle = true;
    const fiammetta = shift.events?.fiammetta_target?.trim() || null;
    targetShift.fiammettaTarget = fiammetta && (!owned || owned.has(fiammetta)) ? fiammetta : null;
    const droneRoomId = shift.events?.drone_target_room_id ?? null;
    targetShift.droneTargetRoomId = droneRoomId && input.layout.rooms.some((r) => (
      r.id === droneRoomId && (r.kind === "trade_post" || r.kind === "factory")
    )) ? droneRoomId : null;

    for (const sourceRoom of shift.rooms) {
      const room = editableRoomMap.get(sourceRoom.room_id);
      if (!room) continue;
      const capacity = manualRoomCapacity(room);
      const rawSlots = sourceRoom.slots ?? [];
      const operators = Array.from({ length: capacity }, (_, index) => {
        const op = rawSlots[index]?.operator;
        const name = typeof op === "string" ? op.trim() : "";
        return name && (!owned || owned.has(name)) ? name : null;
      });
      if (room.kind === "training_room" && !operators[1] && shift.events?.training_assist?.trim()) {
        const assist = shift.events.training_assist.trim();
        if (!owned || owned.has(assist)) operators[1] = assist;
      }
      const hasSkillIndexes = rawSlots.some((slot) => typeof slot.skill_index === "number");
      const skillIndexes = hasSkillIndexes
        ? Array.from({ length: capacity }, (_, index) => (
          typeof rawSlots[index]?.skill_index === "number" ? rawSlots[index]!.skill_index! : null
        ))
        : undefined;
      const autofill = supportsMaaAutofill(room)
        ? (typeof sourceRoom.autofill === "boolean" ? sourceRoom.autofill : (room.kind === "dormitory" ? true : undefined))
        : undefined;
      const autofillSlots = supportsMaaAutofill(room)
        ? normalizedAutofillSlots(sourceRoom.autofill_slots, capacity, operators, autofill)
        : [];
      const product = sourceRoom.product ? normalizedManualProduct(room, sourceRoom.product, input.layout) : undefined;
      targetShift.rooms[room.id] = {
        operators,
        ...(skillIndexes ? { skillIndexes } : {}),
        ...(typeof autofill === "boolean" ? { autofill } : {}),
        ...(autofillSlots.length ? { autofillSlots } : {}),
        ...(sourceRoom.candidates?.length ? { candidates: [...sourceRoom.candidates] } : {}),
        ...(typeof sourceRoom.skip === "boolean" ? { skip: sourceRoom.skip } : {}),
        ...(typeof sourceRoom.use_groups === "boolean" ? { useGroups: sourceRoom.use_groups } : {}),
        ...(sourceRoom.maa_group_name !== undefined ? { maaGroupName: sourceRoom.maa_group_name } : {}),
        ...(product ? { product } : {}),
      };
    }
  });

  if (input.schedule.dorm_locks?.length) {
    const pruned = pruneDormLocks(input.schedule.dorm_locks, draft.shifts);
    if (pruned?.length) draft.dormLocks = pruned;
  }

  if (input.preserveExternalOperators) {
    draft.externalOperatorNames = [...new Set(draft.shifts.flatMap((shift) => [
      ...Object.values(shift.rooms).flatMap((room) => room.operators.flatMap((name) => (name ? [name] : []))),
      ...(shift.fiammettaTarget ? [shift.fiammettaTarget] : []),
    ]))];
  }

  return draft;
}

export type ManualScheduleStorageInspection =
  | { kind: "empty" }
  | { kind: "valid"; draft: ManualScheduleDraft }
  | { kind: "legacy_incompatible" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function inspectManualScheduleStorage(storage: Pick<Storage, "getItem">): ManualScheduleStorageInspection {
  let raw: string | null;
  try {
    raw = storage.getItem(MANUAL_SCHEDULE_STORAGE_KEY);
  } catch {
    return { kind: "empty" };
  }
  if (raw === null || raw.trim().length === 0) return { kind: "empty" };

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: "legacy_incompatible" };
  }

  if (!isPlainObject(value) || (value.version !== MANUAL_SCHEDULE_STORAGE_VERSION && value.version !== 3) || !Array.isArray(value.shifts)) {
    return { kind: "legacy_incompatible" };
  }
  if (value.shifts.length === 0 || value.shifts.length > MAX_MANUAL_SHIFT_COUNT) {
    return { kind: "legacy_incompatible" };
  }

  const parsedShifts: ManualShift[] = [];
  for (const rawShift of value.shifts) {
    if (!isPlainObject(rawShift) || !isPlainObject(rawShift.rooms)) {
      return { kind: "legacy_incompatible" };
    }
    if (typeof rawShift.durationHours !== "number" || !Number.isFinite(rawShift.durationHours) || rawShift.durationHours <= 0) {
      return { kind: "legacy_incompatible" };
    }
    const rooms: Record<string, ManualRoomAssignment> = {};
    for (const [roomId, rawAssignment] of Object.entries(rawShift.rooms)) {
      if (!isPlainObject(rawAssignment) || !Array.isArray(rawAssignment.operators)) {
        return { kind: "legacy_incompatible" };
      }
      const legacyMaaSource = isPlainObject(rawAssignment.maaSource) ? rawAssignment.maaSource : null;
      const manualSkillEfficiencyPct = Number(rawAssignment.manualSkillEfficiencyPct);
      const rawOperatorsList = rawAssignment.operators.some((name) => typeof name === "string" && name.trim().length > 0)
        ? rawAssignment.operators
        : Array.isArray(legacyMaaSource?.primary)
          ? legacyMaaSource.primary
          : rawAssignment.operators;
      const operators = rawOperatorsList.map((name) => {
        if (typeof name !== "string") return null;
        const trimmed = name.trim();
        return trimmed.length > 0 ? trimmed : null;
      });
      const autofill = typeof rawAssignment.autofill === "boolean" ? rawAssignment.autofill : undefined;
      const autofillSlots = normalizedAutofillSlots(rawAssignment.autofillSlots, 5, operators, autofill);
      const rawProduct = rawAssignment.product;
      const product = isPlainObject(rawProduct)
        ? structuredClone(rawProduct) as unknown as BlueprintRoom["product"]
        : undefined;
      const skillIndexes = Array.isArray(rawAssignment.skillIndexes)
        ? rawAssignment.skillIndexes.map((item) => (typeof item === "number" && Number.isInteger(item) ? item : null))
        : undefined;
      const rawCandidates = Array.isArray(rawAssignment.candidates)
        ? rawAssignment.candidates
        : Array.isArray(legacyMaaSource?.candidates)
          ? legacyMaaSource.candidates
          : undefined;
      const candidates = rawCandidates
        ? rawCandidates.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : undefined;
      const skip = typeof rawAssignment.skip === "boolean"
        ? rawAssignment.skip
        : typeof legacyMaaSource?.skip === "boolean"
          ? legacyMaaSource.skip
          : undefined;
      const useGroups = typeof rawAssignment.useGroups === "boolean"
        ? rawAssignment.useGroups
        : typeof legacyMaaSource?.useGroups === "boolean"
          ? legacyMaaSource.useGroups
          : undefined;
      const maaGroupName = typeof rawAssignment.maaGroupName === "string" || rawAssignment.maaGroupName === null
        ? rawAssignment.maaGroupName
        : undefined;
      const normalizedAssignment: ManualRoomAssignment = {
        operators,
        ...(skillIndexes ? { skillIndexes } : {}),
        ...(typeof autofill === "boolean" ? { autofill } : {}),
        ...(autofillSlots.length ? { autofillSlots } : {}),
        ...(candidates?.length ? { candidates } : {}),
        ...(typeof skip === "boolean" ? { skip } : {}),
        ...(typeof useGroups === "boolean" ? { useGroups } : {}),
        ...(maaGroupName !== undefined ? { maaGroupName } : {}),
        ...(Number.isFinite(manualSkillEfficiencyPct) && manualSkillEfficiencyPct >= 0
          ? { manualSkillEfficiencyPct: Math.round(manualSkillEfficiencyPct * 100) / 100 }
          : {}),
        ...(product ? { product } : {}),
        ...(rawAssignment.implicitDefault === true ? { implicitDefault: true } : {}),
      };
      if (normalizedAssignment.implicitDefault && !isImplicitRoomPlaceholder(normalizedAssignment)) {
        delete normalizedAssignment.implicitDefault;
      }
      rooms[roomId] = normalizedAssignment;
    }
    for (const legacyId of LEGACY_RECYCLE_ROOM_IDS) {
      const legacyRecycle = rooms[legacyId];
      if (!legacyRecycle) continue;
      rooms[RECYCLING_ROOM_ID] ??= legacyRecycle;
      delete rooms[legacyId];
    }
    if (Array.isArray(rawShift.maaTraining) && !rooms.training_room) {
      const legacyTraining = rawShift.maaTraining[0] as { operatorsA?: unknown; operatorsB?: unknown } | undefined;
      const trainee = Array.isArray(legacyTraining?.operatorsA) && typeof legacyTraining.operatorsA[0] === "string"
        ? legacyTraining.operatorsA[0].trim() || null
        : null;
      const trainer = Array.isArray(legacyTraining?.operatorsB) && typeof legacyTraining.operatorsB[0] === "string"
        ? legacyTraining.operatorsB[0].trim() || null
        : null;
      if (trainee || trainer) {
        rooms.training_room = { operators: [trainee, trainer] };
      }
    }
    const rawFiammetta = typeof rawShift.fiammettaTarget === "string" ? rawShift.fiammettaTarget.trim() : "";
    parsedShifts.push({
      ...(typeof rawShift.name === "string" || rawShift.name === null ? { name: rawShift.name } : {}),
      ...(Array.isArray(rawShift.periods) ? { periods: structuredClone(rawShift.periods) as [string, string][] } : {}),
      ...(Array.isArray(rawShift.maaGroups) ? { maaGroups: structuredClone(rawShift.maaGroups) as ContractMaaGroup[] } : {}),
      ...(rawShift.emptyRecycle ? { emptyRecycle: true } : {}),
      durationHours: finitePositive(rawShift.durationHours, 12),
      rooms,
      fiammettaTarget: rawFiammetta || null,
      droneTargetRoomId: typeof rawShift.droneTargetRoomId === "string" ? rawShift.droneTargetRoomId : null,
    });
  }

  const normalizedDurations = normalizeManualShiftDurations(parsedShifts.map((shift) => shift.durationHours));
  const shifts = parsedShifts.map((shift, index) => ({ ...shift, durationHours: normalizedDurations[index]! }));
  const activeShift = "activeShift" in value && Number.isInteger(value.activeShift)
    ? Math.max(0, Math.min(shifts.length - 1, Number(value.activeShift)))
    : 0;
  const rawSource = isPlainObject(value.source) ? value.source as Partial<ManualScheduleSource> : null;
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
  const rawDormLockStrings: string[] = [];
  const rawDormLockObjects: unknown[] = [];
  if (Array.isArray(value.dormLocks)) {
    for (const entry of value.dormLocks) {
      if (typeof entry === "string") rawDormLockStrings.push(entry);
      else if (isPlainObject(entry)) rawDormLockObjects.push(entry);
    }
  }
  const parsedSlotLocks = readManualDormLocks(
    [
      ...(Array.isArray(value.dormSlotLocks) ? value.dormSlotLocks : []),
      ...rawDormLockObjects,
    ],
    shifts.length,
  );
  const rawDormLocks = pruneDormLocks(
    [...rawDormLockStrings, ...slotLocksToDormLockStrings(parsedSlotLocks, shifts.length)],
    shifts,
    undefined,
    parsedSlotLocks.length ? { dormSlotLocks: parsedSlotLocks } : undefined,
  );
  const importContext = isPlainObject(value.importContext)
    ? structuredClone(value.importContext) as ContractScheduleImportContext
    : value.importContext === null
      ? null
      : undefined;

  return {
    kind: "valid",
    draft: {
      version: MANUAL_SCHEDULE_STORAGE_VERSION,
      scheduleMode: value.scheduleMode === "period" ? "period" : "sequential",
      externalOperatorNames: Array.isArray(value.externalOperatorNames)
        ? value.externalOperatorNames.map((name) => (typeof name === "string" ? name.trim() : "")).filter(Boolean)
        : [],
      startTime: normalizeStartTime(value.startTime),
      activeShift,
      fiammettaEnabled: value.fiammettaEnabled === true,
      ...(rawDormLocks?.length ? { dormLocks: rawDormLocks } : {}),
      ...(parsedSlotLocks.length ? { dormSlotLocks: parsedSlotLocks } : {}),
      shifts,
      ...(importContext !== undefined ? { importContext } : {}),
      ...(source ? { source } : {}),
    },
  };
}

export function loadManualScheduleDraft(storage: StorageLike): ManualScheduleDraft | null {
  const inspected = inspectManualScheduleStorage(storage);
  return inspected.kind === "valid" ? inspected.draft : null;
}

export function persistManualScheduleDraft(storage: StorageLike, draft: ManualScheduleDraft): void {
  storage.setItem(MANUAL_SCHEDULE_STORAGE_KEY, JSON.stringify(draft));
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
  const dormSlotLocks = readManualDormLocks(draft.dormSlotLocks, shifts.length);
  const dormLocks = pruneDormLocks(draft.dormLocks, shifts, undefined, {
    ...(dormSlotLocks.length ? { dormSlotLocks } : {}),
  });
  return {
    version: MANUAL_SCHEDULE_STORAGE_VERSION,
    scheduleMode: draft.scheduleMode,
    externalOperatorNames: [...draft.externalOperatorNames],
    startTime: normalizeStartTime(startTime),
    activeShift: Math.min(draft.activeShift, shifts.length - 1),
    fiammettaEnabled: draft.fiammettaEnabled,
    ...(dormLocks?.length ? { dormLocks } : {}),
    ...(dormSlotLocks.length ? { dormSlotLocks } : {}),
    shifts,
    ...(draft.importContext !== undefined ? { importContext: structuredClone(draft.importContext) } : {}),
    ...(draft.source ? { source: { ...draft.source } } : {}),
  };
}

export function reconcileManualScheduleDraft(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  operbox?: OperBoxEntry[] | null,
  preserveImportedPositions = Boolean(draft.importContext),
): ManualScheduleDraft {
  const normalizedExternalNames = [
    ...new Set(draft.externalOperatorNames.map((name) => name.trim()).filter(Boolean)),
  ];
  const owned = operbox ? new Set([
    ...operbox.filter((entry) => entry.own).map((entry) => entry.name.trim()),
    ...normalizedExternalNames,
  ]) : null;
  const normalizedDurations = normalizeManualShiftDurations(draft.shifts.map((shift) => shift.durationHours));
  const dormSlotLocks = reconcileDormSlotLocks(draft.dormSlotLocks, draft.shifts, layout, owned);
  const reconciled: ManualScheduleDraft = {
    version: MANUAL_SCHEDULE_STORAGE_VERSION,
    scheduleMode: draft.scheduleMode === "period" ? "period" : "sequential",
    externalOperatorNames: normalizedExternalNames,
    startTime: normalizeStartTime(draft.startTime),
    activeShift: Math.min(Math.max(0, draft.activeShift), Math.max(0, draft.shifts.length - 1)),
    fiammettaEnabled: draft.fiammettaEnabled === true,
    ...(draft.dormLocks?.length ? { dormLocks: [...draft.dormLocks] } : {}),
    ...(dormSlotLocks?.length ? { dormSlotLocks } : {}),
    ...(draft.importContext !== undefined ? { importContext: structuredClone(draft.importContext) } : {}),
    ...(draft.source ? { source: { ...draft.source } } : {}),
    shifts: draft.shifts.map((shift, shiftIndex) => {
      const assigned = new Set<string>();
      const rawFiammetta = typeof shift.fiammettaTarget === "string" ? shift.fiammettaTarget.trim() : "";
      return {
        ...(shift.name !== undefined ? { name: shift.name } : {}),
        ...(shift.periods?.length ? { periods: structuredClone(shift.periods) } : {}),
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
          const assignment = shift.rooms[room.id] ?? (
            room.kind === "recycle" && room.id === RECYCLING_ROOM_ID
              ? LEGACY_RECYCLE_ROOM_IDS.map((id) => shift.rooms[id]).find(Boolean)
              : undefined
          );
          const capacity = manualRoomCapacity(room);
          if (!assignment || isImplicitRoomPlaceholder(assignment)) {
            if (!draft.importContext) {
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

          const operators = Array.from({ length: capacity }, () => null as string | null);
          const skillIndexes = assignment.skillIndexes
            ? Array.from({ length: capacity }, () => null as number | null)
            : undefined;
          for (const [idx, name] of validEntries) {
            if (idx < capacity) {
              operators[idx] = name;
              if (skillIndexes && assignment.skillIndexes?.[idx] != null) {
                skillIndexes[idx] = assignment.skillIndexes[idx]!;
              }
            }
          }
          const manualSkillEfficiencyPct = Number(assignment.manualSkillEfficiencyPct);
          const isProductionRoom = room.kind === "trade_post" || room.kind === "factory" || room.kind === "power_plant";
          const product = normalizedManualProduct(room, assignment.product, layout);
          const autofill = supportsMaaAutofill(room)
            ? (room.kind === "dormitory" && !preserveImportedPositions
              ? assignment.autofill ?? true
              : assignment.autofill)
            : undefined;
          const autofillSlots = supportsMaaAutofill(room)
            ? normalizedAutofillSlots(assignment.autofillSlots, capacity, operators, autofill)
            : [];
          return [[room.id, {
            operators,
            ...(skillIndexes && skillIndexes.some((val) => val !== null) ? { skillIndexes } : {}),
            ...(typeof autofill === "boolean" ? { autofill } : {}),
            ...(autofillSlots.length ? { autofillSlots } : {}),
            ...(assignment.candidates?.length ? { candidates: [...assignment.candidates] } : {}),
            ...(typeof assignment.skip === "boolean" ? { skip: assignment.skip } : {}),
            ...(typeof assignment.useGroups === "boolean" ? { useGroups: assignment.useGroups } : {}),
            ...(assignment.maaGroupName !== undefined ? { maaGroupName: assignment.maaGroupName } : {}),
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
    ...(dormSlotLocks?.length ? { dormSlotLocks } : {}),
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
    dormSlotLocks: left.dormSlotLocks ?? [],
    shifts: left.shifts,
  }) === canonicalJsonStringify({
    scheduleMode: right.scheduleMode,
    startTime: right.startTime,
    fiammettaEnabled: right.fiammettaEnabled,
    dormLocks: right.dormLocks ?? [],
    dormSlotLocks: right.dormSlotLocks ?? [],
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
  const slotLocks = dormSlotLocksAt(input.draft, shiftIndex);
  const effectiveShift = scheduledShiftWithDormLocks(input.draft, shiftIndex) ?? shift;
  const currentOperator = effectiveShift.rooms[roomId]?.operators[slotIndex] ?? null;
  if (
    slotLocks.some((lock) => (lock.roomId === roomId && lock.slotIndex === slotIndex) || (operator && lock.operator === operator))
    || (room.kind === "dormitory" && currentOperator !== null && isDormOperatorLocked(input.draft, shiftIndex, currentOperator))
    || (operator !== null && isDormOperatorLocked(input.draft, shiftIndex, operator))
  ) {
    return { draft: input.draft, conflict: null };
  }
  if (operator !== null && operator === currentOperator) return { draft: input.draft, conflict: null };

  const conflict = operator ? findManualOperatorConflict(effectiveShift, operator, roomId, slotIndex) : null;
  const plannedConflict = operator ? findManualOperatorConflict(shift, operator, roomId, slotIndex) : null;
  if (conflict?.roomId === roomId) {
    const next = structuredClone(input.draft);
    const assignment = next.shifts[shiftIndex]!.rooms[roomId]!;
    delete assignment.implicitDefault;
    const operators = assignment.operators;
    operators[slotIndex] = operator;
    operators[conflict.slotIndex] = currentOperator;
    if (assignment.skillIndexes) {
      assignment.skillIndexes[slotIndex] = null;
      assignment.skillIndexes[conflict.slotIndex] = null;
    }
    delete assignment.useGroups;
    delete assignment.maaGroupName;
    delete assignment.candidates;
    delete assignment.skip;
    assignment.autofillSlots = (assignment.autofillSlots ?? []).filter((index) => index !== slotIndex);
    if (!assignment.autofillSlots.length) delete assignment.autofillSlots;
    return { draft: next, conflict: null };
  }
  if (conflict && !input.moveExisting) return { draft: input.draft, conflict };

  const next = structuredClone(input.draft);
  const nextShift = next.shifts[shiftIndex]!;
  if (plannedConflict) {
    const previous = nextShift.rooms[plannedConflict.roomId];
    if (previous) {
      delete previous.implicitDefault;
      previous.operators[plannedConflict.slotIndex] = null;
      if (previous.skillIndexes) previous.skillIndexes[plannedConflict.slotIndex] = null;
      delete previous.useGroups;
      delete previous.maaGroupName;
      delete previous.candidates;
      delete previous.skip;
    }
  }
  const assignment = nextShift.rooms[roomId] ?? {
    operators: Array.from({ length: manualRoomCapacity(room) }, () => null),
    ...(room.kind === "dormitory" ? { autofill: true } : {}),
  };
  delete assignment.implicitDefault;
  delete assignment.useGroups;
  delete assignment.maaGroupName;
  delete assignment.candidates;
  delete assignment.skip;
  if (assignment.skillIndexes) assignment.skillIndexes[slotIndex] = null;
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
  if (room.kind === "dormitory") {
    const slotLocks = dormSlotLocksAt(draft, shiftIndex);
    const locked = [firstSlotIndex, secondSlotIndex].some((slotIndex) => {
      const operator = assignment.operators[slotIndex];
      return slotLocks.some(lock => lock.roomId === roomId && lock.slotIndex === slotIndex)
        || Boolean(operator && isDormOperatorLocked(draft, shiftIndex, operator));
    });
    if (locked) return draft;
  }
  const next = structuredClone(draft);
  const nextAssignment = next.shifts[shiftIndex]!.rooms[roomId]!;
  delete nextAssignment.implicitDefault;
  const operators = nextAssignment.operators;
  [operators[firstSlotIndex], operators[secondSlotIndex]] = [operators[secondSlotIndex], operators[firstSlotIndex]];
  if (nextAssignment.skillIndexes) {
    const firstSkill = nextAssignment.skillIndexes[firstSlotIndex] ?? null;
    const secondSkill = nextAssignment.skillIndexes[secondSlotIndex] ?? null;
    nextAssignment.skillIndexes[firstSlotIndex] = secondSkill;
    nextAssignment.skillIndexes[secondSlotIndex] = firstSkill;
  }
  delete nextAssignment.useGroups;
  delete nextAssignment.maaGroupName;
  delete nextAssignment.candidates;
  delete nextAssignment.skip;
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
  if (room.kind === "recycle") delete next.shifts[shiftIndex]!.emptyRecycle;
  const previous = next.shifts[shiftIndex]!.rooms[roomId];
  const previousProduct = previous?.product;
  const slotLocks = dormSlotLocksAt(draft, shiftIndex);
  const effectivePrevious = scheduledShiftWithDormLocks(draft, shiftIndex)?.rooms[roomId];
  next.shifts[shiftIndex]!.rooms[roomId] = {
    operators: Array.from({ length: manualRoomCapacity(room) }, (_, slotIndex) => {
      const slotLock = slotLocks.find((lock) => lock.roomId === roomId && lock.slotIndex === slotIndex);
      if (slotLock) return slotLock.operator ?? previous?.operators[slotIndex] ?? null;
      const existing = effectivePrevious?.operators[slotIndex] ?? previous?.operators[slotIndex] ?? null;
      if (room.kind === "dormitory" && existing && isDormOperatorLocked(draft, shiftIndex, existing)) {
        return existing;
      }
      return null;
    }),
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
  if (next.importContext) shift.maaGroups = [];
  else delete shift.maaGroups;
  delete shift.emptyRecycle;
  const slotLocks = dormSlotLocksAt(draft, shiftIndex);
  const effectiveShift = scheduledShiftWithDormLocks(draft, shiftIndex) ?? shift;
  shift.rooms = Object.fromEntries(manualEditableRooms(layout).map((room) => {
    const previous = shift.rooms[room.id];
    const previousProduct = previous?.product;
    const effectivePrevious = effectiveShift.rooms[room.id];
    return [room.id, {
      operators: Array.from({ length: manualRoomCapacity(room) }, (_, slotIndex) => {
        const slotLock = slotLocks.find((lock) => lock.roomId === room.id && lock.slotIndex === slotIndex);
        if (slotLock) return slotLock.operator ?? previous?.operators[slotIndex] ?? null;
        const existing = effectivePrevious?.operators[slotIndex] ?? previous?.operators[slotIndex] ?? null;
        if (room.kind === "dormitory" && existing && isDormOperatorLocked(draft, shiftIndex, existing)) {
          return existing;
        }
        return null;
      }),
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
  const previous = scheduledShiftWithDormLocks(draft, shiftIndex - 1)!;
  const current = scheduledShiftWithDormLocks(draft, shiftIndex) ?? draft.shifts[shiftIndex]!;
  const dormitories = layout.rooms.filter((room) => room.kind === "dormitory");
  const workingOperators = (shift: typeof current) => new Set(
    Object.entries(shift.rooms)
      .filter(([roomId]) => layout.rooms.find((room) => room.id === roomId)?.kind !== "dormitory")
      .flatMap(([, assignment]) => assignment?.operators ?? [])
      .filter((name): name is string => Boolean(name)),
  );
  const currentOperators = workingOperators(current);
  const slotLocks = dormSlotLocksAt(draft, shiftIndex);
  for (const { roomId, slotIndex, operator } of slotLocks) {
    if (operator) currentOperators.add(operator);
    const planned = current.rooms[roomId]?.operators[slotIndex];
    if (planned) currentOperators.add(planned);
  }
  for (const op of dormOperatorsInShift(current, layout)) {
    if (isDormOperatorLocked(draft, shiftIndex, op)) currentOperators.add(op);
  }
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
    const rawPrevious = draft.shifts[shiftIndex]!.rooms[room.id];
    next.shifts[shiftIndex]!.rooms[room.id] = {
      operators: Array.from({ length: count }, (_, slotIndex) => {
        const slotLock = slotLocks.find((lock) => lock.roomId === room.id && lock.slotIndex === slotIndex);
        if (slotLock) return slotLock.operator ?? rawPrevious?.operators[slotIndex] ?? null;
        const existing = current.rooms[room.id]?.operators[slotIndex] ?? rawPrevious?.operators[slotIndex] ?? null;
        if (existing && isDormOperatorLocked(draft, shiftIndex, existing)) {
          return existing;
        }
        return available[cursor++] ?? null;
      }),
      autofill: false,
    };
  }
  return withPrunedDormLocks(next, layout, {
    preserveMissingDormShifts: true,
    sourceShifts: draft.shifts,
  });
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

export function buildScheduleExportShiftsInput(
  draft: ManualScheduleDraft,
  layout: BaseBlueprint,
  mode: "schedule" | "efficiency" = "schedule",
): ContractScheduleExportShiftInput[] {
  const hasImportContext = Boolean(draft.importContext);
  const editableRooms = manualEditableRooms(layout);
  const hasRecycleRoom = hasRecycleFacilityInLayout(layout);
  const trainingRoom = layout.rooms.find((room) => room.kind === "training_room");

  return draft.shifts.map((rawShift, shiftIndex) => {
    const shift = draft.dormSlotLocks?.length
      ? applyDormLocks(rawShift, dormSlotLocksAt(draft, shiftIndex))
      : rawShift;
    const rooms: ContractScheduleExportRoomInput[] = [];
    for (const room of editableRooms) {
      const assignment = shift.rooms[room.id];
      if (!assignment) continue;
      const capacity = manualRoomCapacity(room);
      const product = manualRoomForShift(room, assignment).product;
      const isProductionRoom = room.kind === "trade_post" || room.kind === "factory" || room.kind === "power_plant";
      const hasManualPct = mode === "efficiency"
        && isProductionRoom
        && typeof assignment.manualSkillEfficiencyPct === "number"
        && Number.isFinite(assignment.manualSkillEfficiencyPct)
        && assignment.manualSkillEfficiencyPct >= 0;
      const autofillSlots = normalizedAutofillSlots(
        assignment.autofillSlots,
        capacity,
        assignment.operators,
        assignment.autofill,
      );
      const slots: ContractShiftSlotAssignment[] = assignment.operators.slice(0, capacity).map((operator, idx) => ({
        operator: operator ?? null,
        ...(assignment.skillIndexes?.[idx] !== undefined && assignment.skillIndexes[idx] !== null
          ? { skill_index: assignment.skillIndexes[idx] }
          : {}),
      }));
      const hasAnyOperator = assignment.operators.some((op) => typeof op === "string" && op.trim().length > 0);
      const canExplicitlyClearMeta = hasImportContext && room.kind !== "training_room" && (
        room.kind !== "recycle" || hasAnyOperator || Boolean(assignment.candidates?.length) || typeof assignment.skip === "boolean" || typeof assignment.useGroups === "boolean"
      );
      const candidates = assignment.candidates?.length
        ? [...assignment.candidates]
        : canExplicitlyClearMeta
          ? []
          : undefined;
      const skip = typeof assignment.skip === "boolean"
        ? assignment.skip
        : canExplicitlyClearMeta
          ? false
          : undefined;
      const useGroups = typeof assignment.useGroups === "boolean"
        ? assignment.useGroups
        : canExplicitlyClearMeta
          ? false
          : undefined;

      rooms.push({
        room_id: room.id,
        facility: room.kind,
        level: room.level,
        slots,
        ...(typeof assignment.autofill === "boolean" ? { autofill: assignment.autofill } : {}),
        ...(assignment.autofill !== false && autofillSlots.length ? { autofill_slots: autofillSlots } : {}),
        ...(candidates !== undefined ? { candidates } : {}),
        ...(skip !== undefined ? { skip } : {}),
        ...(useGroups !== undefined ? { use_groups: useGroups } : {}),
        ...(assignment.maaGroupName !== undefined ? { maa_group_name: assignment.maaGroupName } : {}),
        ...(product ? { product } : {}),
        ...(hasManualPct ? { manual_skill_efficiency_pct: assignment.manualSkillEfficiencyPct } : {}),
      });
    }

    const trainingAssist = trainingRoom
      ? (shift.rooms[trainingRoom.id]?.operators?.[1]?.trim() || null)
      : null;

    return {
      ...(shift.name !== undefined ? { name: shift.name } : {}),
      ...(shift.periods?.length ? { periods: structuredClone(shift.periods) } : {}),
      duration_hours: shift.durationHours,
      fiammetta_target: shift.fiammettaTarget ?? null,
      drone_target_room_id: shift.droneTargetRoomId ?? null,
      ...(hasRecycleRoom && typeof shift.emptyRecycle === "boolean" ? { empty_recycle: shift.emptyRecycle } : {}),
      ...(trainingAssist ? { training_assist: trainingAssist } : {}),
      ...(shift.maaGroups !== undefined ? { maa_groups: structuredClone(shift.maaGroups) } : hasImportContext ? { maa_groups: [] } : {}),
      rooms,
    };
  });
}

export function scheduleModelToExportShifts(
  schedule: Pick<ContractScheduleModel, "shifts">,
): ContractScheduleExportShiftInput[] {
  return schedule.shifts.map((shift) => ({
    ...(shift.name !== undefined ? { name: shift.name } : {}),
    ...(shift.periods?.length ? { periods: structuredClone(shift.periods) } : {}),
    duration_hours: shift.duration_hours,
    drone_target_room_id: shift.events?.drone_target_room_id ?? null,
    fiammetta_target: shift.events?.fiammetta_target ?? null,
    ...(typeof shift.events?.empty_recycle === "boolean" ? { empty_recycle: shift.events.empty_recycle } : {}),
    ...(shift.events?.training_assist ? { training_assist: shift.events.training_assist } : {}),
    ...(shift.maa_groups ? { maa_groups: structuredClone(shift.maa_groups) } : {}),
    rooms: shift.rooms.map((room) => ({
      room_id: room.room_id,
      facility: room.facility,
      level: room.level,
      slots: structuredClone(room.slots),
      ...(room.autofill !== undefined ? { autofill: room.autofill } : {}),
      ...(room.autofill_slots?.length ? { autofill_slots: [...room.autofill_slots] } : {}),
      ...(room.candidates?.length ? { candidates: [...room.candidates] } : {}),
      ...(room.skip !== undefined ? { skip: room.skip } : {}),
      ...(room.use_groups !== undefined ? { use_groups: room.use_groups } : {}),
      ...(room.maa_group_name !== undefined ? { maa_group_name: room.maa_group_name } : {}),
      ...(room.product !== undefined ? { product: structuredClone(room.product) } : {}),
      ...(typeof room.efficiency?.used_manual_skill_override === "number"
        ? { manual_skill_efficiency_pct: room.efficiency.used_manual_skill_override }
        : {}),
    })),
  }));
}

export function buildManualEditorRows(input: {
  layout: BaseBlueprint;
  draft: ManualScheduleDraft;
  activeShift: number;
  activeEvaluationShift?: ContractScheduleShift;
  activeDormLockCycle?: number | null;
}): RoomRow[] {
  const { layout, draft, activeShift, activeEvaluationShift, activeDormLockCycle = null } = input;
  const recycleRoom = layout.rooms.find((room) => room.kind === "recycle");
  const baseRows = shiftToRows(activeEvaluationShift, layout);
  const editableRows = recycleRoom
    ? withRecyclingRoom(baseRows, recycleRoom.level, recycleRoom.id)
    : baseRows.filter((row) => row.group !== "recycle");
  const editableRooms = manualEditableRooms(layout);
  const effectiveShift = scheduledShiftWithDormLocks(draft, activeShift);
  const activeSlotLocks = dormSlotLocksAt(draft, activeShift);
  const cycleForDisplay = activeDormLockCycle ?? 0;
  return editableRows.map((row) => {
    const assignment = effectiveShift?.rooms[row.roomId] ?? draft.shifts[activeShift]?.rooms[row.roomId];
    const room = editableRooms.find((candidate) => candidate.id === row.roomId)
      ?? (row.group === "recycle" ? recycleRoom : undefined);
    const capacity = room ? manualRoomCapacity(room) : 0;
    const visibleSlots = row.group === "control" ? 5 : row.group === "trading" || row.group === "manufacture" ? 3 : capacity;
    const effectiveRoom = room && room.kind !== "recycle" ? manualRoomForShift(room, assignment) : undefined;
    const effectiveProduct = effectiveRoom?.product;
    const productText = effectiveProduct
      ? ("trade" in effectiveProduct
        ? (effectiveProduct.trade.order === "originium" ? "开采协力" : "龙门商法")
        : effectiveProduct.factory.recipe === "battle_record"
          ? "作战记录"
          : effectiveProduct.factory.recipe === "originium"
            ? "源石碎片"
            : effectiveProduct.factory.recipe === "all"
              ? "由求解器选择"
              : "贵金属")
      : row.product;
    const lockedSlotIndices = row.group === "dormitory"
      ? [...new Set([
          ...activeSlotLocks
            .filter((lock) => lock.roomId === row.roomId && lock.slotIndex < capacity)
            .map((lock) => lock.slotIndex),
          ...(assignment?.operators ?? []).flatMap((op, idx) => (
            op && idx < capacity && isDormOperatorLocked(draft, activeShift, op, cycleForDisplay) ? [idx] : []
          )),
        ])].sort((a, b) => a - b)
      : undefined;
    return {
      ...row,
      ...(effectiveProduct ? { roomProduct: effectiveProduct, product: productText } : {}),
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
      ...(lockedSlotIndices?.length ? { lockedSlotIndices } : {}),
      autofill: Boolean((room?.kind === "dormitory" ? (assignment?.autofill ?? true) : assignment?.autofill) || assignment?.autofillSlots?.length),
      autofillSlotIndices: assignment?.autofillSlots,
      ...(room?.kind === "trade_post" || room?.kind === "factory" || room?.kind === "power_plant"
        ? { manualSkillEfficiencyPct: assignment?.manualSkillEfficiencyPct }
        : {}),
    };
  });
}
