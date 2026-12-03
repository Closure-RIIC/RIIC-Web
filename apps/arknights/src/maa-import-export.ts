import type { BaseBlueprint, MaaJson, MaaPlan, MaaRoom, RoomKind } from "@riic/arknights-domain/types";
import { prepareMaaForExport, sanitizeMaaJson } from "@riic/arknights-domain/maa-safety";
import {
  assignmentMatchesOriginalGroupSelection,
  isDormOperatorLocked,
  isImplicitRoomPlaceholder,
  layoutForGeneratedMaa,
  MAA_GROUP_BY_ROOM_KIND,
  maaOperatorSlotName,
  manualRoomCapacity,
  normalizeMaaScheduleForManualImport,
  parseDormLock,
  parseMaaScheduleText,
  projectManualRoomOperatorsAndSlots,
  roomGroupConflictsWithAutofillSlots,
  roomGroupConflictsWithDormLocks,
  sameAssignedSlots,
  type ManualRoomAssignment,
  type ManualScheduleDraft,
} from "./manual-schedule.ts";
import { manualEditableRooms, RECYCLING_ROOM_ID } from "./recycling-room.ts";

export type MaaExportErrorCode =
  | "INVALID_MAA_IMPORT"
  | "MAA_GROUP_AUTOFILL_CONFLICT"
  | "MAA_GROUP_DORM_LOCK_CONFLICT"
  | "MAA_UNMATCHED_DORM_LOCK";

export type MaaExportErrorDetails = {
  shiftIndex?: number;
  kind?: keyof MaaPlan["rooms"];
  roomIndex?: number;
  operators?: string[];
};

export class MaaExportError extends Error {
  readonly code: MaaExportErrorCode;
  readonly details: MaaExportErrorDetails;

  constructor(
    code: MaaExportErrorCode,
    message: string,
    details: MaaExportErrorDetails = {},
  ) {
    super(message);
    this.name = "MaaExportError";
    this.code = code;
    this.details = details;
  }
}

type ImportRecord = {
  original: MaaJson;
  baseline: MaaJson;
  sourceIndexes: (number | null)[];
  originalPlanCount?: number;
  originalShiftCount?: number;
  shiftCountChanged?: boolean;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const MAA_ROOM_MAX_CAPACITY: Partial<Record<keyof MaaPlan["rooms"], number>> = {
  control: 5,
  dormitory: 5,
  trading: 3,
  manufacture: 3,
  meeting: 2,
  recycle: 2,
  power: 1,
  hire: 1,
  processing: 1,
};

const ROOM_KIND_BY_MAA_GROUP: Partial<Record<keyof MaaPlan["rooms"], RoomKind>> = {
  control: "control_center",
  trading: "trade_post",
  manufacture: "factory",
  power: "power_plant",
  dormitory: "dormitory",
  hire: "office",
  meeting: "meeting_room",
  processing: "workshop",
  recycle: "recycle",
};

export function roomCapacitiesByKind(layout?: BaseBlueprint): Partial<Record<keyof MaaPlan["rooms"], number[]>> {
  if (!layout) return {};
  const capacities: Partial<Record<keyof MaaPlan["rooms"], number[]>> = {};
  for (const room of layout.rooms) {
    const group = MAA_GROUP_BY_ROOM_KIND[room.kind];
    if (!group) continue;
    const list = capacities[group] ?? [];
    list.push(manualRoomCapacity(room));
    capacities[group] = list;
  }
  return capacities;
}

function roomCapacityFor(
  kind: keyof MaaPlan["rooms"],
  index: number,
  capacitiesByKind: Partial<Record<keyof MaaPlan["rooms"], number[]>>,
): number {
  return capacitiesByKind[kind]?.[index] ?? MAA_ROOM_MAX_CAPACITY[kind] ?? 5;
}

function isOccupiedMaaOperator(entry: unknown): boolean {
  if (typeof entry === "string") return entry.trim().length > 0;
  if (entry && typeof entry === "object") {
    const name = (entry as { name?: unknown }).name;
    return typeof name === "string" && name.trim().length > 0;
  }
  return false;
}

function sanitizeRoomAutofillSlots(
  room: MaaRoom,
  capacity: number,
  groups?: MaaPlan["groups"],
): void {
  const roomWithSlots = room as MaaRoom & { autofill_slots?: unknown };
  if (!("autofill_slots" in roomWithSlots)) return;
  if (room.autofill === false || !Array.isArray(roomWithSlots.autofill_slots)) {
    delete roomWithSlots.autofill_slots;
    return;
  }
  const operators = Array.isArray(room.operators) ? room.operators : [];
  let filtered: number[];
  if (room.use_operator_groups === true) {
    const groupMap = new Map(
      (groups ?? [])
        .filter((group) => typeof group?.name === "string" && Array.isArray(group.operators))
        .map((group) => [group.name.trim(), group.operators]),
    );
    const matchedGroups = operators
      .map((entry) => {
        const name = typeof entry === "string" ? entry : (entry && typeof entry === "object" ? (entry as { name?: unknown }).name : undefined);
        return typeof name === "string" ? groupMap.get(name.trim()) : undefined;
      })
      .filter((members): members is string[] => Array.isArray(members));
    filtered = [...new Set(roomWithSlots.autofill_slots.filter((index): index is number => (
      Number.isInteger(index)
      && index >= 0
      && index < capacity
      && (matchedGroups.length === 0 || !matchedGroups.some((members) => isOccupiedMaaOperator(members[index])))
    )))].sort((left, right) => left - right);
  } else {
    filtered = [...new Set(roomWithSlots.autofill_slots.filter((index): index is number => (
      Number.isInteger(index)
      && index >= 0
      && index < capacity
      && !isOccupiedMaaOperator(operators[index])
    )))].sort((left, right) => left - right);
  }
  if (filtered.length > 0) roomWithSlots.autofill_slots = filtered;
  else delete roomWithSlots.autofill_slots;
}

export function sanitizePlanAutofillSlots(
  plan: MaaPlan,
  capacitiesByKind: Partial<Record<keyof MaaPlan["rooms"], number[]>>,
): void {
  for (const kind of Object.keys(plan.rooms) as (keyof MaaPlan["rooms"])[]) {
    if (kind === "training") continue;
    const rooms = plan.rooms[kind];
    if (!Array.isArray(rooms)) continue;
    rooms.forEach((room, index) => {
      sanitizeRoomAutofillSlots(room, roomCapacityFor(kind, index, capacitiesByKind), plan.groups);
    });
  }
}

// Keep the original protocol intent beside the projection: the editor has one selected
// operator per position, while MAA can store several candidates or omit an entire room.
export function rememberMaaImport(original: MaaJson, baseline: MaaJson, sourceIndexes: readonly (number | null)[]): string {
  // The editor can add an empty shift to meet its minimum count. It has no source
  // plan and must not turn into a new MAA plan unless the user actually edits it.
  const indexes = baseline.plans.map((_, i) => sourceIndexes[i] ?? null);
  return JSON.stringify({ original: sanitizeMaaJson(original), baseline, sourceIndexes: indexes } satisfies ImportRecord);
}

export function readMaaImport(text: string): ImportRecord {
  try {
    const record = JSON.parse(text);
    const original = parseMaaScheduleText(JSON.stringify(record.original));
    const baseline = parseMaaScheduleText(JSON.stringify(record.baseline));
    const indexes: unknown = record.sourceIndexes;
    if (Array.isArray(indexes) && indexes.length === baseline.plans.length
      && indexes.every(i => i === null || (Number.isInteger(i) && i >= 0 && i < original.plans.length))) {
      const originalPlanCount = typeof record.originalPlanCount === "number"
        && Number.isInteger(record.originalPlanCount)
        && record.originalPlanCount >= original.plans.length
        ? record.originalPlanCount
        : undefined;
      let originalShiftCount = typeof record.originalShiftCount === "number"
        && Number.isInteger(record.originalShiftCount)
        && record.originalShiftCount > 0
        ? record.originalShiftCount
        : undefined;
      let shiftCountChanged = record.shiftCountChanged === true;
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
      return {
        original,
        baseline,
        sourceIndexes: indexes,
        ...(originalPlanCount !== undefined ? { originalPlanCount } : {}),
        ...(originalShiftCount !== undefined ? { originalShiftCount } : {}),
        ...(shiftCountChanged ? { shiftCountChanged } : {}),
      };
    }
  } catch { /* Report corrupt history consistently for uploaded work files. */ }
  throw new MaaExportError("INVALID_MAA_IMPORT", "作业文件中的 MAA 导入记录无效。");
}

function changedFields<T extends object>(original: T | undefined, before: T | undefined, after: T): T {
  const result = { ...original } as T;
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after)] as (keyof T)[]);
  for (const key of keys) {
    if (same(before?.[key], after[key])) continue;
    if (after[key] === undefined) delete result[key];
    else result[key] = structuredClone(after[key]);
  }
  return result;
}

type OmittedFacilityAction = "preserve" | "delete" | "empty" | "rebuild";

function editedPlan(
  original: MaaPlan,
  before: MaaPlan,
  after: MaaPlan,
  shouldPreserveOriginalRoom?: (
    kind: keyof MaaPlan["rooms"],
    roomIndex: number,
    originalRoom: MaaRoom,
    beforeRoom: MaaRoom | undefined,
    afterRoom: MaaRoom,
  ) => boolean,
  resolveOmittedFacilityAction?: (
    kind: keyof MaaPlan["rooms"],
    beforeRooms: MaaPlan["rooms"][keyof MaaPlan["rooms"]],
    originalRooms: MaaPlan["rooms"][keyof MaaPlan["rooms"]],
    afterRooms: MaaPlan["rooms"][keyof MaaPlan["rooms"]],
  ) => OmittedFacilityAction | undefined,
  options?: {
    preserveFreshBackendCandidates?: boolean;
    rebuildOmittedFacility?: (kind: keyof MaaPlan["rooms"]) => MaaPlan["rooms"][keyof MaaPlan["rooms"]] | undefined;
    shouldPreserveExplicitEmptyCandidates?: (
      kind: keyof MaaPlan["rooms"],
      roomIndex: number,
      originalRoom: MaaRoom,
      beforeRoom: MaaRoom | undefined,
      afterRoom: MaaRoom,
    ) => boolean;
  },
): MaaPlan {
  const preserveFreshBackendCandidates = Boolean(options?.preserveFreshBackendCandidates);
  const rebuildOmittedFacility = options?.rebuildOmittedFacility;
  const result = structuredClone(original);
  if (!same(before.groups, after.groups)) result.groups = after.groups;
  for (const kind of Object.keys(after.rooms) as (keyof MaaPlan["rooms"])[]) {
    const originals = original.rooms[kind];
    const previous = before.rooms[kind];
    const next = after.rooms[kind]!;
    const emptyAction = next.length === 0
      ? resolveOmittedFacilityAction?.(kind, previous, originals, next)
      : undefined;
    if (emptyAction === "preserve") {
      continue;
    }
    if (emptyAction === "delete") {
      delete result.rooms[kind];
      continue;
    }
    if (emptyAction === "empty") {
      Object.assign(result.rooms, { [kind]: [] });
      continue;
    }
    if (emptyAction === "rebuild") {
      const rebuilt = rebuildOmittedFacility?.(kind);
      if (rebuilt) {
        Object.assign(result.rooms, { [kind]: rebuilt });
        continue;
      }
    }
    if (!preserveFreshBackendCandidates && same(previous, next)) continue;
    // Preserve [] and missing keys unless a change actually reaches that facility.
    const rooms = (originals ?? []).slice(0, next.length).map(room => structuredClone(room));
    next.forEach((room, i) => {
      if (!preserveFreshBackendCandidates && same(previous?.[i], room)) return;
      while (rooms.length < i) rooms.push({ skip: true });
      if (
        !preserveFreshBackendCandidates
        && kind !== "training"
        && originals?.[i]
        && isEmptyConcreteProjection(room as MaaRoom)
        && shouldPreserveOriginalRoom?.(
          kind,
          i,
          originals[i] as MaaRoom,
          previous?.[i] as MaaRoom | undefined,
          room as MaaRoom,
        )
      ) {
        return;
      }
      const edited = changedFields(originals?.[i], previous?.[i], room);
      const originalRoom = kind !== "training" ? (originals?.[i] as MaaRoom | undefined) : undefined;
      if (preserveFreshBackendCandidates && kind !== "training") {
        const freshRoom = room as MaaRoom;
        const editedRoom = edited as MaaRoom;
        if (freshRoom.use_operator_groups === true) {
          editedRoom.use_operator_groups = true;
          if (Array.isArray(freshRoom.operators)) {
            editedRoom.operators = structuredClone(freshRoom.operators);
          }
        } else {
          delete editedRoom.use_operator_groups;
          if (
            Array.isArray(freshRoom.operators)
            && !sameAssignedSlots(
              (editedRoom.operators ?? []).map(maaOperatorSlotName),
              freshRoom.operators.map(maaOperatorSlotName),
            )
          ) {
            editedRoom.operators = structuredClone(freshRoom.operators);
          }
        }
        if (freshRoom.skip !== undefined) {
          editedRoom.skip = freshRoom.skip;
        } else {
          delete editedRoom.skip;
        }
        if (Array.isArray(freshRoom.candidates) && freshRoom.candidates.length > 0) {
          editedRoom.candidates = structuredClone(freshRoom.candidates);
        } else if (
          originalRoom
          && options?.shouldPreserveExplicitEmptyCandidates?.(
            kind,
            i,
            originalRoom,
            previous?.[i] as MaaRoom | undefined,
            freshRoom,
          )
        ) {
          editedRoom.candidates = [];
        } else {
          delete editedRoom.candidates;
        }
      } else if (
        "candidates" in edited
        && Array.isArray(edited.candidates)
        && edited.candidates.length === 0
        && !(Array.isArray(originalRoom?.candidates) && originalRoom.candidates.length === 0)
      ) {
        delete edited.candidates;
      }
      if ("candidates" in edited && edited.candidates?.length) edited.autofill = false;
      rooms[i] = edited;
    });
    Object.assign(result.rooms, { [kind]: rooms });
  }
  for (const kind of Object.keys(before.rooms) as (keyof MaaPlan["rooms"])[]) {
    if (!(kind in after.rooms)) {
      const action = resolveOmittedFacilityAction?.(kind, before.rooms[kind], original.rooms[kind], undefined);
      if (action === "preserve") {
        continue;
      }
      if (action === "empty") {
        Object.assign(result.rooms, { [kind]: [] });
        continue;
      }
      if (action === "rebuild") {
        const rebuilt = rebuildOmittedFacility?.(kind);
        if (rebuilt) {
          Object.assign(result.rooms, { [kind]: rebuilt });
          continue;
        }
      }
      delete result.rooms[kind];
    }
  }
  if (!("recycle" in after.rooms) && !("recycle" in before.rooms)) {
    const action = resolveOmittedFacilityAction?.("recycle", undefined, original.rooms.recycle, undefined);
    if (action === "empty") {
      Object.assign(result.rooms, { recycle: [] });
    } else if (action === "rebuild") {
      const rebuilt = rebuildOmittedFacility?.("recycle");
      if (rebuilt) {
        Object.assign(result.rooms, { recycle: rebuilt });
      }
    } else if (action === "delete") {
      delete result.rooms.recycle;
    }
  }
  if (!same(before.Fiammetta, after.Fiammetta)) {
    if (after.Fiammetta) result.Fiammetta = changedFields(original.Fiammetta, before.Fiammetta, after.Fiammetta);
    else delete result.Fiammetta;
  }
  if (!same(before.drones, after.drones)) {
    if (after.drones) result.drones = changedFields(original.drones, before.drones, after.drones);
    else delete result.drones;
  }
  return result;
}

