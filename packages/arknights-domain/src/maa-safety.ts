import { stripInternalFields } from "./internal-field-safety.ts";
import type { MaaJson, MaaRoom, MaaRooms } from "./types.ts";

const MAA_ROOM_KINDS = [
  "trading",
  "manufacture",
  "power",
  "control",
  "dormitory",
  "meeting",
  "hire",
  "processing",
] as const satisfies readonly (keyof MaaRooms)[];

const ALL_MAA_ROOM_KINDS = [
  ...MAA_ROOM_KINDS,
  "recycle",
  "training",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validCandidates(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((candidate) => typeof candidate === "string");
}

const PRESET_ROOM_KINDS = new Set(["control", "meeting", "manufacture", "trading", "power", "hire", "recycle"]);

// Only the solver assigns queue numbers. Reject a queue if the named roster
// cannot be preserved verbatim through the public download projection.
export function isValidMaaPresetSlot(kind: string, slot: unknown): slot is { preset_queue: number } {
  if (!PRESET_ROOM_KINDS.has(kind) || !isRecord(slot)) return false;
  const queue = slot.preset_queue;
  const operators = slot.operators;
  return typeof queue === "number" && Number.isInteger(queue) && queue >= 1 && queue <= 3
    && [slot.skip, slot.use_operator_groups, slot.autofill].every((flag) => flag == null || flag === false)
    && [slot.candidates, slot.autofill_slots].every((list) => list === undefined || (Array.isArray(list) && !list.length))
    && validCandidates(operators) && operators.length > 0
    && operators.every((name) => name.trim() === name && name !== "" && name !== "null")
    && new Set(operators).size === operators.length;
}

export function hasValidMaaPresetQueues(value: unknown, expectedPlans: number): boolean {
  if (!hasValidMaaShape(value) || value.plans.length !== expectedPlans) return false;
  let found = false;
  for (const plan of value.plans) {
    for (const [kind, rooms] of Object.entries(plan.rooms)) {
      if (!Array.isArray(rooms)) continue;
      for (const slot of rooms) {
        if (!isRecord(slot) || !("preset_queue" in slot)) continue;
        if (!isValidMaaPresetSlot(kind, slot)) return false;
        found = true;
      }
    }
  }
  return found;
}

export function isValidMaaOperatorEntry(entry: unknown): boolean {
  if (entry === null || typeof entry === "string") return true;
  if (!isRecord(entry)) return false;
  if (typeof entry.name !== "string" || entry.name.trim().length === 0) return false;
  if (entry.skill !== undefined && entry.skill !== null) {
    if (
      typeof entry.skill !== "number"
      || !Number.isInteger(entry.skill)
      || entry.skill < 0
      || entry.skill > 255
    ) {
      return false;
    }
  }
  return true;
}

export function hasValidMaaShape(
  value: unknown,
  options: { requireNonEmptyRooms?: boolean } = {},
): value is MaaJson {
  if (!isRecord(value) || !Array.isArray(value.plans) || value.plans.length === 0) return false;
  for (const plan of value.plans) {
    if (
      !isRecord(plan)
      || typeof plan.name !== "string"
      || plan.name.trim().length === 0
      || !isRecord(plan.rooms)
    ) {
      return false;
    }
    let hasAnyRoomKind = false;
    for (const roomKind of ALL_MAA_ROOM_KINDS) {
      const rooms = (plan.rooms as Record<string, unknown>)[roomKind];
      if (rooms === undefined) continue;
      hasAnyRoomKind = true;
      if (!Array.isArray(rooms)) return false;
      if (roomKind === "training") {
        if (!rooms.every((room) =>
          isRecord(room)
          && (room.operatorsA === undefined || validCandidates(room.operatorsA))
          && (room.operatorsB === undefined || validCandidates(room.operatorsB))
          && (room.operators === undefined || validCandidates(room.operators))
          && (room.skip === undefined || room.skip === null || typeof room.skip === "boolean")
        )) {
          return false;
        }
        continue;
      }
      if (!rooms.every((room) =>
        isRecord(room)
        && Array.isArray(room.operators)
        && room.operators.every(isValidMaaOperatorEntry)
      )) {
        return false;
      }
    }
    if (options.requireNonEmptyRooms && !hasAnyRoomKind) return false;
  }
  return true;
}

/**
 * Removes internal runtime fields while preserving the MAA protocol's room-level
 * operator candidates. `candidates` remains blocked everywhere else because the
 * server also uses that name for private executable and data-path diagnostics.
 */
export function sanitizeMaaJson<T extends MaaJson>(maa: T): T {
  const source = structuredClone(maa);
  const sanitized = stripInternalFields(source);

  if (!Array.isArray(source.plans) || !Array.isArray(sanitized.plans)) {
    return sanitized;
  }

  source.plans.forEach((sourcePlan, planIndex) => {
    const sanitizedPlan = sanitized.plans[planIndex];
    if (!sanitizedPlan || !isRecord(sourcePlan) || !isRecord(sourcePlan.rooms) || !isRecord(sanitizedPlan.rooms)) return;

    // Training uses role-specific candidate lists; only these public fields travel to MAA.
    if (Array.isArray(sourcePlan.rooms.training)) {
      const sanitizedTraining = sourcePlan.rooms.training
        .filter(isRecord)
        .map((room) => ({
          ...(validCandidates(room.operatorsA) ? { operatorsA: [...room.operatorsA] } : {}),
          ...(validCandidates(room.operatorsB) ? { operatorsB: [...room.operatorsB] } : {}),
          ...(typeof room.skip === "boolean" ? { skip: room.skip } : {}),
        }));
      sanitizedPlan.rooms.training = sanitizedTraining;
      // Older solver payloads stored an unrelated private training object under this key.
      if (
        sourcePlan.rooms.training.length
        && sourcePlan.rooms.training.every((room) => isRecord(room) && "operators" in room)
        && !sanitizedTraining.some((room) => Object.keys(room).length)
      ) {
        delete sanitizedPlan.rooms.training;
      }
    }
    if (Array.isArray(sourcePlan.rooms.recycle) && Array.isArray(sanitizedPlan.rooms.recycle)) {
      sourcePlan.rooms.recycle.forEach((room, index) => {
        if (isRecord(room) && validCandidates(room.candidates) && isRecord(sanitizedPlan.rooms.recycle![index])) {
          sanitizedPlan.rooms.recycle![index]!.candidates = [...room.candidates];
        }
      });
    }

    for (const roomKind of MAA_ROOM_KINDS) {
      const sourceRooms = sourcePlan.rooms[roomKind];
      const sanitizedRooms = sanitizedPlan.rooms[roomKind];
      if (!Array.isArray(sourceRooms) || !Array.isArray(sanitizedRooms)) continue;

      sourceRooms.forEach((sourceRoom: MaaRoom, roomIndex) => {
        if (isRecord(sourceRoom) && validCandidates(sourceRoom.candidates) && sanitizedRooms[roomIndex]) {
          sanitizedRooms[roomIndex].candidates = [...sourceRoom.candidates];
        }
      });
    }
  });

  return sanitized;
}

/**
 * Prepare a schedule for MAA export.
 *
 * MAA uses `sort: true` to respect the operator order in each room's
 * `operators` array. The array already follows the order shown in the UI,
 * so preserve it exactly while removing runtime-only fields.
 * Every dormitory is normalized to `skip: false` + `autofill: true` so MAA
 * always staffs dorms itself; `candidates` is mutually exclusive with
 * autofill and is dropped.
 */
export function prepareMaaForExport<T extends MaaJson>(
  maa: T,
  strictOperatorOrder = true,
  allowReplacementOperatorSort = false,
  preserveExplicitDormRules = false,
): T {
  const exported = sanitizeMaaJson(maa);

  for (const plan of exported.plans) {
    plan.rooms.dormitory?.forEach((room) => {
      if (preserveExplicitDormRules && (room.skip || room.candidates?.length)) {
        if (room.candidates?.length) room.autofill = false;
        return;
      }
      room.skip = false;
      room.autofill = true;
      delete room.candidates;
    });
    if (plan.Fiammetta) plan.Fiammetta.order = "pre";
    if (plan.drones) plan.drones.order = "pre";
    for (const [kind, rooms] of Object.entries(plan.rooms)) {
      if (kind === "training") continue;
      if (!rooms) continue;
      for (const room of rooms) {
        room.sort = strictOperatorOrder || allowReplacementOperatorSort;
      }
    }
  }

  return exported;
}
