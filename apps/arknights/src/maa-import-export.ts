import type { BaseBlueprint, MaaJson, MaaPlan, MaaRoom, RoomKind } from "@riic/arknights-domain/types";
import { prepareMaaForExport, sanitizeMaaJson } from "@riic/arknights-domain/maa-safety";
import {
  isDormOperatorLocked,
  layoutForGeneratedMaa,
  MAA_GROUP_BY_ROOM_KIND,
  maaOperatorSlotName,
  manualRoomCapacity,
  normalizeMaaScheduleForManualImport,
  parseMaaScheduleText,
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

function editedPlan(
  original: MaaPlan,
  before: MaaPlan,
  after: MaaPlan,
): MaaPlan {
  const result = structuredClone(original);
  if (!same(before.groups, after.groups)) result.groups = after.groups;
  for (const kind of Object.keys(after.rooms) as (keyof MaaPlan["rooms"])[]) {
    const originals = original.rooms[kind];
    const previous = before.rooms[kind];
    const next = after.rooms[kind]!;
    if (same(previous, next)) continue;
    // Preserve [] and missing keys unless a change actually reaches that facility.
    const rooms = (originals ?? []).slice(0, next.length).map(room => structuredClone(room));
    next.forEach((room, i) => {
      if (same(previous?.[i], room)) return;
      while (rooms.length < i) rooms.push({ skip: true });
      const edited = changedFields(originals?.[i], previous?.[i], room);
      const originalRoom = kind !== "training" ? (originals?.[i] as MaaRoom | undefined) : undefined;
      if (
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
    if (!(kind in after.rooms)) delete result.rooms[kind];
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

function lockedDormOperatorsForShift(
  draft: ManualScheduleDraft,
  shiftIndex: number,
  currentPlan: MaaPlan | undefined,
  layout?: BaseBlueprint,
  extraPlans: readonly (MaaPlan | undefined)[] = [],
): { lockedByDormIndex: Set<string>[]; allDormLocked: Set<string>; unmatchedDormLocked: Set<string> } {
  const allDormLocked = new Set<string>();
  const lockedByDormIndex: Set<string>[] = [];
  if (!draft.dormLocks?.length) return { lockedByDormIndex, allDormLocked, unmatchedDormLocked: new Set<string>() };
  const shift = draft.shifts[shiftIndex];
  const dormRooms = layout?.rooms.filter((room) => room.kind === "dormitory") ?? [];
  if (dormRooms.length > 0 && shift) {
    dormRooms.forEach((room, idx) => {
      const set = new Set<string>();
      for (const op of shift.rooms[room.id]?.operators ?? []) {
        if (typeof op !== "string") continue;
        const trimmed = op.trim();
        if (trimmed && isDormOperatorLocked(draft, shiftIndex, trimmed, 0)) {
          set.add(trimmed);
          allDormLocked.add(trimmed);
        }
      }
      lockedByDormIndex[idx] = set;
    });
    return { lockedByDormIndex, allDormLocked, unmatchedDormLocked: new Set<string>() };
  }
  const currentDorms = currentPlan?.rooms.dormitory ?? [];
  const verifiedAssignments = currentDorms.map((room, idx) => (
    shift
      ? findShiftAssignmentWithoutLayout(
          draft,
          shift,
          "dormitory",
          idx,
          room.use_operator_groups ? room.operators : undefined,
          currentPlan,
          new Set(),
          extraPlans,
        )
      : undefined
  ));
  const verifiedLockedOperators = new Set<string>();
  for (const assignment of verifiedAssignments) {
    for (const op of assignment?.operators ?? []) {
      if (typeof op !== "string") continue;
      const trimmed = op.trim();
      if (trimmed && isDormOperatorLocked(draft, shiftIndex, trimmed, 0)) {
        verifiedLockedOperators.add(trimmed);
      }
    }
  }
  currentDorms.forEach((room, idx) => {
    const set = new Set<string>();
    const verifiedAssignment = verifiedAssignments[idx];
    const entries = verifiedAssignment
      ? verifiedAssignment.operators
      : (room.use_operator_groups ? [] : (room.operators ?? []));
    for (const entry of entries) {
      const name = typeof entry === "string" ? entry.trim() : (entry?.name ?? "").trim();
      if (!name || !isDormOperatorLocked(draft, shiftIndex, name, 0)) continue;
      if (!verifiedAssignment && verifiedLockedOperators.has(name)) continue;
      set.add(name);
      allDormLocked.add(name);
    }
    lockedByDormIndex[idx] = set;
  });
  if (shift) {
    for (const [roomId, assignment] of Object.entries(shift.rooms)) {
      const inferredKind = inferRoomKindFromShiftEntry(roomId, assignment);
      if (inferredKind !== undefined && inferredKind !== "dormitory") continue;
      for (const op of assignment.operators) {
        if (typeof op !== "string") continue;
        const trimmed = op.trim();
        if (trimmed && isDormOperatorLocked(draft, shiftIndex, trimmed, 0)) {
          allDormLocked.add(trimmed);
        }
      }
    }
  }
  const matchedLocked = new Set<string>();
  for (const set of lockedByDormIndex) {
    for (const name of set) matchedLocked.add(name);
  }
  const unmatchedDormLocked = new Set<string>();
  for (const name of allDormLocked) {
    if (!matchedLocked.has(name)) unmatchedDormLocked.add(name);
  }
  return { lockedByDormIndex, allDormLocked, unmatchedDormLocked };
}

function concreteOperatorsFromAssignment(
  kind: keyof MaaPlan["rooms"],
  assignment: ManualScheduleDraft["shifts"][number]["rooms"][string] | undefined,
  capacity: number,
): MaaRoom["operators"] {
  const ops = (assignment?.operators ?? []).slice(0, capacity);
  if (kind === "recycle") {
    return ops
      .map((op) => (typeof op === "string" ? op.trim() : ""))
      .filter((op) => op.length > 0);
  }
  while (ops.length > 0 && !ops[ops.length - 1]) ops.pop();
  return ops;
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
) {
  const entries = Object.entries(shift.rooms);

  // 1. Exact source identity recorded at import time.
  const exactMatches = entries.filter(([, entry]) => (
    entry.maaSource?.kind === kind && entry.maaSource?.roomIndex === roomIndex
  ));
  if (exactMatches.length === 1) {
    const candidate = exactMatches[0]![1];
    if (
      !groupOperators
      || (
        candidate.maaSource?.useGroups === true
        && Array.isArray(candidate.maaSource.operators)
        && same(candidate.maaSource.operators, groupOperators)
      )
    ) {
      return candidate;
    }
    return undefined;
  }

  const hasUnknownRoomId = entries.some(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === undefined);
  const anyShiftHasUnknown = draft.shifts.some((candidateShift) => (
    Object.entries(candidateShift.rooms).some(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === undefined)
  ));
  const kindEntries = entries.filter(([id, entry]) => inferRoomKindFromShiftEntry(id, entry) === kind);
  const maxPlanRoomCount = Math.max(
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
    const roomIdIndexOk = inferredIndex === undefined || inferredIndex === 0;
    if (
      sourceKindOk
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
      return candidate;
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
        const assigned = new Set(entry.operators.filter((name): name is string => typeof name === "string" && name.trim().length > 0));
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
        return matchedEntry;
      }
    }
  }
  return undefined;
}

export function downloadManualMaa(
  draft: ManualScheduleDraft,
  current: MaaJson,
  strictOrder = true,
  replacementSort = false,
  layout?: BaseBlueprint,
): MaaJson {
  const effectiveLayout = layout ?? layoutForGeneratedMaa(current);
  const capacitiesByKind = roomCapacitiesByKind(effectiveLayout);
  if (!draft.maaImport) {
    const exported = prepareMaaForExport(current, strictOrder, replacementSort, true);
    exported.plans.forEach((plan, planIndex) => {
      const sourceDorms = current.plans[planIndex]?.rooms.dormitory;
      plan.rooms.dormitory?.forEach((room, roomIndex) => {
        if (sourceDorms?.[roomIndex]?.autofill === false) {
          room.autofill = false;
        }
      });
      sanitizePlanAutofillSlots(plan, capacitiesByKind);
    });
    return exported;
  }
  const { original, baseline, sourceIndexes, originalPlanCount, originalShiftCount, shiftCountChanged } = readMaaImport(draft.maaImport);
  const roomsByGroup = layoutRoomsByMaaGroup(effectiveLayout);
  const projected = current.plans.flatMap((plan, i) =>
    sourceIndexes[i] === null && same(baseline.plans[i], plan) ? [] : [{ plan, index: i }]);
  const edited = projected.map(({ plan, index: i }) => {
    const sourceIndex = sourceIndexes[i];
    const source = typeof sourceIndex === "number" ? original.plans[sourceIndex] : undefined;
    const merged = source && baseline.plans[i]
      ? editedPlan(source, baseline.plans[i]!, plan)
      : structuredClone(plan);
    const mergedSnapshot = structuredClone(merged);
    const extraPlans = [mergedSnapshot, source, baseline.plans[i]];
    const shift = draft.shifts[i];
    const { lockedByDormIndex, allDormLocked, unmatchedDormLocked } = lockedDormOperatorsForShift(
      draft,
      i,
      plan,
      effectiveLayout,
      extraPlans,
    );
    for (const kind of Object.keys(merged.rooms) as (keyof MaaPlan["rooms"])[]) {
      if (kind === "training") continue;
      const rooms = merged.rooms[kind];
      if (!Array.isArray(rooms)) continue;
      const roomKind = ROOM_KIND_BY_MAA_GROUP[kind];
      const layoutRooms = roomsByGroup[kind];
      rooms.forEach((room, roomIndex) => {
        const layoutRoom = layoutRooms?.[roomIndex];
        const assignment = shift && layoutRoom ? shift.rooms[layoutRoom.id] : undefined;
        const concreteRoom = plan.rooms[kind]?.[roomIndex];
        if (room.use_operator_groups) {
          const groupDisallowed = shift && layoutRoom
            ? !assignment?.maaSource?.useGroups
            : Boolean(concreteRoom && !concreteRoom.use_operator_groups);
          if (groupDisallowed) {
            let resolvedOperators: MaaRoom["operators"] | undefined;
            if (concreteRoom && !concreteRoom.use_operator_groups) {
              resolvedOperators = structuredClone(concreteRoom.operators);
            } else if (layoutRoom) {
              resolvedOperators = concreteOperatorsFromAssignment(
                kind,
                assignment,
                roomCapacityFor(kind, roomIndex, capacitiesByKind),
              );
            }
            if (resolvedOperators !== undefined) {
              room.operators = resolvedOperators;
              delete room.use_operator_groups;
            }
          }
        }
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
        } else if (shift && layoutRoom) {
          if (
            assignment
            && assignment.autofill !== false
            && !assignment.autofillSlots?.length
            && !concreteAutofillSlots?.length
          ) {
            delete (room as MaaRoom & { autofill_slots?: unknown }).autofill_slots;
          } else if (
            assignment
            && assignment.autofill !== false
            && concreteAutofillSlots?.length
            && "autofill_slots" in room
          ) {
            (room as MaaRoom & { autofill_slots?: number[] }).autofill_slots = [...concreteAutofillSlots];
          }
        } else if (concreteRoom) {
          if (!concreteAutofillSlots?.length) {
            delete (room as MaaRoom & { autofill_slots?: unknown }).autofill_slots;
          } else if (room.autofill !== false) {
            (room as MaaRoom & { autofill_slots?: number[] }).autofill_slots = [...concreteAutofillSlots];
          }
        }
        const capacity = roomCapacityFor(kind, roomIndex, capacitiesByKind);
        if (room.use_operator_groups && roomKind) {
          const lockedInThisDorm = kind === "dormitory"
            ? (lockedByDormIndex[roomIndex] ?? new Set<string>())
            : new Set<string>();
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
          const matchedAssignment = !layoutRoom && shift && kind === "dormitory" && unmatchedDormLocked.size > 0
            ? findShiftAssignmentWithoutLayout(
                draft,
                shift,
                kind,
                roomIndex,
                room.operators,
                plan,
                lockedInThisDorm,
                extraPlans,
              )
            : undefined;
          const unverifiedDormLock = Boolean(
            kind === "dormitory"
            && unmatchedDormLocked.size > 0
            && !layoutRoom
            && !(concreteRoom && !concreteRoom.use_operator_groups)
            && !matchedAssignment,
          );
          if (autofillConflict || dormLockConflict || unverifiedDormLock) {
            let resolvedOperators: MaaRoom["operators"] | undefined;
            if (concreteRoom && !concreteRoom.use_operator_groups) {
              resolvedOperators = structuredClone(concreteRoom.operators);
            } else if (shift && layoutRoom) {
              resolvedOperators = concreteOperatorsFromAssignment(kind, assignment, capacity);
            } else if (shift) {
              const fallbackAssignment = matchedAssignment ?? findShiftAssignmentWithoutLayout(
                draft,
                shift,
                kind,
                roomIndex,
                room.operators,
                plan,
                lockedInThisDorm,
                extraPlans,
              );
              if (fallbackAssignment) {
                resolvedOperators = concreteOperatorsFromAssignment(kind, fallbackAssignment, capacity);
              }
            }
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
          }
        }
        if (
          !room.use_operator_groups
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
    if (allDormLocked.size > 0) {
      const dormLayoutRooms = roomsByGroup.dormitory;
      // 1. Reconstruct any omitted/missing dormitory slots that hold locked operators (Medium #1).
      for (let dormIndex = 0; dormIndex < lockedByDormIndex.length; dormIndex += 1) {
        const lockedInThisDorm = lockedByDormIndex[dormIndex];
        if (!lockedInThisDorm || lockedInThisDorm.size === 0) continue;
        if (merged.rooms.dormitory?.[dormIndex]) continue;
        const dormLayoutRoom = dormLayoutRooms?.[dormIndex];
        const concreteDorm = plan.rooms.dormitory?.[dormIndex];
        const locatedAssignment = shift && dormLayoutRoom
          ? shift.rooms[dormLayoutRoom.id]
          : shift
            ? findShiftAssignmentWithoutLayout(
                draft,
                shift,
                "dormitory",
                dormIndex,
                undefined,
                plan,
                lockedInThisDorm,
                extraPlans,
              )
            : undefined;
        const capacity = roomCapacityFor("dormitory", dormIndex, capacitiesByKind);
        const canLocate = Boolean(shift && (dormLayoutRoom || locatedAssignment));
        const locatedOperators = canLocate
          ? concreteOperatorsFromAssignment("dormitory", locatedAssignment, capacity)
          : undefined;
        const locatedNames = new Set(
          (locatedOperators ?? [])
            .map(maaOperatorSlotName)
            .filter((name): name is string => Boolean(name)),
        );
        const missingFromLocated = [...lockedInThisDorm].filter((name) => !locatedNames.has(name));
        const foreignInLocated = [...locatedNames].filter(
          (name) => allDormLocked.has(name) && !lockedInThisDorm.has(name),
        );
        if (locatedOperators === undefined || missingFromLocated.length > 0 || foreignInLocated.length > 0) {
          const operators = missingFromLocated.length > 0
            ? missingFromLocated
            : foreignInLocated.length > 0
              ? foreignInLocated
              : [...lockedInThisDorm];
          throw new MaaExportError(
            "MAA_UNMATCHED_DORM_LOCK",
            `班次 ${i + 1} 的宿舍锁定（${operators.join("、")}）无法在缺少完整排班布局时唯一定位到具体宿舍，无法安全导出 MAA；请补全排班布局后重试。`,
            { shiftIndex: i, kind: "dormitory", roomIndex: dormIndex, operators },
          );
        }
        const mergedDorms = merged.rooms.dormitory ?? (merged.rooms.dormitory = []);
        while (mergedDorms.length < dormIndex) {
          mergedDorms.push({ skip: true } as MaaRoom);
        }
        const hasCandidates = Boolean(locatedAssignment?.maaSource?.candidates?.length);
        const isFullWithLock = locatedOperators.filter(isOccupiedMaaOperator).length >= capacity;
        const reconstructedAutofill = isFullWithLock || hasCandidates
          ? false
          : locatedAssignment?.autofill !== undefined
            ? locatedAssignment.autofill
            : concreteDorm?.autofill !== undefined
              ? concreteDorm.autofill
              : true;
        const reconstructed: MaaRoom = {
          operators: locatedOperators,
          sort: true,
          skip: locatedAssignment?.maaSource?.skip ?? false,
          autofill: reconstructedAutofill,
          ...(reconstructedAutofill !== false && locatedAssignment?.autofillSlots?.length
            ? { autofill_slots: [...locatedAssignment.autofillSlots] }
            : {}),
          ...(hasCandidates ? { candidates: locatedAssignment!.maaSource!.candidates!.slice() } : {}),
        };
        mergedDorms[dormIndex] = reconstructed;
      }

      // 2. Validate every room in the shift so locked operators only appear in their assigned dorm (High #2)
      //    and full locked dormitories always disable autofill (Medium #2).
      for (const kind of Object.keys(merged.rooms) as (keyof MaaPlan["rooms"])[]) {
        if (kind === "training") continue;
        const rooms = merged.rooms[kind];
        if (!Array.isArray(rooms)) continue;
        const layoutRooms = roomsByGroup[kind];
        rooms.forEach((room, roomIndex) => {
          const lockedInThisRoom = kind === "dormitory"
            ? (lockedByDormIndex[roomIndex] ?? new Set<string>())
            : new Set<string>();
          const capacity = roomCapacityFor(kind, roomIndex, capacitiesByKind);
          const layoutRoom = layoutRooms?.[roomIndex];
          if (room.use_operator_groups) {
            if (kind === "dormitory" && lockedInThisRoom.size > 0) {
              const assignment = shift && layoutRoom
                ? shift.rooms[layoutRoom.id]
                : shift
                  ? findShiftAssignmentWithoutLayout(
                      draft,
                      shift,
                      "dormitory",
                      roomIndex,
                      room.operators,
                      plan,
                      lockedInThisRoom,
                      extraPlans,
                    )
                  : undefined;
              const occupiedCount = assignment
                ? concreteOperatorsFromAssignment("dormitory", assignment, capacity).filter(isOccupiedMaaOperator).length
                : lockedInThisRoom.size;
              if (occupiedCount >= capacity) {
                room.autofill = false;
                delete (room as MaaRoom & { autofill_slots?: unknown }).autofill_slots;
              }
            }
            return;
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
          if (missingLocked.length > 0 || foreignLocked.length > 0) {
            const locatedAssignment = shift && layoutRoom
              ? shift.rooms[layoutRoom.id]
              : shift
                ? findShiftAssignmentWithoutLayout(
                    draft,
                    shift,
                    kind,
                    roomIndex,
                    undefined,
                    plan,
                    lockedInThisRoom,
                    extraPlans,
                  )
                : undefined;
            const canLocate = Boolean(shift && (layoutRoom || locatedAssignment));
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
            if (locatedOperators === undefined || stillMissing.length > 0 || stillForeign.length > 0) {
              const operators = [...new Set([...missingLocked, ...foreignLocked, ...stillMissing, ...stillForeign])];
              throw new MaaExportError(
                "MAA_UNMATCHED_DORM_LOCK",
                `班次 ${i + 1} 的宿舍锁定（${operators.join("、")}）无法在缺少完整排班布局时唯一定位到具体宿舍，无法安全导出 MAA；请补全排班布局后重试。`,
                { shiftIndex: i, kind, roomIndex, operators },
              );
            }
            room.operators = locatedOperators;
            if (room.skip === true && (lockedInThisRoom.size > 0 || locatedOperators.some(isOccupiedMaaOperator))) {
              room.skip = locatedAssignment?.maaSource?.skip ?? false;
            }
          }
          if (
            kind === "dormitory"
            && lockedInThisRoom.size > 0
            && (room.operators ?? []).filter(isOccupiedMaaOperator).length >= capacity
          ) {
            room.autofill = false;
            delete (room as MaaRoom & { autofill_slots?: unknown }).autofill_slots;
          }
        });
      }

      if (unmatchedDormLocked.size > 0) {
        const unmatched = [...unmatchedDormLocked];
        throw new MaaExportError(
          "MAA_UNMATCHED_DORM_LOCK",
          `班次 ${i + 1} 的宿舍锁定（${unmatched.join("、")}）无法在缺少完整排班布局时唯一定位到具体宿舍，无法安全导出 MAA；请补全排班布局后重试。`,
          { shiftIndex: i, operators: unmatched },
        );
      }
    }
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
    ? original.plans.map((plan, i) => bySource.get(i) ?? plan)
    : edited.map((plan, offset) => {
      const currentPlan = projected[offset]!.plan;
      const updated = { ...plan, duration: currentPlan.duration };
      if (currentPlan.period) updated.period = currentPlan.period;
      else delete updated.period;
      return updated;
    });
  const output = sanitizeMaaJson({ ...original, plans });
  output.plans.forEach((plan) => {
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