function layoutRoomsByMaaGroup(layout?: BaseBlueprint) {
  const byGroup: Partial<Record<keyof MaaPlan["rooms"], ReturnType<typeof manualEditableRooms>>> = {};
  if (!layout) return byGroup;
  for (const room of manualEditableRooms(layout)) {
    const group = MAA_GROUP_BY_ROOM_KIND[room.kind];
    if (!group) continue;
    const list = byGroup[group] ?? [];
    list.push(room);
    byGroup[group] = list;
  }
  return byGroup;
}

function inferRoomKindFromShiftEntry(
  roomId: string,
  assignment?: ManualRoomAssignment,
): keyof MaaPlan["rooms"] | undefined {
  if (assignment?.maaSource?.kind) return assignment.maaSource.kind;
  if (roomId === "control") return "control";
  if (/^trade_\d+$/.test(roomId)) return "trading";
  if (/^manu_\d+$/.test(roomId)) return "manufacture";
  if (/^power_\d+$/.test(roomId)) return "power";
  if (/^dorm_\d+$/.test(roomId)) return "dormitory";
  if (roomId === "meeting" || /^meeting_\d+$/.test(roomId)) return "meeting";
  if (roomId === "office" || roomId === "hire" || /^office_\d+$/.test(roomId)) return "hire";
  if (roomId === "workshop" || /^workshop_\d+$/.test(roomId)) return "processing";
  if (roomId === RECYCLING_ROOM_ID) return "recycle";
  if (roomId === "training_room") return "training";
  return undefined;
}

function inferRoomIndexFromRoomId(roomId: string): number | undefined {
  const match = /^(?:trade|manu|power|dorm|meeting|office|workshop)_(\d+)$/.exec(roomId);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed - 1 : undefined;
}

function hasDormLocksForShift(
  draft: ManualScheduleDraft,
  shiftIndex: number,
  exportCycle = 0,
): boolean {
  if (!draft.dormLocks?.length) return false;
  return draft.dormLocks.some((raw) => {
    if (typeof raw !== "string") return false;
    const parsed = parseDormLock(raw);
    return Boolean(
      parsed
      && (parsed.cycle === null || parsed.cycle === exportCycle)
      && (parsed.shiftIndex === null || parsed.shiftIndex === shiftIndex),
    );
  });
}

function explicitShiftDormLockedOperators(
  draft: ManualScheduleDraft,
  shiftIndex: number,
  exportCycle = 0,
): { perShift: Set<string>; global: Set<string> } {
  const perShift = new Set<string>();
  const global = new Set<string>();
  for (const raw of draft.dormLocks ?? []) {
    if (typeof raw !== "string") continue;
    const parsed = parseDormLock(raw);
    if (!parsed) continue;
    if (parsed.cycle !== null && parsed.cycle !== exportCycle) continue;
    if (parsed.shiftIndex === shiftIndex) {
      perShift.add(parsed.operator);
    } else if (parsed.shiftIndex === null) {
      global.add(parsed.operator);
    }
  }
  return { perShift, global };
}

type WithoutLayoutDormResolution = {
  maxDormCount: number;
  verifiedByIdx: Map<number, { roomId: string; assignment: ManualRoomAssignment }>;
  matchedRoomIds: Set<string>;
};

function minimumDormCountWithoutLayout(
  draft: ManualScheduleDraft,
  plans: readonly (MaaPlan | undefined)[],
): number {
  const explicitShiftDormCount = draft.shifts.reduce((max, candidateShift) => {
    const count = Object.entries(candidateShift.rooms).filter(([id, entry]) => (
      inferRoomKindFromShiftEntry(id, entry) === "dormitory" && !isImplicitRoomPlaceholder(entry)
    )).length;
    return Math.max(max, count);
  }, 0);
  return Math.max(
    explicitShiftDormCount,
    ...plans.map((candidatePlan) => candidatePlan?.rooms.dormitory?.length ?? 0),
  );
}

function resolveDormAssignmentsWithoutLayout(
  draft: ManualScheduleDraft,
  shift: ManualScheduleDraft["shifts"][number] | undefined,
  shiftIndex: number,
  currentPlan: MaaPlan | undefined,
  extraPlans: readonly (MaaPlan | undefined)[],
  minimumDormCount = 0,
): WithoutLayoutDormResolution {
  const currentDorms = currentPlan?.rooms.dormitory ?? [];
  const maxDormCount = Math.max(
    minimumDormCount,
    currentDorms.length,
    ...extraPlans.map((candidatePlan) => candidatePlan?.rooms.dormitory?.length ?? 0),
  );
  if (shift) {
    for (const entry of Object.values(shift.rooms)) {
      if (entry.maaSource?.kind !== "dormitory") continue;
      const rawIndex = entry.maaSource.roomIndex;
      if (rawIndex === undefined) continue;
      if (
        typeof rawIndex !== "number"
        || !Number.isInteger(rawIndex)
        || rawIndex < 0
        || rawIndex >= maxDormCount
      ) {
        throw new MaaExportError(
          "MAA_UNMATCHED_DORM_LOCK",
          `班次 ${shiftIndex + 1} 的宿舍来源索引无效或超出可验证范围，无法在缺少完整排班布局时安全导出 MAA；请补全排班布局后重试。`,
          {
            shiftIndex,
            kind: "dormitory",
            ...(typeof rawIndex === "number" && Number.isFinite(rawIndex) ? { roomIndex: rawIndex } : {}),
          },
        );
      }
    }
  }
  const verifiedByIdx = new Map<number, { roomId: string; assignment: ManualRoomAssignment }>();
  const matchedRoomIds = new Set<string>();
  if (!shift || maxDormCount === 0) {
    return { maxDormCount, verifiedByIdx, matchedRoomIds };
  }

  for (let idx = 0; idx < maxDormCount; idx += 1) {
    const room = currentDorms[idx];
    const matched = findShiftAssignmentEntryWithoutLayout(
      draft,
      shift,
      "dormitory",
      idx,
      room?.use_operator_groups ? room.operators : undefined,
      currentPlan,
      new Set(),
      extraPlans,
      maxDormCount,
    );
    if (matched && !matchedRoomIds.has(matched.roomId)) {
      verifiedByIdx.set(idx, matched);
      matchedRoomIds.add(matched.roomId);
    }
  }

  // If all but one dorm slot are verified and every dorm slot in the base is accounted for in shift.rooms,
  // uniquely pair the sole remaining dorm entry with the sole remaining slot (without trusting currentDorms operators).
  const anyShiftHasUnknown = draft.shifts.some((candidateShift) => (
    Object.entries(candidateShift.rooms).some(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === undefined)
  ));
  if (!anyShiftHasUnknown && maxDormCount >= 2 && verifiedByIdx.size === maxDormCount - 1) {
    const dormEntries = Object.entries(shift.rooms).filter(([id, entry]) => (
      inferRoomKindFromShiftEntry(id, entry) === "dormitory"
    ));
    const distinctShiftDormRoomIds = new Set<string>();
    let maxShiftDormCount = 0;
    for (const candidateShift of draft.shifts) {
      let count = 0;
      for (const [id, entry] of Object.entries(candidateShift.rooms)) {
        if (inferRoomKindFromShiftEntry(id, entry) === "dormitory") {
          distinctShiftDormRoomIds.add(id);
          count += 1;
        }
      }
      maxShiftDormCount = Math.max(maxShiftDormCount, count);
    }
    if (
      dormEntries.length === maxDormCount
      && maxShiftDormCount <= maxDormCount
      && distinctShiftDormRoomIds.size <= maxDormCount
    ) {
      const unmatchedIndices: number[] = [];
      for (let idx = 0; idx < maxDormCount; idx += 1) {
        if (!verifiedByIdx.has(idx)) unmatchedIndices.push(idx);
      }
      const unmatchedEntries = dormEntries.filter(([id]) => !matchedRoomIds.has(id));
      if (unmatchedIndices.length === 1 && unmatchedEntries.length === 1) {
        const onlyIdx = unmatchedIndices[0]!;
        const [onlyRoomId, onlyEntry] = unmatchedEntries[0]!;
        const targetPlanDorm = currentDorms[onlyIdx];
        const sourceConflict = Boolean(
          (onlyEntry.maaSource?.kind !== undefined && onlyEntry.maaSource.kind !== "dormitory")
          || (onlyEntry.maaSource?.roomIndex !== undefined && onlyEntry.maaSource.roomIndex !== onlyIdx)
          || onlyEntry.maaSource?.useGroups,
        );
        if (targetPlanDorm && !targetPlanDorm.use_operator_groups && !sourceConflict && !isImplicitRoomPlaceholder(onlyEntry)) {
          verifiedByIdx.set(onlyIdx, { roomId: onlyRoomId, assignment: onlyEntry });
          matchedRoomIds.add(onlyRoomId);
        }
      }
    }
  }

  return { maxDormCount, verifiedByIdx, matchedRoomIds };
}

function lockedDormOperatorsForShift(
  draft: ManualScheduleDraft,
  shiftIndex: number,
  currentPlan: MaaPlan | undefined,
  layout?: BaseBlueprint,
  extraPlans: readonly (MaaPlan | undefined)[] = [],
  withoutLayoutResolution?: WithoutLayoutDormResolution,
  exportCycle = 0,
  minimumDormCount = 0,
): { lockedByDormIndex: Set<string>[]; allDormLocked: Set<string>; unmatchedDormLocked: Set<string> } {
  const allDormLocked = new Set<string>();
  const lockedByDormIndex: Set<string>[] = [];
  if (!hasDormLocksForShift(draft, shiftIndex, exportCycle)) {
    return { lockedByDormIndex, allDormLocked, unmatchedDormLocked: new Set<string>() };
  }
  const shift = draft.shifts[shiftIndex];
  const { perShift, global } = explicitShiftDormLockedOperators(draft, shiftIndex, exportCycle);
  const dormRooms = layout?.rooms.filter((room) => room.kind === "dormitory") ?? [];
  if (dormRooms.length > 0 && shift) {
    const ownersByOperator = new Map<string, Set<number>>();
    let allDormRoomsExplicit = true;
    dormRooms.forEach((room, idx) => {
      lockedByDormIndex[idx] = new Set<string>();
      const entry = shift.rooms[room.id];
      if (!entry || isImplicitRoomPlaceholder(entry)) {
        allDormRoomsExplicit = false;
      }
      for (const op of entry?.operators ?? []) {
        if (typeof op !== "string") continue;
        const trimmed = op.trim();
        if (!trimmed || !isDormOperatorLocked(draft, shiftIndex, trimmed, exportCycle)) continue;
        allDormLocked.add(trimmed);
        const owners = ownersByOperator.get(trimmed) ?? new Set<number>();
        owners.add(idx);
        ownersByOperator.set(trimmed, owners);
      }
    });
    for (const name of perShift) {
      allDormLocked.add(name);
    }
    for (const name of global) {
      allDormLocked.add(name);
    }
    const unmatchedDormLocked = new Set<string>();
    for (const name of allDormLocked) {
      const owners = ownersByOperator.get(name);
      if (owners && owners.size === 1) {
        const [onlyIdx] = [...owners];
        lockedByDormIndex[onlyIdx!]!.add(name);
      } else if (
        perShift.has(name)
        || (owners && owners.size > 1)
        || !allDormRoomsExplicit
      ) {
        unmatchedDormLocked.add(name);
      }
    }
    return { lockedByDormIndex, allDormLocked, unmatchedDormLocked };
  }

  const resolution = withoutLayoutResolution ?? resolveDormAssignmentsWithoutLayout(
    draft,
    shift,
    shiftIndex,
    currentPlan,
    extraPlans,
    minimumDormCount,
  );
  for (let idx = 0; idx < resolution.maxDormCount; idx += 1) {
    lockedByDormIndex[idx] = new Set<string>();
  }
  const ownersByOperator = new Map<string, Set<number>>();
  for (const [idx, { assignment }] of resolution.verifiedByIdx.entries()) {
    for (const op of assignment.operators) {
      if (typeof op !== "string") continue;
      const trimmed = op.trim();
      if (!trimmed || !isDormOperatorLocked(draft, shiftIndex, trimmed, exportCycle)) continue;
      allDormLocked.add(trimmed);
      const owners = ownersByOperator.get(trimmed) ?? new Set<number>();
      owners.add(idx);
      ownersByOperator.set(trimmed, owners);
    }
  }

  const unmatchedDormEntriesWithLocked = new Set<string>();
  if (shift) {
    for (const [roomId, assignment] of Object.entries(shift.rooms)) {
      const inferredKind = inferRoomKindFromShiftEntry(roomId, assignment);
      if (inferredKind !== undefined && inferredKind !== "dormitory") continue;
      const isVerifiedDorm = resolution.matchedRoomIds.has(roomId);
      for (const op of assignment.operators) {
        if (typeof op !== "string") continue;
        const trimmed = op.trim();
        if (!trimmed || !isDormOperatorLocked(draft, shiftIndex, trimmed, exportCycle)) continue;
        allDormLocked.add(trimmed);
        if (!isVerifiedDorm) {
          unmatchedDormEntriesWithLocked.add(trimmed);
        }
      }
    }
  }
  for (const name of perShift) {
    allDormLocked.add(name);
  }
  for (const name of global) {
    allDormLocked.add(name);
  }

  const anyShiftHasUnknownRoom = draft.shifts.some((candidateShift) => (
    Object.entries(candidateShift.rooms).some(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === undefined)
  ));
  const distinctShiftDormRoomIds = new Set<string>();
  for (const candidateShift of draft.shifts) {
    for (const [id, entry] of Object.entries(candidateShift.rooms)) {
      if (inferRoomKindFromShiftEntry(id, entry) === "dormitory") {
        distinctShiftDormRoomIds.add(id);
      }
    }
  }
  const allShiftDormEntriesMatched = shift
    ? Object.entries(shift.rooms).every(([id, entry]) => (
        inferRoomKindFromShiftEntry(id, entry) !== "dormitory"
        || (resolution.matchedRoomIds.has(id) && !isImplicitRoomPlaceholder(entry))
      ))
    : false;
  const allKnownDormsMatchedInShift = [...distinctShiftDormRoomIds].every((id) => resolution.matchedRoomIds.has(id));
  const allVerifiedNonPlaceholder = [...resolution.verifiedByIdx.values()].every(
    ({ assignment }) => !isImplicitRoomPlaceholder(assignment),
  );
  const allDormDeterminedWithoutLayout = Boolean(
    shift
    && resolution.maxDormCount > 0
    && resolution.verifiedByIdx.size === resolution.maxDormCount
    && !anyShiftHasUnknownRoom
    && allShiftDormEntriesMatched
    && allKnownDormsMatchedInShift
    && allVerifiedNonPlaceholder,
  );

  const unmatchedDormLocked = new Set<string>();
  for (const name of allDormLocked) {
    const owners = ownersByOperator.get(name);
    if (!unmatchedDormEntriesWithLocked.has(name) && owners && owners.size === 1) {
      const [onlyIdx] = [...owners];
      lockedByDormIndex[onlyIdx!]!.add(name);
    } else if (
      unmatchedDormEntriesWithLocked.has(name)
      || perShift.has(name)
      || (owners && owners.size > 1)
      || !allDormDeterminedWithoutLayout
    ) {
      unmatchedDormLocked.add(name);
    }
  }
  return { lockedByDormIndex, allDormLocked, unmatchedDormLocked };
}

