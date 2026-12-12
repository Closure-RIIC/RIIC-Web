import type { DormSlotLockInput, ManualScheduleMode } from "@riic/contracts/solver-http";
import type { ManualScheduleDraft, ManualShift } from "./manual-schedule.ts";

export interface ManualDormLock {
  roomId: string;
  slotIndex: number;
  fromShift: number;
  operator: string | null;
}

export function readManualDormLocks(value: unknown, shiftCount: number): ManualDormLock[] {
  if (!Array.isArray(value)) return [];
  const locks: ManualDormLock[] = [];
  const slots = new Set<string>();
  const operators = new Set<string>();
  for (const entry of value) {
    const lock = entry as Partial<ManualDormLock> | null;
    if (
      !lock
      || typeof lock.roomId !== "string"
      || !lock.roomId
      || typeof lock.slotIndex !== "number"
      || !Number.isInteger(lock.slotIndex)
      || lock.slotIndex < 0
      || lock.slotIndex >= 5
      || typeof lock.fromShift !== "number"
      || !Number.isInteger(lock.fromShift)
      || lock.fromShift < 0
      || lock.fromShift >= shiftCount
      || (lock.operator !== null && (typeof lock.operator !== "string" || !lock.operator.trim()))
    ) {
      continue;
    }
    const normalizedOperator = lock.operator === null ? null : lock.operator.trim();
    const key = `${lock.roomId}:${lock.slotIndex}`;
    if (slots.has(key) || (normalizedOperator && operators.has(normalizedOperator))) continue;
    slots.add(key);
    if (normalizedOperator) operators.add(normalizedOperator);
    locks.push({
      roomId: lock.roomId,
      slotIndex: lock.slotIndex,
      fromShift: lock.fromShift,
      operator: normalizedOperator,
    });
  }
  return locks;
}

export function dormSlotLocksAt(
  draft: Pick<ManualScheduleDraft, "dormSlotLocks"> & { scheduleMode?: ManualScheduleMode },
  shiftIndex: number,
  cycle = 0,
): ManualDormLock[] {
  return draft.dormSlotLocks?.filter((lock) => (
    draft.scheduleMode === "sequential"
      ? cycle === 0 && lock.fromShift <= shiftIndex
      : cycle > 0 || lock.fromShift <= shiftIndex
  )) ?? [];
}

export function toContractDormSlotLocks(
  slotLocks: readonly ManualDormLock[] | undefined,
  shiftCount: number,
): DormSlotLockInput[] {
  if (!slotLocks?.length || shiftCount <= 0) return [];
  return readManualDormLocks(slotLocks, shiftCount)
    .map((lock): DormSlotLockInput => ({
      room_id: lock.roomId,
      slot_index: lock.slotIndex,
      from_shift: lock.fromShift,
      operator: lock.operator,
    }))
    .sort((a, b) =>
      a.room_id.localeCompare(b.room_id)
      || a.slot_index - b.slot_index
      || a.from_shift - b.from_shift
      || (a.operator ?? "").localeCompare(b.operator ?? ""),
    );
}

export const dormLocksAt = dormSlotLocksAt;

export function applyDormLocks(shift: ManualShift, locks: readonly ManualDormLock[]): ManualShift {
  if (!locks.length) return shift;
  const occupants = new Set(locks.flatMap((lock) => (lock.operator ? [lock.operator] : [])));
  const rooms = Object.fromEntries(
    Object.entries(shift.rooms).map(([id, room]) => [
      id,
      {
        ...room,
        operators: room.operators.map((name) => (name && occupants.has(name) ? null : name)),
        ...(room.autofillSlots ? { autofillSlots: [...room.autofillSlots] } : {}),
      },
    ]),
  );
  for (const { roomId, slotIndex, operator } of locks) {
    const room = (rooms[roomId] ??= { operators: [] });
    delete room.implicitDefault;
    while (room.operators.length <= slotIndex) room.operators.push(null);
    room.operators[slotIndex] = operator;
    if (room.autofillSlots?.length) {
      const nextAutofillSlots = room.autofillSlots.filter((idx) => idx !== slotIndex);
      if (nextAutofillSlots.length) room.autofillSlots = nextAutofillSlots;
      else delete room.autofillSlots;
    }
  }
  return { ...shift, rooms };
}

export function scheduledShiftWithDormLocks(
  draft: ManualScheduleDraft,
  shiftIndex: number,
): ManualShift | undefined {
  const shift = draft.shifts[shiftIndex];
  return shift && applyDormLocks(shift, dormSlotLocksAt(draft, shiftIndex));
}

export function slotLocksToDormLockStrings(
  slotLocks: readonly ManualDormLock[],
  shiftCount: number,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const lock of slotLocks) {
    if (!lock.operator) continue;
    for (let shiftIndex = lock.fromShift; shiftIndex < shiftCount; shiftIndex += 1) {
      const entry = `${shiftIndex}:${lock.operator}`;
      if (!seen.has(entry)) {
        seen.add(entry);
        result.push(entry);
      }
    }
  }
  return result;
}
