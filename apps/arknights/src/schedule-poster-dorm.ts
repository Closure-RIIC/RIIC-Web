import type { BaseBlueprint } from "@riic/arknights-domain/types";
import {
  assignManualOperator,
  dormSlotLocksAt,
  findManualOperatorConflict,
  manualRoomCapacity,
  scheduledShiftWithDormLocks,
  type ManualOperatorConflict,
  type ManualRoomAssignment,
  type ManualScheduleDraft,
} from "./manual-schedule.ts";

export const POSTER_DORM_SLOTS = 6;

export type PosterDormPosition = {
  roomId: string;
  slotIndex: number;
};

export type PosterDormSlotTarget = PosterDormPosition & {
  posterSlot: number;
  operator: string | null;
  source: "dorm" | "legacy-hanger" | "empty";
  isLegacyHanger: boolean;
};

function dormPositions(layout: BaseBlueprint): PosterDormPosition[] {
  const rooms = layout.rooms.filter(room => room.kind === "dormitory");
  const capacities = rooms.map(room => manualRoomCapacity(room));
  const maxCapacity = capacities.reduce((max, cap) => Math.max(max, cap), 0);
  const positions: PosterDormPosition[] = [];
  for (let slotIndex = 0; slotIndex < maxCapacity; slotIndex++) {
    for (let roomIndex = 0; roomIndex < rooms.length; roomIndex++) {
      if (slotIndex < capacities[roomIndex]!) {
        positions.push({ roomId: rooms[roomIndex]!.id, slotIndex });
      }
    }
  }
  return positions;
}

export function posterDormSlotCount(layout: BaseBlueprint): number {
  return Math.min(POSTER_DORM_SLOTS, dormPositions(layout).length);
}