export type DownloadManualMaaOptions = {
  preserveFreshBackendCandidates?: boolean;
};

function isEmptyConcreteProjection(room: MaaRoom | undefined): boolean {
  if (!room || room.use_operator_groups === true) return false;
  if (Array.isArray(room.operators) && room.operators.some(isOccupiedMaaOperator)) return false;
  if (Array.isArray(room.candidates) && room.candidates.length > 0) return false;
  const autofillSlots = (room as MaaRoom & { autofill_slots?: unknown }).autofill_slots;
  if (Array.isArray(autofillSlots) && autofillSlots.length > 0) return false;
  return true;
}

function resolveRoomCandidates(input: {
  roomCandidates: MaaRoom["candidates"] | undefined;
  locatedAssignment: ManualRoomAssignment | undefined;
  preserveFreshBackendCandidates: boolean;
  allDormLocked: ReadonlySet<string>;
  lockedInThisRoom: ReadonlySet<string>;
}): string[] {
  const { roomCandidates, locatedAssignment, preserveFreshBackendCandidates, allDormLocked, lockedInThisRoom } = input;
  const rawCandidates = preserveFreshBackendCandidates
    ? (roomCandidates ?? [])
    : (locatedAssignment?.maaSource?.candidates ?? []);
  return rawCandidates
    .map((name) => (typeof name === "string" ? name.trim() : ""))
    .filter((trimmed) => trimmed.length > 0 && (!allDormLocked.has(trimmed) || lockedInThisRoom.has(trimmed)));
}

function shouldActivateSkippedRoomFromDraft(input: {
  locatedAssignment: ManualRoomAssignment | undefined;
  locatedOperators: MaaRoom["operators"] | undefined;
  roomCandidates: MaaRoom["candidates"] | undefined;
  preserveFreshBackendCandidates: boolean;
  isLockedDorm: boolean;
  allDormLocked: ReadonlySet<string>;
  lockedInThisRoom: ReadonlySet<string>;
}): boolean {
  const {
    locatedAssignment,
    locatedOperators,
    roomCandidates,
    preserveFreshBackendCandidates,
    isLockedDorm,
    allDormLocked,
    lockedInThisRoom,
  } = input;
  if (isLockedDorm) return true;
  if (!locatedAssignment || locatedAssignment.maaSource?.skip === true) return false;
  if ((locatedOperators ?? []).some(isOccupiedMaaOperator)) return true;
  return resolveRoomCandidates({
    roomCandidates,
    locatedAssignment,
    preserveFreshBackendCandidates,
    allDormLocked,
    lockedInThisRoom,
  }).length > 0;
}

function syncStaleRoomCandidatesFromSource(
  room: MaaRoom,
  locatedAssignment: ManualRoomAssignment | undefined,
  preserveFreshBackendCandidates: boolean,
  allDormLocked: ReadonlySet<string> = new Set(),
  lockedInThisRoom: ReadonlySet<string> = new Set(),
): void {
  if (preserveFreshBackendCandidates || !locatedAssignment) return;
  const sourceCandidates = locatedAssignment.maaSource?.candidates;
  if (Array.isArray(sourceCandidates)) {
    if (sourceCandidates.length === 0) {
      // Restore explicit empty `candidates: []` from an unedited/non-cleared maaSource,
      // even if an outdated projection sneaked in stale candidates.
      room.candidates = [];
      return;
    }
    const filtered = sourceCandidates
      .map((name) => (typeof name === "string" ? name.trim() : ""))
      .filter((trimmed) => trimmed.length > 0 && (!allDormLocked.has(trimmed) || lockedInThisRoom.has(trimmed)));
    if (filtered.length > 0) {
      room.candidates = filtered;
      room.autofill = false;
    } else {
      delete room.candidates;
    }
    return;
  }
  delete room.candidates;
}

function hasDraftRoomEntry(input: {
  draft: ManualScheduleDraft;
  shift: ManualScheduleDraft["shifts"][number] | undefined;
  kind: keyof MaaPlan["rooms"];
  roomIndex: number;
  layoutRoom: ReturnType<typeof manualEditableRooms>[number] | undefined;
  originalRoom?: MaaRoom;
  beforeRoom?: MaaRoom;
  currentPlan?: MaaPlan;
  extraPlans?: readonly (MaaPlan | undefined)[];
  withoutLayoutResolution?: WithoutLayoutDormResolution;
  minimumDormCount?: number;
}): boolean {
  const {
    draft,
    shift,
    kind,
    roomIndex,
    layoutRoom,
    originalRoom,
    beforeRoom,
    currentPlan,
    extraPlans = [],
    withoutLayoutResolution,
    minimumDormCount = 0,
  } = input;
  if (!shift || kind === "training") return false;
  if (layoutRoom) {
    const entry = shift.rooms[layoutRoom.id];
    return entry !== undefined && !isImplicitRoomPlaceholder(entry);
  }
  if (kind === "dormitory" && withoutLayoutResolution?.verifiedByIdx.has(roomIndex)) {
    return true;
  }
  const groupOperators = originalRoom?.use_operator_groups
    ? originalRoom.operators
    : beforeRoom?.use_operator_groups
      ? beforeRoom.operators
      : undefined;
  const minimumRoomCount = kind === "dormitory" ? minimumDormCount : 0;
  if (
    findShiftAssignmentWithoutLayout(
      draft,
      shift,
      kind,
      roomIndex,
      groupOperators,
      currentPlan,
      new Set(),
      extraPlans,
      minimumRoomCount,
    )
  ) {
    return true;
  }
  if (
    groupOperators
    && findShiftAssignmentWithoutLayout(
      draft,
      shift,
      kind,
      roomIndex,
      undefined,
      currentPlan,
      new Set(),
      extraPlans,
      minimumRoomCount,
    )
  ) {
    return true;
  }
  return false;
}

function concreteOperatorsFromAssignment(
  kind: keyof MaaPlan["rooms"],
  assignment: ManualScheduleDraft["shifts"][number]["rooms"][string] | undefined,
  capacity: number,
): MaaRoom["operators"] {
  return projectManualRoomOperatorsAndSlots(kind, assignment?.operators, capacity).operators;
}

function findShiftAssignmentWithoutLayout(
  draft: ManualScheduleDraft,
  shift: ManualScheduleDraft["shifts"][number],
  kind: keyof MaaPlan["rooms"],
  roomIndex: number,
  groupOperators: MaaRoom["operators"] | undefined,
  currentPlan: MaaPlan | undefined,
  lockedInThisDorm: ReadonlySet<string>,
  extraPlans: readonly (MaaPlan | undefined)[] = [],
  minimumRoomCount = 0,
): ManualRoomAssignment | undefined {
  return findShiftAssignmentEntryWithoutLayout(
    draft,
    shift,
    kind,
    roomIndex,
    groupOperators,
    currentPlan,
    lockedInThisDorm,
    extraPlans,
    minimumRoomCount,
  )?.assignment;
}

function findShiftAssignmentEntryWithoutLayout(
  draft: ManualScheduleDraft,
  shift: ManualScheduleDraft["shifts"][number],
  kind: keyof MaaPlan["rooms"],
  roomIndex: number,
  groupOperators: MaaRoom["operators"] | undefined,
  currentPlan: MaaPlan | undefined,
  lockedInThisDorm: ReadonlySet<string>,
  extraPlans: readonly (MaaPlan | undefined)[] = [],
  minimumRoomCount = 0,
): { roomId: string; assignment: ManualRoomAssignment } | undefined {
  const entries = Object.entries(shift.rooms);

  // 1. Exact source identity recorded at import time.
  const exactMatches = entries.filter(([, entry]) => (
    entry.maaSource?.kind === kind && entry.maaSource?.roomIndex === roomIndex
  ));
  if (exactMatches.length === 1) {
    const [roomId, candidate] = exactMatches[0]!;
    if (
      !groupOperators
      || (
        candidate.maaSource?.useGroups === true
        && Array.isArray(candidate.maaSource.operators)
        && same(candidate.maaSource.operators, groupOperators)
      )
    ) {
      return { roomId, assignment: candidate };
    }
    return undefined;
  }

  const hasUnknownRoomId = entries.some(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === undefined);
  const anyShiftHasUnknown = draft.shifts.some((candidateShift) => (
    Object.entries(candidateShift.rooms).some(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === undefined)
  ));
  const kindEntries = entries.filter(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === kind);
  const maxPlanRoomCount = Math.max(
    minimumRoomCount,
    0,
    ...[currentPlan, ...extraPlans].map((candidatePlan) => candidatePlan?.rooms[kind]?.length ?? 0),
  );
  const distinctShiftKindRoomIds = new Set<string>();
  for (const candidateShift of draft.shifts) {
    for (const [id, entry] of Object.entries(candidateShift.rooms)) {
      if (inferRoomKindFromShiftEntry(id, entry) === kind) {
        distinctShiftKindRoomIds.add(id);
      }
    }
  }
  const maxShiftKindCount = Math.max(
    0,
    ...draft.shifts.map((candidateShift) => (
      Object.entries(candidateShift.rooms).filter(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === kind).length
    )),
  );

  // 2. Facility kind is demonstrably unique (<= 1 room) across all shifts and plan snapshots.
  if (
    roomIndex === 0
    && !hasUnknownRoomId
    && !anyShiftHasUnknown
    && kindEntries.length === 1
    && maxPlanRoomCount <= 1
    && maxShiftKindCount <= 1
    && distinctShiftKindRoomIds.size <= 1
  ) {
    const [candidateId, candidate] = kindEntries[0]!;
    const inferredIndex = inferRoomIndexFromRoomId(candidateId);
    const hasMatchingGroupSource = Boolean(
      candidate.maaSource?.useGroups === true
      && Array.isArray(candidate.maaSource.operators)
      && groupOperators
      && same(candidate.maaSource.operators, groupOperators),
    );
    const sourceKindOk = candidate.maaSource?.kind === undefined || candidate.maaSource.kind === kind;
    const sourceIndexOk = candidate.maaSource?.roomIndex === undefined || candidate.maaSource.roomIndex === 0;
    // When historical snapshots confirm a single room of this kind, an ID suffix like dorm_2 still maps to index 0.
    const roomIdIndexOk = maxPlanRoomCount >= 1 || inferredIndex === undefined || inferredIndex === 0;
    if (
      !isImplicitRoomPlaceholder(candidate)
      && sourceKindOk
      && sourceIndexOk
      && roomIdIndexOk
      && (!groupOperators || hasMatchingGroupSource)
    ) {
      if (kind === "dormitory" && lockedInThisDorm.size > 0) {
        const assigned = new Set(
          candidate.operators
            .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
            .map((name) => name.trim()),
        );
        for (const locked of lockedInThisDorm) {
          if (!assigned.has(locked)) return undefined;
        }
      }
      return { roomId: candidateId, assignment: candidate };
    }
    return undefined;
  }

  // 3. Unique group signature match (never infer multi-room identity from shift.rooms key order).
  if (groupOperators && kind !== "training") {
    const signatureOwnersAllKinds = new Set<string>();
    for (const candidatePlan of [currentPlan, ...extraPlans]) {
      if (!candidatePlan?.rooms) continue;
      for (const candidateKind of Object.keys(candidatePlan.rooms) as (keyof MaaPlan["rooms"])[]) {
        if (candidateKind === "training") continue;
        const candidateRooms = candidatePlan.rooms[candidateKind];
        if (!Array.isArray(candidateRooms)) continue;
        candidateRooms.forEach((candidateRoom, candidateIndex) => {
          if (candidateRoom.use_operator_groups && same(candidateRoom.operators, groupOperators)) {
            signatureOwnersAllKinds.add(`${candidateKind}:${candidateIndex}`);
          }
        });
      }
    }
    const matchingKindIndices = new Set<number>();
    for (const owner of signatureOwnersAllKinds) {
      if (owner.startsWith(`${kind}:`)) {
        matchingKindIndices.add(Number(owner.slice(kind.length + 1)));
      }
    }
    const draftHasOtherKindWithSignature = entries.some(([id, entry]) => {
      if (!entry.maaSource?.useGroups || !same(entry.maaSource.operators, groupOperators)) return false;
      const otherKind = inferRoomKindFromShiftEntry(id, entry);
      return otherKind !== undefined && otherKind !== kind;
    });
    const uniqueAcrossEntirePlan = (
      !draftHasOtherKindWithSignature
      && signatureOwnersAllKinds.size === 1
      && signatureOwnersAllKinds.has(`${kind}:${roomIndex}`)
    );
    const groupMatches = entries.filter(([id, entry]) => {
      if (!entry.maaSource?.useGroups || !same(entry.maaSource.operators, groupOperators)) return false;
      const entryKind = inferRoomKindFromShiftEntry(id, entry);
      if (entryKind !== undefined && entryKind !== kind) return false;
      if (entryKind === undefined && !uniqueAcrossEntirePlan) return false;
      if (entry.maaSource.roomIndex !== undefined && entry.maaSource.roomIndex !== roomIndex) return false;
      if (kind === "dormitory" && lockedInThisDorm.size > 0) {
        const assigned = new Set(
          entry.operators
            .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
            .map((name) => name.trim()),
        );
        for (const locked of lockedInThisDorm) {
          if (!assigned.has(locked)) return false;
        }
      }
      return true;
    });
    if (groupMatches.length === 1) {
      const [matchedId, matchedEntry] = groupMatches[0]!;
      const matchedKind = inferRoomKindFromShiftEntry(matchedId, matchedEntry);
      if (
        matchedKind === undefined
          ? uniqueAcrossEntirePlan
          : (matchedEntry.maaSource?.roomIndex === roomIndex || matchingKindIndices.size <= 1)
      ) {
        return { roomId: matchedId, assignment: matchedEntry };
      }
    }
  }
  return undefined;
}

function isSkipPlaceholderRoom(room: MaaRoom | undefined): boolean {
  if (!room || room.skip !== true || room.use_operator_groups === true) return false;
  const hasOps = Array.isArray(room.operators) && room.operators.some(isOccupiedMaaOperator);
  const hasCandidates = Array.isArray(room.candidates) && room.candidates.length > 0;
  return !hasOps && !hasCandidates;
}

function nextTrainingOperatorList(
  primary: string | null,
  existing: readonly string[] | undefined,
  allDormLocked: ReadonlySet<string>,
): string[] {
  if (!primary) return [];
  const rest = (existing ?? [])
    .slice(1)
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && name !== primary && !allDormLocked.has(name));
  return [primary, ...new Set(rest)];
}

function filterForeignDormLockedCandidates(
  room: MaaRoom,
  allDormLocked: ReadonlySet<string>,
  lockedInThisRoom: ReadonlySet<string>,
): void {
  if (!Array.isArray(room.candidates) || room.candidates.length === 0) return;
  const filtered = room.candidates.filter((name) => {
    if (typeof name !== "string") return false;
    const trimmed = name.trim();
    return trimmed.length > 0 && (!allDormLocked.has(trimmed) || lockedInThisRoom.has(trimmed));
  });
  if (filtered.length > 0) {
    room.candidates = filtered;
  } else {
    delete room.candidates;
  }
}

function locateAssignmentForPlanRoom(input: {
  draft: ManualScheduleDraft;
  shift: ManualScheduleDraft["shifts"][number] | undefined;
  kind: keyof MaaPlan["rooms"];
  roomIndex: number;
  layoutRoom: ReturnType<typeof manualEditableRooms>[number] | undefined;
  groupOperators: MaaRoom["operators"] | undefined;
  currentPlan: MaaPlan | undefined;
  lockedInThisRoom: ReadonlySet<string>;
  extraPlans: readonly (MaaPlan | undefined)[];
  withoutLayoutResolution?: WithoutLayoutDormResolution;
  minimumDormCount?: number;
}): ManualRoomAssignment | undefined {
  const {
    draft,
    shift,
    kind,
    roomIndex,
    layoutRoom,
    groupOperators,
    currentPlan,
    lockedInThisRoom,
    extraPlans,
    withoutLayoutResolution,
    minimumDormCount = 0,
  } = input;
  if (!shift) return undefined;
  if (layoutRoom) {
    const entry = shift.rooms[layoutRoom.id];
    return entry && !isImplicitRoomPlaceholder(entry) ? entry : undefined;
  }
  if (kind === "dormitory") {
    const resolved = withoutLayoutResolution?.verifiedByIdx.get(roomIndex)?.assignment;
    if (resolved) return resolved;
  }
  const found = findShiftAssignmentWithoutLayout(
    draft,
    shift,
    kind,
    roomIndex,
    groupOperators,
    currentPlan,
    lockedInThisRoom,
    extraPlans,
    kind === "dormitory" ? minimumDormCount : 0,
  );
  return found && !isImplicitRoomPlaceholder(found) ? found : undefined;
}

function matchingOriginalRecycleOperators(
  kind: keyof MaaPlan["rooms"],
  originalRoom: MaaRoom | undefined,
  assignment: ManualRoomAssignment,
  capacity: number,
): MaaRoom["operators"] | undefined {
  if (
    kind !== "recycle"
    || !originalRoom
    || originalRoom.use_operator_groups === true
    || !Array.isArray(originalRoom.operators)
  ) {
    return undefined;
  }
  const locatedOperators = concreteOperatorsFromAssignment(kind, assignment, capacity);
  if (
    locatedOperators.some(isOccupiedMaaOperator)
    && !originalRoom.operators.slice(capacity).some((op) => maaOperatorSlotName(op) !== null)
    && sameAssignedSlots(originalRoom.operators.map(maaOperatorSlotName), assignment.operators)
  ) {
    return originalRoom.operators;
  }
  return undefined;
}

function sameDraftAndRoomOperators(
  kind: keyof MaaPlan["rooms"],
  roomOperators: MaaRoom["operators"] | undefined,
  assignment: ManualRoomAssignment,
  capacity: number,
  originalRoom?: MaaRoom,
): boolean {
  const roomNames = (roomOperators ?? []).map(maaOperatorSlotName);
  const withinCapacity = !roomNames.slice(capacity).some((name) => name !== null);
  if (!withinCapacity) return false;
  const matchedOriginalRecycle = matchingOriginalRecycleOperators(kind, originalRoom, assignment, capacity);
  if (matchedOriginalRecycle) {
    return sameAssignedSlots(roomNames, matchedOriginalRecycle.map(maaOperatorSlotName));
  }
  const projectedNames = concreteOperatorsFromAssignment(kind, assignment, capacity).map(maaOperatorSlotName);
  if (kind === "recycle") {
    return sameAssignedSlots(roomNames, assignment.operators)
      || sameAssignedSlots(roomNames, projectedNames);
  }
  return sameAssignedSlots(roomNames, projectedNames);
}

function resolveConcreteOperatorsFromDraft(
  kind: keyof MaaPlan["rooms"],
  locatedAssignment: ManualRoomAssignment | undefined,
  concreteRoom: MaaRoom | undefined,
  capacity: number,
  originalRoom?: MaaRoom,
): MaaRoom["operators"] | undefined {
  if (locatedAssignment) {
    const matchedOriginalRecycle = matchingOriginalRecycleOperators(kind, originalRoom, locatedAssignment, capacity);
    if (matchedOriginalRecycle) {
      if (concreteRoom && !concreteRoom.use_operator_groups) {
        const concreteNames = (concreteRoom.operators ?? []).map(maaOperatorSlotName);
        const withinCapacity = !concreteNames.slice(capacity).some((name) => name !== null);
        if (withinCapacity && sameAssignedSlots(concreteNames, locatedAssignment.operators)) {
          return structuredClone(concreteRoom.operators);
        }
      }
      return structuredClone(matchedOriginalRecycle);
    }
    const locatedOperators = concreteOperatorsFromAssignment(kind, locatedAssignment, capacity);
    if (concreteRoom && !concreteRoom.use_operator_groups) {
      const concreteNames = (concreteRoom.operators ?? []).map(maaOperatorSlotName);
      const withinCapacity = !concreteNames.slice(capacity).some((name) => name !== null);
      if (
        withinCapacity
        && (
          sameAssignedSlots(
            concreteNames,
            kind === "recycle"
              ? locatedAssignment.operators
              : locatedOperators.map(maaOperatorSlotName),
          )
          || (
            kind === "recycle"
            && sameAssignedSlots(concreteNames, locatedOperators.map(maaOperatorSlotName))
          )
        )
      ) {
        return structuredClone(concreteRoom.operators);
      }
    }
    return locatedOperators;
  }
  if (concreteRoom && !concreteRoom.use_operator_groups) {
    return structuredClone(concreteRoom.operators);
  }
  return undefined;
}

function syncRoomAutofillAndSlotsFromDraft(input: {
  room: MaaRoom;
  kind: keyof MaaPlan["rooms"];
  locatedAssignment: ManualRoomAssignment;
  concreteRoom: MaaRoom | undefined;
  baselineRoom?: MaaRoom;
  capacity: number;
  verifiedCapacity: number | undefined;
  isLockedDorm: boolean;
  wasSkippedAndActivated?: boolean;
  operatorsOrGroupChanged?: boolean;
}): void {
  const {
    room,
    kind,
    locatedAssignment,
    concreteRoom,
    baselineRoom,
    capacity,
    verifiedCapacity,
    isLockedDorm,
    wasSkippedAndActivated = false,
    operatorsOrGroupChanged = false,
  } = input;
  const roomWithSlots = room as MaaRoom & { autofill_slots?: unknown };
  const projected = projectManualRoomOperatorsAndSlots(
    kind,
    locatedAssignment.operators,
    capacity,
    locatedAssignment.autofillSlots,
    locatedAssignment.autofill,
  );
  const occupiedCount = projected.occupiedCount;
  const hasCandidates = Boolean(room.candidates?.length);
  const isFullLockedDorm = isLockedDorm && (
    verifiedCapacity !== undefined ? occupiedCount >= verifiedCapacity : occupiedCount >= 5
  );
  const draftSlots = kind !== "recycle" && Array.isArray(locatedAssignment.autofillSlots)
    ? projected.autofillSlots
    : [];

  if (hasCandidates || isFullLockedDorm) {
    room.autofill = false;
    delete roomWithSlots.autofill_slots;
    return;
  }

  const preserveOriginalOmittedAutofill = (
    !wasSkippedAndActivated
    && !isLockedDorm
    && room.autofill === undefined
    && draftSlots.length === 0
    && baselineRoom !== undefined
    && concreteRoom !== undefined
    && baselineRoom.autofill === concreteRoom.autofill
    && (
      kind !== "dormitory"
      ? !operatorsOrGroupChanged || locatedAssignment.autofill === concreteRoom.autofill
      : (!operatorsOrGroupChanged && locatedAssignment.autofill === concreteRoom.autofill)
    )
  );
  if (preserveOriginalOmittedAutofill) {
    delete roomWithSlots.autofill_slots;
    return;
  }

  if (locatedAssignment.autofill === false) {
    room.autofill = false;
    delete roomWithSlots.autofill_slots;
    return;
  }
  if (locatedAssignment.autofill === true || draftSlots.length > 0) {
    room.autofill = true;
    if (kind !== "recycle" && draftSlots.length > 0) {
      roomWithSlots.autofill_slots = draftSlots;
    } else {
      delete roomWithSlots.autofill_slots;
    }
    return;
  }
  if (room.autofill === false || concreteRoom?.autofill === false) {
    if (room.autofill === true || (kind === "dormitory" && room.autofill === undefined)) {
      room.autofill = false;
    }
    delete roomWithSlots.autofill_slots;
    return;
  }
  if (kind === "dormitory") {
    room.autofill = true;
    delete roomWithSlots.autofill_slots;
    return;
  }
  delete roomWithSlots.autofill_slots;
  if (wasSkippedAndActivated) {
    room.autofill = concreteRoom?.autofill !== undefined ? concreteRoom.autofill : false;
  }
}

function assertLockedDormCapacityOrAutofillDisabled(input: {
  room: MaaRoom;
  kind: keyof MaaPlan["rooms"];
  shiftIndex: number;
  roomIndex: number;
  locatedAssignment: ManualRoomAssignment | undefined;
  verifiedCapacity: number | undefined;
  lockedInThisRoom: ReadonlySet<string>;
  capacity: number;
}): void {
  const {
    room,
    kind,
    shiftIndex,
    roomIndex,
    locatedAssignment,
    verifiedCapacity,
    lockedInThisRoom,
    capacity,
  } = input;
  if (kind !== "dormitory" || lockedInThisRoom.size === 0) return;
  const draftOccupiedCount = locatedAssignment
    ? concreteOperatorsFromAssignment("dormitory", locatedAssignment, capacity).filter(isOccupiedMaaOperator).length
    : undefined;
  if (verifiedCapacity !== undefined) {
    if ((draftOccupiedCount ?? 0) >= verifiedCapacity) {
      room.autofill = false;
      delete (room as MaaRoom & { autofill_slots?: unknown }).autofill_slots;
    }
    return;
  }
  if (draftOccupiedCount !== undefined && draftOccupiedCount >= 5) {
    room.autofill = false;
    delete (room as MaaRoom & { autofill_slots?: unknown }).autofill_slots;
    return;
  }
  const hasCandidates = Boolean(room.candidates?.length);
  const explicitlyDisabledInDraft = locatedAssignment
    ? (locatedAssignment.autofill === false || (locatedAssignment.autofill === undefined && room.autofill === false))
    : room.autofill === false;
  if (room.autofill !== false || (!hasCandidates && !explicitlyDisabledInDraft)) {
    const ops = [...lockedInThisRoom];
    throw new MaaExportError(
      "MAA_UNMATCHED_DORM_LOCK",
      `班次 ${shiftIndex + 1} 的宿舍容量未知且存在锁定干员（${ops.join("、")}），无法确认是否需要关闭自动补位，请补全排班布局后重试。`,
      { shiftIndex, kind, roomIndex, operators: ops },
    );
  }
}

function activateSkippedRoomFromDraft(input: {
  room: MaaRoom;
  kind: keyof MaaPlan["rooms"];
  locatedAssignment: ManualRoomAssignment;
  concreteRoom: MaaRoom | undefined;
  originalRoom?: MaaRoom;
  capacity: number;
  verifiedCapacity: number | undefined;
  isLockedDorm: boolean;
  preferredSort?: boolean;
}): void {
  const {
    room,
    kind,
    locatedAssignment,
    concreteRoom,
    originalRoom,
    capacity,
    verifiedCapacity,
    isLockedDorm,
    preferredSort = true,
  } = input;
  room.skip = false;
  room.sort = preferredSort;
  if (!room.use_operator_groups) {
    room.operators = resolveConcreteOperatorsFromDraft(kind, locatedAssignment, concreteRoom, capacity, originalRoom)
      ?? concreteOperatorsFromAssignment(kind, locatedAssignment, capacity);
  }
  syncRoomAutofillAndSlotsFromDraft({
    room,
    kind,
    locatedAssignment,
    concreteRoom,
    capacity,
    verifiedCapacity,
    isLockedDorm,
    wasSkippedAndActivated: true,
  });
}