function normalizeLegacyHanger(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolve every visible poster dorm card to its exact backing `(roomId, slotIndex)`.
 * Fixed occupants are compacted vertically so empty/AUTO beds never push real
 * occupants off the poster; empty cards map to the first available empty beds.
 */
export function posterDormSlotTargets(
  layout: BaseBlueprint,
  draft: ManualScheduleDraft,
  shiftIndex: number,
  legacyHanger: string | null = null,
): PosterDormSlotTarget[] {
  const shift = scheduledShiftWithDormLocks(draft, shiftIndex);
  const positions = dormPositions(layout);
  const slotCount = Math.min(POSTER_DORM_SLOTS, positions.length);
  if (!shift || slotCount === 0) return [];

  const slotLocks = dormSlotLocksAt(draft, shiftIndex);
  const occupied: Array<PosterDormPosition & { operator: string }> = [];
  const empty: PosterDormPosition[] = [];
  for (const position of positions) {
    const raw = shift.rooms[position.roomId]?.operators[position.slotIndex];
    const name = typeof raw === "string" && raw.trim().length > 0 ? raw : null;
    if (name) {
      occupied.push({ ...position, operator: name });
    } else if (!slotLocks.some(lock => !lock.operator && lock.roomId === position.roomId && lock.slotIndex === position.slotIndex)) {
      empty.push(position);
    }
  }

  const targets: PosterDormSlotTarget[] = [];
  const visibleOccupied = occupied.slice(0, slotCount);
  for (const entry of visibleOccupied) {
    targets.push({
      posterSlot: targets.length,
      roomId: entry.roomId,
      slotIndex: entry.slotIndex,
      operator: entry.operator,
      source: "dorm",
      isLegacyHanger: false,
    });
  }

  const remaining = slotCount - targets.length;
  for (let index = 0; index < remaining; index++) {
    const bed = empty[index];
    if (!bed) break;
    targets.push({
      posterSlot: targets.length,
      roomId: bed.roomId,
      slotIndex: bed.slotIndex,
      operator: null,
      source: "empty",
      isLegacyHanger: false,
    });
  }

  // Legacy work files stored a poster-only last card separately from the shared
  // schedule. Only surface it when it fits in an empty poster card AND is not
  // already assigned in any room of the same shift.
  const legacy = normalizeLegacyHanger(legacyHanger);
  if (
    legacy
    && visibleOccupied.length < targets.length
    && !findManualOperatorConflict(shift, legacy, "", -1)
  ) {
    const last = targets[targets.length - 1]!;
    targets[targets.length - 1] = {
      ...last,
      operator: legacy,
      source: "legacy-hanger",
      isLegacyHanger: true,
    };
  }

  return targets;
}

export function posterDormPosition(
  layout: BaseBlueprint,
  posterSlot: number,
  draft?: ManualScheduleDraft,
  shiftIndex?: number,
  legacyHanger: string | null = null,
): PosterDormPosition | null {
  const positions = dormPositions(layout);
  const slotCount = Math.min(POSTER_DORM_SLOTS, positions.length);
  if (!Number.isInteger(posterSlot) || posterSlot < 0 || posterSlot >= slotCount) return null;
  if (draft !== undefined && shiftIndex !== undefined) {
    const target = posterDormSlotTargets(layout, draft, shiftIndex, legacyHanger)[posterSlot];
    return target ? { roomId: target.roomId, slotIndex: target.slotIndex } : null;
  }
  return positions[posterSlot] ?? null;
}

/** Read fixed occupants vertically, without letting AUTO or empty beds consume poster slots. */
export function posterDormOperators(
  layout: BaseBlueprint,
  draft: ManualScheduleDraft,
  shiftIndex: number,
  legacyHanger: string | null = null,
): (string | null)[] {
  const slotCount = posterDormSlotCount(layout);
  const targets = posterDormSlotTargets(layout, draft, shiftIndex, legacyHanger);
  return Array.from({ length: slotCount }, (_, index) => targets[index]?.operator ?? null);
}

function restoreDormRoomMetadataAfterClear(
  assignment: ManualRoomAssignment,
  previous: ManualRoomAssignment | undefined,
): void {
  if (!previous) return;
  if (previous.autofill === undefined) {
    delete assignment.autofill;
  } else {
    assignment.autofill = previous.autofill;
  }
  if (previous.autofill !== false && previous.autofillSlots?.length) {
    const preserved = previous.autofillSlots.filter(index => !assignment.operators[index]);
    if (preserved.length) {
      assignment.autofillSlots = preserved;
    } else {
      delete assignment.autofillSlots;
    }
  } else {
    delete assignment.autofillSlots;
  }
  if (previous.candidates !== undefined) {
    assignment.candidates = [...previous.candidates];
  } else {
    delete assignment.candidates;
  }
  if (previous.skip !== undefined) {
    assignment.skip = previous.skip;
  } else {
    delete assignment.skip;
  }
  if (previous.useGroups !== undefined) {
    assignment.useGroups = previous.useGroups;
  } else {
    delete assignment.useGroups;
  }
  if (previous.maaGroupName !== undefined) {
    assignment.maaGroupName = previous.maaGroupName;
  } else {
    delete assignment.maaGroupName;
  }
}

/**
 * Incrementally update only the single dormitory bed mapped to `posterSlot`,
 * preserving all other dorm occupants (including #7+), `dormLocks`, `autofill`,
 * unrelated `autofillSlots`, and `maaSource`.
 */
export function assignPosterDormOperator<TDraft extends ManualScheduleDraft>(options: {
  layout: BaseBlueprint;
  draft: TDraft;
  shiftIndex: number;
  posterSlot: number;
  operator: string | null;
  legacyHanger?: string | null;
  moveExisting?: boolean;
}): { draft: TDraft; conflict: ManualOperatorConflict | null } {
  const { layout, draft, shiftIndex, posterSlot, operator, legacyHanger = null, moveExisting } = options;
  const targets = posterDormSlotTargets(layout, draft, shiftIndex, legacyHanger);
  if (!Number.isInteger(posterSlot) || posterSlot < 0 || posterSlot >= targets.length) {
    return { draft, conflict: null };
  }
  const target = targets[posterSlot]!;
  if (dormSlotLocksAt(draft, shiftIndex).some(lock => lock.roomId === target.roomId && lock.slotIndex === target.slotIndex)) {
    return { draft, conflict: null };
  }
  const shift = draft.shifts[shiftIndex];
  if (!shift) return { draft, conflict: null };

  const previousRoom = shift.rooms[target.roomId];
  const currentBedOperator = previousRoom?.operators[target.slotIndex] ?? null;
  let workingDraft: TDraft = draft;

  if (operator === null) {
    if (currentBedOperator !== null) {
      const cleared = assignManualOperator({
        draft: workingDraft,
        layout,
        shiftIndex,
        roomId: target.roomId,
        slotIndex: target.slotIndex,
        operator: null,
      });
      if (cleared.draft === draft) return { draft, conflict: null };
      workingDraft = cleared.draft as TDraft;
      const updatedRoom = workingDraft.shifts[shiftIndex]?.rooms[target.roomId];
      if (updatedRoom) {
        restoreDormRoomMetadataAfterClear(updatedRoom, previousRoom);
      }
    }
  } else {
    const assigned = assignManualOperator({
      draft: workingDraft,
      layout,
      shiftIndex,
      roomId: target.roomId,
      slotIndex: target.slotIndex,
      operator,
      moveExisting,
    });
    if (assigned.conflict && !moveExisting) {
      return { draft, conflict: assigned.conflict };
    }
    workingDraft = assigned.draft as TDraft;
  }

  // Migrate a non-conflicting legacy sixth-card hanger into its mapped empty
  // bed if the user edited a different card, using conflict validation so a
  // duplicate-operator draft can never be written silently.
  const legacyTarget = targets.find(item => item.source === "legacy-hanger");
  if (
    legacyTarget
    && legacyTarget.posterSlot !== posterSlot
    && legacyTarget.operator
    && legacyTarget.operator !== operator
  ) {
    const migrated = assignManualOperator({
      draft: workingDraft,
      layout,
      shiftIndex,
      roomId: legacyTarget.roomId,
      slotIndex: legacyTarget.slotIndex,
      operator: legacyTarget.operator,
      moveExisting: false,
    });
    if (!migrated.conflict) {
      workingDraft = migrated.draft as TDraft;
    }
  }

  return { draft: workingDraft, conflict: null };
}