function enforceDormLocksOnPlan(input: {
  draft: ManualScheduleDraft;
  shiftIndex: number;
  merged: MaaPlan;
  currentPlan: MaaPlan;
  extraPlans: readonly (MaaPlan | undefined)[];
  effectiveLayout?: BaseBlueprint;
  roomsByGroup: Partial<Record<keyof MaaPlan["rooms"], ReturnType<typeof manualEditableRooms>>>;
  capacitiesByKind: Partial<Record<keyof MaaPlan["rooms"], number[]>>;
  withoutLayoutResolution?: WithoutLayoutDormResolution;
  resolvedLocks?: { lockedByDormIndex: Set<string>[]; allDormLocked: Set<string>; unmatchedDormLocked: Set<string> };
  minimumDormCount?: number;
  exportCycle?: number;
  preferredSort?: boolean;
  preserveFreshBackendCandidates?: boolean;
}): void {
  const {
    draft,
    shiftIndex,
    merged,
    currentPlan,
    extraPlans,
    effectiveLayout,
    roomsByGroup,
    capacitiesByKind,
    minimumDormCount = 0,
    exportCycle = 0,
    preferredSort = true,
    preserveFreshBackendCandidates = false,
  } = input;
  const shift = draft.shifts[shiftIndex];
  const withoutLayoutResolution = input.withoutLayoutResolution ?? (
    !effectiveLayout && hasDormLocksForShift(draft, shiftIndex, exportCycle)
      ? resolveDormAssignmentsWithoutLayout(draft, shift, shiftIndex, currentPlan, extraPlans, minimumDormCount)
      : undefined
  );
  const { lockedByDormIndex, allDormLocked, unmatchedDormLocked } = input.resolvedLocks ?? lockedDormOperatorsForShift(
    draft,
    shiftIndex,
    currentPlan,
    effectiveLayout,
    extraPlans,
    withoutLayoutResolution,
    exportCycle,
    minimumDormCount,
  );
  if (allDormLocked.size === 0) return;

  const dormLayoutRooms = roomsByGroup.dormitory;
  let highestLockedDormIndex = -1;
  for (let idx = lockedByDormIndex.length - 1; idx >= 0; idx -= 1) {
    if ((lockedByDormIndex[idx]?.size ?? 0) > 0) {
      highestLockedDormIndex = idx;
      break;
    }
  }

  const locateDormAssignment = (
    dormIndex: number,
    lockedInThisDorm: ReadonlySet<string>,
  ): ManualRoomAssignment | undefined => {
    const dormLayoutRoom = dormLayoutRooms?.[dormIndex];
    if (shift && dormLayoutRoom) {
      const entry = shift.rooms[dormLayoutRoom.id];
      return entry && !isImplicitRoomPlaceholder(entry) ? entry : undefined;
    }
    if (!shift) return undefined;
    return withoutLayoutResolution?.verifiedByIdx.get(dormIndex)?.assignment
      ?? findShiftAssignmentWithoutLayout(
        draft,
        shift,
        "dormitory",
        dormIndex,
        undefined,
        currentPlan,
        lockedInThisDorm,
        extraPlans,
        minimumDormCount,
      );
  };

  const buildReconstructedDorm = (
    dormIndex: number,
    locatedAssignment: ManualRoomAssignment | undefined,
    projected: ReturnType<typeof projectManualRoomOperatorsAndSlots>,
    lockedInThisDorm: ReadonlySet<string>,
    existingRoomCandidates: MaaRoom["candidates"] | undefined,
  ): MaaRoom => {
    const verifiedCapacity = capacitiesByKind.dormitory?.[dormIndex];
    const locatedOperators = projected.operators;
    const occupiedCount = projected.occupiedCount;
    const draftOccupiedCount = locatedAssignment ? occupiedCount : undefined;
    const concreteDorm = currentPlan.rooms.dormitory?.[dormIndex];
    const filteredCandidates = resolveRoomCandidates({
      roomCandidates: existingRoomCandidates ?? concreteDorm?.candidates,
      locatedAssignment,
      preserveFreshBackendCandidates,
      allDormLocked,
      lockedInThisRoom: lockedInThisDorm,
    });
    const hasCandidates = filteredCandidates.length > 0;
    const preserveExplicitEmptyCandidates = !hasCandidates && (
      preserveFreshBackendCandidates
        ? (
          (
            Array.isArray(existingRoomCandidates)
            && existingRoomCandidates.length === 0
            && (!locatedAssignment || Boolean(locatedAssignment.maaSource))
          )
          || (
            existingRoomCandidates === undefined
            && !concreteDorm
            && Array.isArray(locatedAssignment?.maaSource?.candidates)
            && locatedAssignment.maaSource.candidates.length === 0
          )
        )
        : locatedAssignment
          ? (
            Array.isArray(locatedAssignment.maaSource?.candidates)
            && locatedAssignment.maaSource.candidates.length === 0
          )
          : (Array.isArray(existingRoomCandidates) && existingRoomCandidates.length === 0)
    );
    const isFullWithLock = lockedInThisDorm.size > 0 && occupiedCount >= (verifiedCapacity ?? 5);
    const reconstructedAutofill = isFullWithLock || hasCandidates
      ? false
      : locatedAssignment
        ? (locatedAssignment.autofill ?? true)
        : concreteDorm?.autofill !== undefined
          ? concreteDorm.autofill
          : true;
    if (
      lockedInThisDorm.size > 0
      && reconstructedAutofill !== false
      && verifiedCapacity === undefined
      && !(draftOccupiedCount !== undefined && draftOccupiedCount >= 5)
    ) {
      const ops = [...lockedInThisDorm];
      throw new MaaExportError(
        "MAA_UNMATCHED_DORM_LOCK",
        `班次 ${shiftIndex + 1} 的宿舍容量未知且存在锁定干员（${ops.join("、")}），无法确认是否需要关闭自动补位，请补全排班布局后重试。`,
        { shiftIndex, kind: "dormitory", roomIndex: dormIndex, operators: ops },
      );
    }
    return {
      operators: locatedOperators,
      sort: preferredSort,
      skip: lockedInThisDorm.size > 0 ? false : (locatedAssignment?.maaSource?.skip ?? false),
      autofill: reconstructedAutofill,
      ...(reconstructedAutofill !== false && projected.autofillSlots.length > 0
        ? { autofill_slots: projected.autofillSlots }
        : {}),
      ...(hasCandidates
        ? { candidates: filteredCandidates }
        : preserveExplicitEmptyCandidates
          ? { candidates: [] }
          : {}),
    };
  };

  // 1. Reconstruct omitted or { skip: true } placeholder dormitory slots up to highestLockedDormIndex
  //    without overwriting preceding occupied dormitories with { skip: true }.
  for (let dormIndex = 0; dormIndex <= highestLockedDormIndex; dormIndex += 1) {
    const lockedInThisDorm = lockedByDormIndex[dormIndex] ?? new Set<string>();
    const existingRoom = merged.rooms.dormitory?.[dormIndex];
    if (existingRoom && !isSkipPlaceholderRoom(existingRoom)) continue;
    const dormLayoutRoom = dormLayoutRooms?.[dormIndex];
    const locatedAssignment = locateDormAssignment(dormIndex, lockedInThisDorm);
    const capacity = roomCapacityFor("dormitory", dormIndex, capacitiesByKind);
    const canLocate = Boolean(shift && (locatedAssignment || (lockedInThisDorm.size === 0 && dormLayoutRoom)));
    const projected = canLocate
      ? projectManualRoomOperatorsAndSlots(
          "dormitory",
          locatedAssignment?.operators,
          capacity,
          locatedAssignment?.autofillSlots,
          locatedAssignment?.autofill,
        )
      : undefined;
    const locatedOperators = projected?.operators;
    const locatedNames = new Set(
      (locatedOperators ?? [])
        .map(maaOperatorSlotName)
        .filter((name): name is string => Boolean(name)),
    );

    if (lockedInThisDorm.size > 0) {
      const missingFromLocated = [...lockedInThisDorm].filter((name) => !locatedNames.has(name));
      const foreignInLocated = [...locatedNames].filter(
        (name) => allDormLocked.has(name) && !lockedInThisDorm.has(name),
      );
      if (locatedOperators === undefined || !projected || missingFromLocated.length > 0 || foreignInLocated.length > 0) {
        const operators = missingFromLocated.length > 0
          ? missingFromLocated
          : foreignInLocated.length > 0
            ? foreignInLocated
            : [...lockedInThisDorm];
        throw new MaaExportError(
          "MAA_UNMATCHED_DORM_LOCK",
          `班次 ${shiftIndex + 1} 的宿舍锁定（${operators.join("、")}）无法在缺少完整排班布局时唯一定位到具体宿舍，无法安全导出 MAA；请补全排班布局后重试。`,
          { shiftIndex, kind: "dormitory", roomIndex: dormIndex, operators },
        );
      }
      const mergedDorms = merged.rooms.dormitory ?? (merged.rooms.dormitory = []);
      mergedDorms[dormIndex] = buildReconstructedDorm(
        dormIndex,
        locatedAssignment,
        projected,
        lockedInThisDorm,
        existingRoom?.candidates,
      );
      continue;
    }

    // Unlocked preceding dormitory slot before a higher-indexed locked dorm.
    const foreignInLocated = [...locatedNames].filter((name) => allDormLocked.has(name));
    if (foreignInLocated.length > 0) {
      throw new MaaExportError(
        "MAA_UNMATCHED_DORM_LOCK",
        `班次 ${shiftIndex + 1} 的宿舍锁定（${foreignInLocated.join("、")}）无法在缺少完整排班布局时唯一定位到具体宿舍，无法安全导出 MAA；请补全排班布局后重试。`,
        { shiftIndex, kind: "dormitory", roomIndex: dormIndex, operators: foreignInLocated },
      );
    }
    const existingCandidates = existingRoom?.candidates ?? currentPlan.rooms.dormitory?.[dormIndex]?.candidates;
    const concreteDorm = currentPlan.rooms.dormitory?.[dormIndex];
    const hasExplicitEmptySourceCandidates = Boolean(
      !Array.isArray(existingRoom?.candidates)
      && Array.isArray(locatedAssignment?.maaSource?.candidates)
      && locatedAssignment.maaSource.candidates.length === 0
      && (!preserveFreshBackendCandidates || !concreteDorm),
    );
    if (
      projected
      && locatedOperators
      && (
        locatedOperators.some(isOccupiedMaaOperator)
        || (locatedAssignment?.autofill !== false && projected.autofillSlots.length > 0)
        || resolveRoomCandidates({
          roomCandidates: existingCandidates,
          locatedAssignment,
          preserveFreshBackendCandidates,
          allDormLocked,
          lockedInThisRoom: lockedInThisDorm,
        }).length > 0
        || hasExplicitEmptySourceCandidates
      )
    ) {
      const mergedDorms = merged.rooms.dormitory ?? (merged.rooms.dormitory = []);
      mergedDorms[dormIndex] = buildReconstructedDorm(
        dormIndex,
        locatedAssignment,
        projected,
        lockedInThisDorm,
        existingRoom?.candidates,
      );
      continue;
    }
    if (!canLocate && shift) {
      const hasUnmappedOccupiedDorm = Object.entries(shift.rooms).some(([roomId, entry]) => {
        const inferredKind = inferRoomKindFromShiftEntry(roomId, entry);
        if (inferredKind !== undefined && inferredKind !== "dormitory") return false;
        if (withoutLayoutResolution?.matchedRoomIds.has(roomId)) return false;
        return entry.operators.some(isOccupiedMaaOperator);
      });
      if (hasUnmappedOccupiedDorm) {
        throw new MaaExportError(
          "MAA_UNMATCHED_DORM_LOCK",
          `班次 ${shiftIndex + 1} 存在无法唯一定位的前置已排班宿舍，无法安全导出 MAA；请补全排班布局后重试。`,
          { shiftIndex, kind: "dormitory", roomIndex: dormIndex },
        );
      }
    }
    const mergedDorms = merged.rooms.dormitory ?? (merged.rooms.dormitory = []);
    if (!mergedDorms[dormIndex]) {
      mergedDorms[dormIndex] = { skip: true } as MaaRoom;
    }
  }

  // 2. Validate every room in the shift (including candidates and training operatorsA/operatorsB)
  //    so locked operators only appear in their assigned dorm, stale skip: true is cleared,
  //    and unknown dorm capacity always checks confirmed current draft beds.
  const trainingLayoutRooms = effectiveLayout?.rooms.filter((room) => room.kind === "training_room") ?? [];
  for (const kind of Object.keys(merged.rooms) as (keyof MaaPlan["rooms"])[]) {
    if (kind === "training") {
      const trainingRooms = merged.rooms.training;
      if (!Array.isArray(trainingRooms)) continue;
      const keptTrainingRooms: NonNullable<MaaPlan["rooms"]["training"]> = [];
      trainingRooms.forEach((trainingRoom, roomIndex) => {
        const foreignA = (trainingRoom.operatorsA ?? [])
          .map((name) => name.trim())
          .filter((name) => name.length > 0 && allDormLocked.has(name));
        const foreignB = (trainingRoom.operatorsB ?? [])
          .map((name) => name.trim())
          .filter((name) => name.length > 0 && allDormLocked.has(name));
        const layoutRoom = trainingLayoutRooms[roomIndex];
        const locatedAssignment = locateAssignmentForPlanRoom({
          draft,
          shift,
          kind: "training",
          roomIndex,
          layoutRoom,
          groupOperators: undefined,
          currentPlan,
          lockedInThisRoom: new Set<string>(),
          extraPlans,
          withoutLayoutResolution,
          minimumDormCount,
        });
        if (foreignA.length === 0 && foreignB.length === 0) {
          if (locatedAssignment) {
            const draftConflict = (locatedAssignment.operators ?? [])
              .map((name) => (typeof name === "string" ? name.trim() : ""))
              .filter((name) => name.length > 0 && allDormLocked.has(name));
            if (draftConflict.length > 0) {
              throw new MaaExportError(
                "MAA_UNMATCHED_DORM_LOCK",
                `班次 ${shiftIndex + 1} 的宿舍锁定（${draftConflict.join("、")}）仍存在于训练室草稿中，无法安全导出 MAA；请补全排班布局后重试。`,
                { shiftIndex, kind: "training", roomIndex, operators: draftConflict },
              );
            }
          }
          keptTrainingRooms.push(trainingRoom);
          return;
        }
        if (!shift || !locatedAssignment) {
          const operators = [...new Set([...foreignA, ...foreignB])];
          throw new MaaExportError(
            "MAA_UNMATCHED_DORM_LOCK",
            `班次 ${shiftIndex + 1} 的宿舍锁定（${operators.join("、")}）与训练室排班冲突，且缺少完整排班布局确认训练室安排，无法安全导出 MAA；请补全排班布局后重试。`,
            { shiftIndex, kind: "training", roomIndex, operators },
          );
        }
        const traineeRaw = locatedAssignment.operators?.[0];
        const trainerRaw = locatedAssignment.operators?.[1];
        const trainee = typeof traineeRaw === "string" && traineeRaw.trim().length > 0 ? traineeRaw.trim() : null;
        const trainer = typeof trainerRaw === "string" && trainerRaw.trim().length > 0 ? trainerRaw.trim() : null;
        const stillForeign = [trainee, trainer].filter(
          (name): name is string => Boolean(name && allDormLocked.has(name)),
        );
        if (stillForeign.length > 0) {
          throw new MaaExportError(
            "MAA_UNMATCHED_DORM_LOCK",
            `班次 ${shiftIndex + 1} 的宿舍锁定（${stillForeign.join("、")}）仍存在于训练室草稿中，无法安全导出 MAA；请补全排班布局后重试。`,
            { shiftIndex, kind: "training", roomIndex, operators: stillForeign },
          );
        }
        const nextA = nextTrainingOperatorList(trainer, trainingRoom.operatorsA, allDormLocked);
        const nextB = nextTrainingOperatorList(trainee, trainingRoom.operatorsB, allDormLocked);
        if (nextA.length === 0 && nextB.length === 0 && (!shift.maaTraining?.length || trainingRoom.skip !== true)) {
          return;
        }
        const updatedTraining: NonNullable<MaaPlan["rooms"]["training"]>[number] = {
          ...trainingRoom,
          ...(Array.isArray(trainingRoom.operatorsB) || trainee !== null ? { operatorsB: nextB } : {}),
          ...(Array.isArray(trainingRoom.operatorsA) || trainer !== null ? { operatorsA: nextA } : {}),
        };
        keptTrainingRooms.push(updatedTraining);
      });
      if (keptTrainingRooms.length > 0) {
        merged.rooms.training = keptTrainingRooms;
      } else if (shift?.maaTraining) {
        merged.rooms.training = [];
      } else {
        delete merged.rooms.training;
      }
      continue;
    }
    const rooms = merged.rooms[kind];
    if (!Array.isArray(rooms)) continue;
    const layoutRooms = roomsByGroup[kind];
    const roomKind = ROOM_KIND_BY_MAA_GROUP[kind];
    rooms.forEach((room, roomIndex) => {
      const lockedInThisRoom = kind === "dormitory"
        ? (lockedByDormIndex[roomIndex] ?? new Set<string>())
        : new Set<string>();
      const verifiedCapacity = kind === "dormitory" ? capacitiesByKind.dormitory?.[roomIndex] : undefined;
      const capacity = roomCapacityFor(kind, roomIndex, capacitiesByKind);
      const layoutRoom = layoutRooms?.[roomIndex];
      const rawConcreteRoom = currentPlan.rooms[kind]?.[roomIndex];
      const isLockedDorm = kind === "dormitory" && lockedInThisRoom.size > 0;

      filterForeignDormLockedCandidates(room, allDormLocked, lockedInThisRoom);

      let locatedAssignment = locateAssignmentForPlanRoom({
        draft,
        shift,
        kind,
        roomIndex,
        layoutRoom,
        groupOperators: room.use_operator_groups ? room.operators : undefined,
        currentPlan,
        lockedInThisRoom,
        extraPlans,
        withoutLayoutResolution,
        minimumDormCount,
      });
      const hasDraftEntry = Boolean(locatedAssignment) || hasDraftRoomEntry({
        draft,
        shift,
        kind,
        roomIndex,
        layoutRoom,
        originalRoom: room,
        beforeRoom: rawConcreteRoom,
        currentPlan,
        extraPlans,
        withoutLayoutResolution,
        minimumDormCount,
      });
      const concreteRoom = !locatedAssignment && !hasDraftEntry && isEmptyConcreteProjection(rawConcreteRoom)
        ? undefined
        : rawConcreteRoom;
      syncStaleRoomCandidatesFromSource(
        room,
        locatedAssignment,
        preserveFreshBackendCandidates,
        allDormLocked,
        lockedInThisRoom,
      );

      if (room.use_operator_groups) {
        const slotReassigned = Boolean(
          locatedAssignment && !assignmentMatchesOriginalGroupSelection(locatedAssignment),
        );
        const dormLockConflict = roomKind
          ? roomGroupConflictsWithDormLocks({
              roomKind,
              capacity,
              groupOperators: room.operators,
              planGroups: merged.groups,
              lockedInThisDorm: lockedInThisRoom,
              allDormLockedInShift: allDormLocked,
            })
          : false;
        const unverifiedDormLock = Boolean(
          kind === "dormitory"
          && unmatchedDormLocked.size > 0
          && !layoutRoom
          && !(concreteRoom && !concreteRoom.use_operator_groups)
          && !locatedAssignment,
        );
        if (slotReassigned || dormLockConflict || unverifiedDormLock) {
          const resolvedOperators = resolveConcreteOperatorsFromDraft(kind, locatedAssignment, concreteRoom, capacity);
          if (resolvedOperators === undefined) {
            throw new MaaExportError(
              "MAA_GROUP_DORM_LOCK_CONFLICT",
              `班次 ${shiftIndex + 1} 的 ${kind}[${roomIndex}] 候选分组与宿舍锁定冲突，且缺少该房间的具体干员或完整排班布局，无法安全导出 MAA；请补全排班布局后重试。`,
              { shiftIndex, kind, roomIndex },
            );
          }
          room.operators = resolvedOperators;
          delete room.use_operator_groups;
          if (!locatedAssignment) {
            locatedAssignment = locateAssignmentForPlanRoom({
              draft,
              shift,
              kind,
              roomIndex,
              layoutRoom,
              groupOperators: undefined,
              currentPlan,
              lockedInThisRoom,
              extraPlans,
              withoutLayoutResolution,
              minimumDormCount,
            });
            syncStaleRoomCandidatesFromSource(
              room,
              locatedAssignment,
              preserveFreshBackendCandidates,
              allDormLocked,
              lockedInThisRoom,
            );
          }
          if (locatedAssignment && room.skip !== true) {
            syncRoomAutofillAndSlotsFromDraft({
              room,
              kind,
              locatedAssignment,
              concreteRoom,
              capacity,
              verifiedCapacity,
              isLockedDorm,
            });
          }
        }
        if (room.use_operator_groups) {
          if (locatedAssignment) {
            if (room.skip === true) {
              const shouldActivate = shouldActivateSkippedRoomFromDraft({
                locatedAssignment,
                locatedOperators: concreteOperatorsFromAssignment(kind, locatedAssignment, capacity),
                roomCandidates: room.candidates,
                preserveFreshBackendCandidates,
                isLockedDorm,
                allDormLocked,
                lockedInThisRoom: lockedInThisRoom,
              });
              if (shouldActivate) {
                activateSkippedRoomFromDraft({
                  room,
                  kind,
                  locatedAssignment,
                  concreteRoom,
                  capacity,
                  verifiedCapacity,
                  isLockedDorm,
                  preferredSort,
                });
              }
            } else if (isLockedDorm) {
              syncRoomAutofillAndSlotsFromDraft({
                room,
                kind,
                locatedAssignment,
                concreteRoom,
                capacity,
                verifiedCapacity,
                isLockedDorm,
              });
            }
          }
          assertLockedDormCapacityOrAutofillDisabled({
            room,
            kind,
            shiftIndex,
            roomIndex,
            locatedAssignment,
            verifiedCapacity,
            lockedInThisRoom,
            capacity,
          });
          return;
        }
      }

      const present = new Set(
        (room.operators ?? [])
          .map(maaOperatorSlotName)
          .filter((name): name is string => Boolean(name)),
      );
      const missingLocked = [...lockedInThisRoom].filter((name) => !present.has(name));
      const foreignLocked = [...present].filter(
        (name) => allDormLocked.has(name) && !lockedInThisRoom.has(name),
      );
      const needsOperatorSync = missingLocked.length > 0 || foreignLocked.length > 0;

      if (needsOperatorSync || isLockedDorm) {
        const canLocate = Boolean(shift && locatedAssignment);
        const locatedOperators = canLocate
          ? concreteOperatorsFromAssignment(kind, locatedAssignment, capacity)
          : undefined;
        const locatedNames = new Set(
          (locatedOperators ?? [])
            .map(maaOperatorSlotName)
            .filter((name): name is string => Boolean(name)),
        );
        const stillMissing = [...lockedInThisRoom].filter((name) => !locatedNames.has(name));
        const stillForeign = [...locatedNames].filter(
          (name) => allDormLocked.has(name) && !lockedInThisRoom.has(name),
        );
        if (
          locatedOperators === undefined
          || (isLockedDorm && !locatedAssignment)
          || stillMissing.length > 0
          || stillForeign.length > 0
        ) {
          const operators = [
            ...new Set([
              ...missingLocked,
              ...foreignLocked,
              ...stillMissing,
              ...stillForeign,
              ...(isLockedDorm ? [...lockedInThisRoom] : []),
            ]),
          ];
          throw new MaaExportError(
            "MAA_UNMATCHED_DORM_LOCK",
            `班次 ${shiftIndex + 1} 的宿舍锁定（${operators.join("、")}）无法在缺少完整排班布局时唯一定位到具体宿舍，无法安全导出 MAA；请补全排班布局后重试。`,
            { shiftIndex, kind, roomIndex, operators },
          );
        }
        if (
          needsOperatorSync
          || !sameDraftAndRoomOperators(kind, room.operators, locatedAssignment!, capacity)
        ) {
          room.operators = resolveConcreteOperatorsFromDraft(kind, locatedAssignment, concreteRoom, capacity)
            ?? locatedOperators;
        }
        if (locatedAssignment && room.skip !== true) {
          syncRoomAutofillAndSlotsFromDraft({
            room,
            kind,
            locatedAssignment,
            concreteRoom,
            capacity,
            verifiedCapacity,
            isLockedDorm,
          });
        }
      }

      if (room.skip === true) {
        let wasSkippedAndActivated = false;
        const shouldActivate = shouldActivateSkippedRoomFromDraft({
          locatedAssignment,
          locatedOperators: locatedAssignment
            ? concreteOperatorsFromAssignment(kind, locatedAssignment, capacity)
            : undefined,
          roomCandidates: room.candidates,
          preserveFreshBackendCandidates,
          isLockedDorm,
          allDormLocked,
          lockedInThisRoom: lockedInThisRoom,
        });
        if (shouldActivate && locatedAssignment) {
          activateSkippedRoomFromDraft({
            room,
            kind,
            locatedAssignment,
            concreteRoom,
            capacity,
            verifiedCapacity,
            isLockedDorm,
            preferredSort,
          });
          wasSkippedAndActivated = true;
        } else if (shouldActivate) {
          room.skip = false;
          if (room.sort === undefined) room.sort = preferredSort;
          wasSkippedAndActivated = true;
        }
        const roomNames = (room.operators ?? []).map(maaOperatorSlotName);
        const roomMatchesSkippedSource = Boolean(
          locatedAssignment?.maaSource?.skip === true
          && Array.isArray(locatedAssignment.maaSource.operators)
          && !roomNames.slice(capacity).some((name) => name !== null)
          && sameAssignedSlots(roomNames, locatedAssignment.maaSource.operators.map(maaOperatorSlotName)),
        );
        if (
          !wasSkippedAndActivated
          && locatedAssignment
          && !room.use_operator_groups
          && !roomMatchesSkippedSource
          && !sameDraftAndRoomOperators(kind, room.operators, locatedAssignment, capacity)
        ) {
          room.operators = resolveConcreteOperatorsFromDraft(kind, locatedAssignment, concreteRoom, capacity)
            ?? concreteOperatorsFromAssignment(kind, locatedAssignment, capacity);
        }
      }

      if (!room.use_operator_groups) {
        const finalPresent = new Set(
          (room.operators ?? [])
            .map(maaOperatorSlotName)
            .filter((name): name is string => Boolean(name)),
        );
        const finalMissing = [...lockedInThisRoom].filter((name) => !finalPresent.has(name));
        const finalForeign = [...finalPresent].filter(
          (name) => allDormLocked.has(name) && !lockedInThisRoom.has(name),
        );
        if (finalMissing.length > 0 || finalForeign.length > 0) {
          const operators = [...new Set([...finalMissing, ...finalForeign])];
          throw new MaaExportError(
            "MAA_UNMATCHED_DORM_LOCK",
            `班次 ${shiftIndex + 1} 的宿舍锁定（${operators.join("、")}）无法在当前房间排班中消解冲突，无法安全导出 MAA；请调整排班或补全排班布局后重试。`,
            { shiftIndex, kind, roomIndex, operators },
          );
        }
      }

      assertLockedDormCapacityOrAutofillDisabled({
        room,
        kind,
        shiftIndex,
        roomIndex,
        locatedAssignment,
        verifiedCapacity,
        lockedInThisRoom,
        capacity,
      });
    });
  }

  if (shift) {
    for (let idx = 0; idx < trainingLayoutRooms.length; idx += 1) {
      const assignment = shift.rooms[trainingLayoutRooms[idx]!.id];
      if (!assignment || isImplicitRoomPlaceholder(assignment)) continue;
      const draftConflict = (assignment.operators ?? [])
        .map((name) => (typeof name === "string" ? name.trim() : ""))
        .filter((name) => name.length > 0 && allDormLocked.has(name));
      if (draftConflict.length > 0) {
        throw new MaaExportError(
          "MAA_UNMATCHED_DORM_LOCK",
          `班次 ${shiftIndex + 1} 的宿舍锁定（${draftConflict.join("、")}）仍存在于训练室草稿中，无法安全导出 MAA；请补全排班布局后重试。`,
          { shiftIndex, kind: "training", roomIndex: idx, operators: draftConflict },
        );
      }
    }
  }

  if (unmatchedDormLocked.size > 0) {
    const unmatched = [...unmatchedDormLocked];
    throw new MaaExportError(
      "MAA_UNMATCHED_DORM_LOCK",
      `班次 ${shiftIndex + 1} 的宿舍锁定（${unmatched.join("、")}）无法在缺少完整排班布局时唯一定位到具体宿舍，无法安全导出 MAA；请补全排班布局后重试。`,
      { shiftIndex, operators: unmatched },
    );
  }
}

export function downloadManualMaa(
  draft: ManualScheduleDraft,
  current: MaaJson,
  strictOrder = true,
  replacementSort = false,
  layout?: BaseBlueprint,
  exportCycle = 0,
  options?: DownloadManualMaaOptions,
): MaaJson {
  const cycleIndex = typeof exportCycle === "number" && Number.isInteger(exportCycle) && exportCycle >= 0
    ? exportCycle
    : 0;
  const preserveFreshBackendCandidates = Boolean(options?.preserveFreshBackendCandidates);
  const preferredSort = Boolean(draft.maaImport || strictOrder || replacementSort);
  const effectiveLayout = layout ?? layoutForGeneratedMaa(current);
  const capacitiesByKind = roomCapacitiesByKind(effectiveLayout);
  const roomsByGroup = layoutRoomsByMaaGroup(effectiveLayout);
  if (!draft.maaImport) {
    const preparedInput = preserveFreshBackendCandidates ? current : structuredClone(current);
    const minimumDormCount = !effectiveLayout ? minimumDormCountWithoutLayout(draft, preparedInput.plans) : 0;
    const planContexts = preparedInput.plans.map((plan, planIndex) => {
      const shift = draft.shifts[planIndex];
      const hasShiftLocks = hasDormLocksForShift(draft, planIndex, cycleIndex);
      const withoutLayoutResolution = !effectiveLayout && hasShiftLocks
        ? resolveDormAssignmentsWithoutLayout(draft, shift, planIndex, plan, [plan], minimumDormCount)
        : undefined;
      const resolvedLocks = hasShiftLocks
        ? lockedDormOperatorsForShift(
            draft,
            planIndex,
            plan,
            effectiveLayout,
            [plan],
            withoutLayoutResolution,
            cycleIndex,
            minimumDormCount,
          )
        : undefined;
      if (!preserveFreshBackendCandidates && shift) {
        for (const kind of Object.keys(plan.rooms) as (keyof MaaPlan["rooms"])[]) {
          if (kind === "training") continue;
          const rooms = plan.rooms[kind];
          if (!Array.isArray(rooms)) continue;
          const layoutRooms = roomsByGroup[kind];
          rooms.forEach((room, roomIndex) => {
            const lockedInThisRoom = kind === "dormitory"
              ? (resolvedLocks?.lockedByDormIndex[roomIndex] ?? new Set<string>())
              : new Set<string>();
            const locatedAssignment = locateAssignmentForPlanRoom({
              draft,
              shift,
              kind,
              roomIndex,
              layoutRoom: layoutRooms?.[roomIndex],
              groupOperators: room.use_operator_groups ? room.operators : undefined,
              currentPlan: plan,
              lockedInThisRoom,
              extraPlans: [plan],
              withoutLayoutResolution,
              minimumDormCount,
            });
            syncStaleRoomCandidatesFromSource(
              room,
              locatedAssignment,
              preserveFreshBackendCandidates,
              resolvedLocks?.allDormLocked ?? new Set(),
              lockedInThisRoom,
            );
          });
        }
      }
      return { shift, hasShiftLocks, withoutLayoutResolution, resolvedLocks };
    });
    const exported = prepareMaaForExport(preparedInput, strictOrder, replacementSort, true);
    exported.plans.forEach((plan, planIndex) => {
      if (effectiveLayout && !roomsByGroup.recycle?.length) {
        delete plan.rooms.recycle;
      }
      const sourcePlan = preparedInput.plans[planIndex];
      const sourceDorms = sourcePlan?.rooms.dormitory;
      const context = planContexts[planIndex]!;
      plan.rooms.dormitory?.forEach((room, roomIndex) => {
        const dormAssignment = context.shift
          ? locateAssignmentForPlanRoom({
              draft,
              shift: context.shift,
              kind: "dormitory",
              roomIndex,
              layoutRoom: roomsByGroup.dormitory?.[roomIndex],
              groupOperators: room.use_operator_groups ? room.operators : undefined,
              currentPlan: sourcePlan ?? plan,
              lockedInThisRoom: context.resolvedLocks?.lockedByDormIndex[roomIndex] ?? new Set<string>(),
              extraPlans: [sourcePlan, plan],
              withoutLayoutResolution: context.withoutLayoutResolution,
              minimumDormCount,
            })
          : undefined;
        if (
          dormAssignment?.autofill === false
          || Boolean(room.candidates?.length)
          || (dormAssignment?.autofill !== true && sourceDorms?.[roomIndex]?.autofill === false)
        ) {
          room.autofill = false;
        }
      });
      if (context.hasShiftLocks) {
        enforceDormLocksOnPlan({
          draft,
          shiftIndex: planIndex,
          merged: plan,
          currentPlan: sourcePlan ?? plan,
          extraPlans: [sourcePlan, plan],
          effectiveLayout,
          roomsByGroup,
          capacitiesByKind,
          withoutLayoutResolution: context.withoutLayoutResolution,
          resolvedLocks: context.resolvedLocks,
          minimumDormCount,
          exportCycle: cycleIndex,
          preferredSort,
          preserveFreshBackendCandidates,
        });
      }
      sanitizePlanAutofillSlots(plan, capacitiesByKind);
    });
    return exported;
  }
  const { original, baseline, sourceIndexes, originalPlanCount, originalShiftCount, shiftCountChanged } = readMaaImport(draft.maaImport);
  const minimumDormCount = !effectiveLayout
    ? minimumDormCountWithoutLayout(draft, [...current.plans, ...original.plans, ...baseline.plans])
    : 0;
  const projected = current.plans.flatMap((plan, i) =>
    sourceIndexes[i] === null && same(baseline.plans[i], plan) ? [] : [{ plan, index: i }]);
  const edited = projected.map(({ plan, index: i }) => {
    const sourceIndex = sourceIndexes[i];
    const source = typeof sourceIndex === "number" ? original.plans[sourceIndex] : undefined;
    const shift = draft.shifts[i];
    const hasShiftLocks = hasDormLocksForShift(draft, i, cycleIndex);
    const mergeExtraPlans = [source, baseline.plans[i]];
    const withoutLayoutResolution = !effectiveLayout && hasShiftLocks
      ? resolveDormAssignmentsWithoutLayout(draft, shift, i, plan, mergeExtraPlans, minimumDormCount)
      : undefined;
    const locateRecycleForShift = (originalRoom?: MaaRoom, beforeRoom?: MaaRoom): ManualRoomAssignment | undefined => {
      if (!shift) return undefined;
      const layoutRoom = roomsByGroup.recycle?.[0];
      return locateAssignmentForPlanRoom({
        draft,
        shift,
        kind: "recycle",
        roomIndex: 0,
        layoutRoom,
        groupOperators: originalRoom?.use_operator_groups
          ? originalRoom.operators
          : beforeRoom?.use_operator_groups
            ? beforeRoom.operators
            : undefined,
        currentPlan: plan,
        lockedInThisRoom: new Set<string>(),
        extraPlans: mergeExtraPlans,
        withoutLayoutResolution,
      }) ?? locateAssignmentForPlanRoom({
        draft,
        shift,
        kind: "recycle",
        roomIndex: 0,
        layoutRoom,
        groupOperators: undefined,
        currentPlan: plan,
        lockedInThisRoom: new Set<string>(),
        extraPlans: mergeExtraPlans,
        withoutLayoutResolution,
      });
    };
    const merged = source && baseline.plans[i]
      ? editedPlan(
          source,
          baseline.plans[i]!,
          plan,
          (kind, roomIndex, originalRoom, beforeRoom) => !hasDraftRoomEntry({
            draft,
            shift,
            kind,
            roomIndex,
            layoutRoom: roomsByGroup[kind]?.[roomIndex],
            originalRoom,
            beforeRoom,
            currentPlan: plan,
            extraPlans: mergeExtraPlans,
            withoutLayoutResolution,
            minimumDormCount,
          }),
          (kind, beforeRooms, originalRooms) => {
            if (kind !== "recycle") return undefined;
            if (effectiveLayout && !roomsByGroup.recycle?.length) {
              return "delete";
            }
            const beforeRoom = Array.isArray(beforeRooms) ? (beforeRooms[0] as MaaRoom | undefined) : undefined;
            const originalRoom = Array.isArray(originalRooms) ? (originalRooms[0] as MaaRoom | undefined) : undefined;
            const layoutRoom = roomsByGroup.recycle?.[0];
            const locatedRecycle = locateRecycleForShift(originalRoom, beforeRoom);
            const hasActiveRecycleDraft = Boolean(
              locatedRecycle
              && !isImplicitRoomPlaceholder(locatedRecycle)
              && (
                locatedRecycle.maaSource
                || locatedRecycle.operators.some(isOccupiedMaaOperator)
                || locatedRecycle.autofill === true
                || locatedRecycle.autofillSlots?.length
              ),
            );
            if (shift?.emptyRecycle && !hasActiveRecycleDraft) {
              return "empty";
            }
            if (locatedRecycle && !isImplicitRoomPlaceholder(locatedRecycle)) {
              if (!hasActiveRecycleDraft) return "delete";
              if (!locatedRecycle.maaSource || preserveFreshBackendCandidates) return "rebuild";
              return Array.isArray(originalRooms) && originalRooms.length > 0 ? "preserve" : "rebuild";
            }
            const hasEntry = hasDraftRoomEntry({
              draft,
              shift,
              kind: "recycle",
              roomIndex: 0,
              layoutRoom,
              originalRoom,
              beforeRoom,
              currentPlan: plan,
              extraPlans: mergeExtraPlans,
              withoutLayoutResolution,
              minimumDormCount,
            });
            return hasEntry ? "delete" : "preserve";
          },
          {
            preserveFreshBackendCandidates,
            rebuildOmittedFacility: (kind) => {
              if (kind !== "recycle") return undefined;
              const originalRoom = source.rooms.recycle?.[0] as MaaRoom | undefined;
              const locatedRecycle = locateRecycleForShift(
                originalRoom,
                baseline.plans[i]?.rooms.recycle?.[0] as MaaRoom | undefined,
              );
              if (!locatedRecycle || isImplicitRoomPlaceholder(locatedRecycle)) return undefined;
              const capacity = roomCapacityFor("recycle", 0, capacitiesByKind);
              const effectiveGroups = !same(baseline.plans[i]?.groups, plan.groups)
                ? plan.groups
                : source.groups;
              const sourceGroupOperators = originalRoom?.use_operator_groups && Array.isArray(originalRoom.operators)
                ? originalRoom.operators
                : locatedRecycle.maaSource?.useGroups && Array.isArray(locatedRecycle.maaSource.operators)
                  ? locatedRecycle.maaSource.operators
                  : undefined;
              const groupNames = (sourceGroupOperators ?? [])
                .map((entry) => (typeof entry === "string" ? entry : entry?.name ?? "").trim())
                .filter(Boolean);
              const groupMap = new Map(
                (effectiveGroups ?? [])
                  .filter((group) => typeof group?.name === "string" && Array.isArray(group.operators))
                  .map((group) => [group.name.trim(), group.operators]),
              );
              const canPreserveGroupRef = Boolean(
                sourceGroupOperators
                && assignmentMatchesOriginalGroupSelection(locatedRecycle)
                && groupNames.length > 0
                && groupNames.every((name) => groupMap.has(name)),
              );
              const operators = canPreserveGroupRef
                ? structuredClone(sourceGroupOperators!)
                : (
                  resolveConcreteOperatorsFromDraft(
                    "recycle",
                    locatedRecycle,
                    undefined,
                    capacity,
                    originalRoom,
                  ) ?? concreteOperatorsFromAssignment("recycle", locatedRecycle, capacity)
                );
              const preserveExplicitEmpty = preserveFreshBackendCandidates
                && Array.isArray(originalRoom?.candidates)
                && originalRoom.candidates.length === 0
                && Array.isArray(locatedRecycle.maaSource?.candidates)
                && locatedRecycle.maaSource.candidates.length === 0;
              return [{
                operators,
                ...(canPreserveGroupRef ? { use_operator_groups: true } : {}),
                sort: preferredSort,
                skip: locatedRecycle.maaSource?.skip ?? false,
                autofill: locatedRecycle.autofill === true,
                ...(preserveExplicitEmpty ? { candidates: [] } : {}),
              }];
            },
            shouldPreserveExplicitEmptyCandidates: (kind, roomIndex, originalRoom, beforeRoom, afterRoom) => {
              if (kind === "training") return false;
              if (!Array.isArray(originalRoom.candidates) || originalRoom.candidates.length > 0) {
                return false;
              }
              const layoutRoom = roomsByGroup[kind]?.[roomIndex];
              const located = locateAssignmentForPlanRoom({
                draft,
                shift,
                kind,
                roomIndex,
                layoutRoom,
                groupOperators: originalRoom.use_operator_groups
                  ? originalRoom.operators
                  : afterRoom.use_operator_groups
                    ? afterRoom.operators
                    : undefined,
                currentPlan: plan,
                lockedInThisRoom: new Set<string>(),
                extraPlans: mergeExtraPlans,
                withoutLayoutResolution,
                minimumDormCount,
              }) ?? (
                originalRoom.use_operator_groups || afterRoom.use_operator_groups
                  ? locateAssignmentForPlanRoom({
                      draft,
                      shift,
                      kind,
                      roomIndex,
                      layoutRoom,
                      groupOperators: undefined,
                      currentPlan: plan,
                      lockedInThisRoom: new Set<string>(),
                      extraPlans: mergeExtraPlans,
                      withoutLayoutResolution,
                      minimumDormCount,
                    })
                  : undefined
              );
              if (located) {
                return Array.isArray(located.maaSource?.candidates) && located.maaSource.candidates.length === 0;
              }
              const hasEntry = hasDraftRoomEntry({
                draft,
                shift,
                kind,
                roomIndex,
                layoutRoom,
                originalRoom,
                beforeRoom,
                currentPlan: plan,
                extraPlans: mergeExtraPlans,
                withoutLayoutResolution,
                minimumDormCount,
              });
              if (hasEntry) return false;
              if (!layoutRoom && shift) {
                const anyShiftHasUnknown = draft.shifts.some((candidateShift) => (
                  Object.entries(candidateShift.rooms).some(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === undefined)
                ));
                const maxKindRoomCount = Math.max(
                  kind === "dormitory" ? minimumDormCount : 0,
                  ...[source, baseline.plans[i], plan].map((candidatePlan) => candidatePlan?.rooms[kind]?.length ?? 0),
                );
                const allShiftEntriesForKind = draft.shifts.flatMap((candidateShift) => (
                  Object.entries(candidateShift.rooms).flatMap(([id, entry]) => (
                    inferRoomKindFromShiftEntry(id, entry) === kind && !isImplicitRoomPlaceholder(entry)
                      ? [[id, entry] as const]
                      : []
                  ))
                ));
                const distinctKindIds = new Set(allShiftEntriesForKind.map(([id]) => id));
                const claimedIndicesById = new Map<string, Set<number>>();
                const claimedIdsByIndex = new Map<number, Set<string>>();
                for (const [id, entry] of allShiftEntriesForKind) {
                  if (entry.maaSource?.kind !== undefined && entry.maaSource.kind !== kind) continue;
                  const srcIdx = entry.maaSource?.roomIndex;
                  if (typeof srcIdx !== "number" || !Number.isInteger(srcIdx) || srcIdx < 0) continue;
                  const indices = claimedIndicesById.get(id) ?? new Set<number>();
                  indices.add(srcIdx);
                  claimedIndicesById.set(id, indices);
                  const ids = claimedIdsByIndex.get(srcIdx) ?? new Set<string>();
                  ids.add(id);
                  claimedIdsByIndex.set(srcIdx, ids);
                }
                const kindEntries = Object.entries(shift.rooms).filter(([id, entry]) => (
                  inferRoomKindFromShiftEntry(id, entry) === kind && !isImplicitRoomPlaceholder(entry)
                ));
                const provenRoomIndexForEntry = (id: string, entry: ManualRoomAssignment): number | undefined => {
                  if (entry.maaSource?.kind !== undefined && entry.maaSource.kind !== kind) return undefined;
                  if (entry.maaSource?.roomIndex !== undefined) {
                    return entry.maaSource.roomIndex;
                  }
                  if (anyShiftHasUnknown) return undefined;
                  const claimedIndices = claimedIndicesById.get(id);
                  if (claimedIndices && claimedIndices.size === 1) {
                    const [soleIdx] = [...claimedIndices];
                    if (claimedIdsByIndex.get(soleIdx!)?.size === 1) {
                      return soleIdx;
                    }
                  }
                  if (maxKindRoomCount <= 1 && distinctKindIds.size <= 1) {
                    return 0;
                  }
                  return undefined;
                };
                const matchedIndices = new Set<number>();
                const unmatchedEntries: Array<readonly [string, ManualRoomAssignment]> = [];
                const ownedEntries: ManualRoomAssignment[] = [];
                for (const [id, entry] of kindEntries) {
                  const provenIdx = provenRoomIndexForEntry(id, entry);
                  if (provenIdx !== undefined) {
                    matchedIndices.add(provenIdx);
                    if (provenIdx === roomIndex) {
                      ownedEntries.push(entry);
                    }
                  } else if (
                    (entry.maaSource?.kind === undefined || entry.maaSource.kind === kind)
                    && entry.maaSource?.roomIndex === undefined
                  ) {
                    unmatchedEntries.push([id, entry]);
                  }
                }
                if (
                  ownedEntries.length === 0
                  && !anyShiftHasUnknown
                  && maxKindRoomCount > 1
                  && distinctKindIds.size <= maxKindRoomCount
                  && kindEntries.length <= maxKindRoomCount
                ) {
                  const unmatchedIndices: number[] = [];
                  for (let idx = 0; idx < maxKindRoomCount; idx += 1) {
                    if (!matchedIndices.has(idx)) unmatchedIndices.push(idx);
                  }
                  if (
                    unmatchedEntries.length > 0
                    && unmatchedEntries.length === unmatchedIndices.length
                    && unmatchedIndices.includes(roomIndex)
                    && unmatchedEntries.every(([, entry]) => !entry.maaSource)
                  ) {
                    for (const [, entry] of unmatchedEntries) {
                      ownedEntries.push(entry);
                    }
                  } else if (
                    unmatchedEntries.length > 0
                    && unmatchedIndices.includes(roomIndex)
                  ) {
                    const isEntryCompatibleWithIndex = (entry: ManualRoomAssignment, idx: number): boolean => {
                      const targetAfter = plan?.rooms[kind]?.[idx] as MaaRoom | undefined;
                      if (!targetAfter || targetAfter.use_operator_groups) return false;
                      const cap = roomCapacityFor(kind, idx, capacitiesByKind);
                      const entryNames = concreteOperatorsFromAssignment(kind, entry, cap).map(maaOperatorSlotName);
                      const targetNames = (targetAfter.operators ?? []).map(maaOperatorSlotName);
                      return sameAssignedSlots(entryNames, targetNames);
                    };
                    const entriesForRoomIndex = unmatchedEntries.filter(([, entry]) => (
                      isEntryCompatibleWithIndex(entry, roomIndex)
                    ));
                    if (entriesForRoomIndex.length === 1) {
                      const [, soleEntry] = entriesForRoomIndex[0]!;
                      const compatibleIndices = unmatchedIndices.filter((idx) => (
                        isEntryCompatibleWithIndex(soleEntry, idx)
                      ));
                      if (compatibleIndices.length === 1 && compatibleIndices[0] === roomIndex) {
                        ownedEntries.push(soleEntry);
                      }
                    }
                  }
                }
                const hasExplicitClearedEntry = ownedEntries.some((entry) => !entry.maaSource);
                const hasPreservedEmptyCandidateSource = ownedEntries.some((entry) => (
                  Array.isArray(entry.maaSource?.candidates) && entry.maaSource.candidates.length === 0
                ));
                if (hasExplicitClearedEntry && !hasPreservedEmptyCandidateSource) {
                  return false;
                }
              }
              if (afterRoom.skip === true && originalRoom.skip !== true && isEmptyConcreteProjection(afterRoom)) {
                return false;
              }
              return true;
            },
          },
        )
      : structuredClone(plan);
    if (effectiveLayout && !roomsByGroup.recycle?.length) {
      delete merged.rooms.recycle;
    }
    const mergedSnapshot = structuredClone(merged);
    const extraPlans = [mergedSnapshot, source, baseline.plans[i]];
    const resolvedLocks = lockedDormOperatorsForShift(
      draft,
      i,
      plan,
      effectiveLayout,
      extraPlans,
      withoutLayoutResolution,
      cycleIndex,
      minimumDormCount,
    );
    const { lockedByDormIndex, allDormLocked, unmatchedDormLocked } = resolvedLocks;
    for (const kind of Object.keys(merged.rooms) as (keyof MaaPlan["rooms"])[]) {
      if (kind === "training") continue;
      const rooms = merged.rooms[kind];
      if (!Array.isArray(rooms)) continue;
      const roomKind = ROOM_KIND_BY_MAA_GROUP[kind];
      const layoutRooms = roomsByGroup[kind];
      rooms.forEach((room, roomIndex) => {
        const layoutRoom = layoutRooms?.[roomIndex];
        const originalRoom = source?.rooms[kind]?.[roomIndex] as MaaRoom | undefined;
        const rawConcreteRoom = plan.rooms[kind]?.[roomIndex];
        const baselineRoom = baseline.plans[i]?.rooms[kind]?.[roomIndex];
        const lockedInThisDorm = kind === "dormitory"
          ? (lockedByDormIndex[roomIndex] ?? new Set<string>())
          : new Set<string>();
        const isLockedDorm = kind === "dormitory" && lockedInThisDorm.size > 0;
        const verifiedCapacity = kind === "dormitory" ? capacitiesByKind.dormitory?.[roomIndex] : undefined;
        const capacity = roomCapacityFor(kind, roomIndex, capacitiesByKind);

        filterForeignDormLockedCandidates(room, allDormLocked, lockedInThisDorm);

        let locatedAssignment = locateAssignmentForPlanRoom({
          draft,
          shift,
          kind,
          roomIndex,
          layoutRoom,
          groupOperators: room.use_operator_groups ? room.operators : undefined,
          currentPlan: plan,
          lockedInThisRoom: lockedInThisDorm,
          extraPlans,
          withoutLayoutResolution,
          minimumDormCount,
        });
        const hasDraftEntry = Boolean(locatedAssignment) || hasDraftRoomEntry({
          draft,
          shift,
          kind,
          roomIndex,
          layoutRoom,
          originalRoom,
          beforeRoom: baselineRoom,
          currentPlan: plan,
          extraPlans,
          withoutLayoutResolution,
          minimumDormCount,
        });
        const concreteRoom = !locatedAssignment && !hasDraftEntry && isEmptyConcreteProjection(rawConcreteRoom)
          ? undefined
          : rawConcreteRoom;

        let operatorsOrGroupChanged = false;
        if (room.use_operator_groups) {
          const groupDisallowed = locatedAssignment
            ? !assignmentMatchesOriginalGroupSelection(locatedAssignment)
            : Boolean(concreteRoom && !concreteRoom.use_operator_groups);
          if (groupDisallowed) {
            const resolvedOperators = resolveConcreteOperatorsFromDraft(kind, locatedAssignment, concreteRoom, capacity, originalRoom);
            if (resolvedOperators !== undefined) {
              room.operators = resolvedOperators;
              delete room.use_operator_groups;
              operatorsOrGroupChanged = true;
              if (!locatedAssignment) {
                locatedAssignment = locateAssignmentForPlanRoom({
                  draft,
                  shift,
                  kind,
                  roomIndex,
                  layoutRoom,
                  groupOperators: undefined,
                  currentPlan: plan,
                  lockedInThisRoom: lockedInThisDorm,
                  extraPlans,
                  withoutLayoutResolution,
                  minimumDormCount,
                });
              }
            }
          }
        }
        syncStaleRoomCandidatesFromSource(
          room,
          locatedAssignment,
          preserveFreshBackendCandidates,
          allDormLocked,
          lockedInThisDorm,
        );

        if (locatedAssignment) {
          let wasSkippedAndActivated = false;
          if (room.skip === true) {
            const locatedOps = concreteOperatorsFromAssignment(kind, locatedAssignment, capacity);
            const shouldActivate = shouldActivateSkippedRoomFromDraft({
              locatedAssignment,
              locatedOperators: locatedOps,
              roomCandidates: room.candidates,
              preserveFreshBackendCandidates,
              isLockedDorm,
              allDormLocked,
              lockedInThisRoom: lockedInThisDorm,
            });
            if (shouldActivate) {
              activateSkippedRoomFromDraft({
                room,
                kind,
                locatedAssignment,
                concreteRoom,
                originalRoom,
                capacity,
                verifiedCapacity,
                isLockedDorm,
                preferredSort,
              });
              wasSkippedAndActivated = true;
            }
          }
          if (!wasSkippedAndActivated) {
            const roomNames = (room.operators ?? []).map(maaOperatorSlotName);
            const roomMatchesSkippedSource = Boolean(
              room.skip === true
              && locatedAssignment.maaSource?.skip === true
              && Array.isArray(locatedAssignment.maaSource.operators)
              && !roomNames.slice(capacity).some((name) => name !== null)
              && sameAssignedSlots(roomNames, locatedAssignment.maaSource.operators.map(maaOperatorSlotName)),
            );
            if (
              !room.use_operator_groups
              && !roomMatchesSkippedSource
              && !sameDraftAndRoomOperators(kind, room.operators, locatedAssignment, capacity, originalRoom)
            ) {
              room.operators = resolveConcreteOperatorsFromDraft(kind, locatedAssignment, concreteRoom, capacity, originalRoom)
                ?? concreteOperatorsFromAssignment(kind, locatedAssignment, capacity);
              operatorsOrGroupChanged = true;
            }
            if (room.skip !== true) {
              syncRoomAutofillAndSlotsFromDraft({
                room,
                kind,
                locatedAssignment,
                concreteRoom,
                baselineRoom,
                capacity,
                verifiedCapacity,
                isLockedDorm,
                operatorsOrGroupChanged,
              });
            }
          }
        } else {
          const concreteAutofillSlots = kind !== "recycle"
            && concreteRoom
            && "autofill_slots" in concreteRoom
            && Array.isArray((concreteRoom as { autofill_slots?: unknown }).autofill_slots)
            ? (concreteRoom as { autofill_slots: number[] }).autofill_slots
            : undefined;
          if (concreteRoom && concreteRoom.autofill === false) {
            delete (room as MaaRoom & { autofill_slots?: unknown }).autofill_slots;
            if (room.autofill === true || (kind === "dormitory" && room.autofill === undefined)) {
              room.autofill = false;
            }
          } else if (concreteRoom) {
            if (!concreteAutofillSlots?.length) {
              delete (room as MaaRoom & { autofill_slots?: unknown }).autofill_slots;
            } else if (room.autofill !== false) {
              (room as MaaRoom & { autofill_slots?: number[] }).autofill_slots = [...concreteAutofillSlots];
            }
          }
        }

        if (room.use_operator_groups && roomKind) {
          const rawAutofillSlots = kind !== "recycle" && "autofill_slots" in room && Array.isArray(room.autofill_slots)
            ? room.autofill_slots
            : undefined;
          const autofillConflict = roomGroupConflictsWithAutofillSlots({
            capacity,
            groupOperators: room.operators,
            planGroups: merged.groups,
            autofill: room.autofill,
            autofillSlots: rawAutofillSlots,
          });
          const dormLockConflict = roomGroupConflictsWithDormLocks({
            roomKind,
            capacity,
            groupOperators: room.operators,
            planGroups: merged.groups,
            lockedInThisDorm,
            allDormLockedInShift: allDormLocked,
          });
          const matchedAssignment = locatedAssignment ?? (
            !layoutRoom && shift && kind === "dormitory" && unmatchedDormLocked.size > 0
              ? findShiftAssignmentWithoutLayout(
                  draft,
                  shift,
                  kind,
                  roomIndex,
                  room.operators,
                  plan,
                  lockedInThisDorm,
                  extraPlans,
                  minimumDormCount,
                )
              : undefined
          );
          const unverifiedDormLock = Boolean(
            kind === "dormitory"
            && unmatchedDormLocked.size > 0
            && !layoutRoom
            && !(concreteRoom && !concreteRoom.use_operator_groups)
            && !matchedAssignment,
          );
          if (autofillConflict || dormLockConflict || unverifiedDormLock) {
            const fallbackAssignment = locatedAssignment ?? matchedAssignment ?? (
              !layoutRoom && shift
                ? findShiftAssignmentWithoutLayout(
                    draft,
                    shift,
                    kind,
                    roomIndex,
                    room.operators,
                    plan,
                    lockedInThisDorm,
                    extraPlans,
                    kind === "dormitory" ? minimumDormCount : 0,
                  )
                : undefined
            );
            const resolvedOperators = resolveConcreteOperatorsFromDraft(kind, fallbackAssignment, concreteRoom, capacity, originalRoom);
            if (resolvedOperators === undefined) {
              const isAutofillOnly = autofillConflict && !dormLockConflict && !unverifiedDormLock;
              throw new MaaExportError(
                isAutofillOnly ? "MAA_GROUP_AUTOFILL_CONFLICT" : "MAA_GROUP_DORM_LOCK_CONFLICT",
                `班次 ${i + 1} 的 ${kind}[${roomIndex}] 候选分组与${isAutofillOnly ? "槽位自动补位" : "宿舍锁定"}冲突，且缺少该房间的具体干员或完整排班布局，无法安全导出 MAA；请补全排班布局后重试。`,
                { shiftIndex: i, kind, roomIndex },
              );
            }
            room.operators = resolvedOperators;
            delete room.use_operator_groups;
            if (fallbackAssignment && room.skip !== true) {
              syncRoomAutofillAndSlotsFromDraft({
                room,
                kind,
                locatedAssignment: fallbackAssignment,
                concreteRoom,
                capacity,
                verifiedCapacity,
                isLockedDorm,
              });
            }
          }
        }
        if (
          !locatedAssignment
          && !room.use_operator_groups
          && concreteRoom
          && !concreteRoom.use_operator_groups
          && !sameAssignedSlots(
            (room.operators ?? []).map(maaOperatorSlotName),
            (concreteRoom.operators ?? []).map(maaOperatorSlotName),
          )
        ) {
          room.operators = structuredClone(concreteRoom.operators);
        }
      });
    }
    enforceDormLocksOnPlan({
      draft,
      shiftIndex: i,
      merged,
      currentPlan: plan,
      extraPlans,
      effectiveLayout,
      roomsByGroup,
      capacitiesByKind,
      withoutLayoutResolution,
      resolvedLocks,
      minimumDormCount,
      exportCycle: cycleIndex,
      preferredSort,
      preserveFreshBackendCandidates,
    });
    sanitizePlanAutofillSlots(merged, capacitiesByKind);
    return merged;
  });
  const editedByIndex = new Map(projected.map(({ index }, offset) => [index, edited[offset]!]));
  // Keep the original order, inactive plans, overlapping windows and midnight boundaries
  // whenever all segments of a source plan still project to an identical final plan.
  const bySource = new Map<number, MaaPlan>();
  const keepTiming = current.plans.length === baseline.plans.length && current.plans.every((plan, i) => {
    const before = baseline.plans[i]!;
    const index = sourceIndexes[i];
    if (index === null) return same(before, plan);
    if (index === undefined) return false;
    const editedPlan = editedByIndex.get(i)!;
    const prior = bySource.get(index);
    if (!same(before.period, plan.period) || before.duration !== plan.duration || (prior && !same(prior, editedPlan))) return false;
    bySource.set(index, editedPlan);
    return true;
  });
  const plans = keepTiming
    ? original.plans.map((plan, i) => bySource.get(i) ?? structuredClone(plan))
    : edited.map((plan, offset) => {
      const currentPlan = projected[offset]!.plan;
      const updated = { ...plan, duration: currentPlan.duration };
      if (currentPlan.period) updated.period = currentPlan.period;
      else delete updated.period;
      return updated;
    });
  const output = sanitizeMaaJson({ ...original, plans });
  const hasRecycleRoom = !effectiveLayout || Boolean(roomsByGroup.recycle?.length);
  output.plans.forEach((plan) => {
    if (!hasRecycleRoom) {
      delete plan.rooms.recycle;
    }
    sanitizePlanAutofillSlots(plan, capacitiesByKind);
  });
  if (
    !keepTiming
    && (
      shiftCountChanged
      || (originalShiftCount !== undefined && plans.length !== originalShiftCount)
      || plans.length !== original.plans.length
      || plans.length !== (originalPlanCount ?? original.plans.length)
      || projected.some(({ index }) => sourceIndexes[index] === null)
    )
  ) {
    output.planTimes = `${plans.length}班`;
  }
  return output;
}
