import { z } from "zod";
import type { ContractScheduleImportContext } from "@riic/contracts/solver-http";
import {
  createManualScheduleDraft,
  manualRoomCapacity,
  readManualDormLocks,
  reconcileManualScheduleDraft,
  slotLocksToDormLockStrings,
  type ManualDormLock,
  type ManualScheduleDraft,
} from "./manual-schedule.ts";
import { manualEditableRooms } from "./recycling-room.ts";
import { LEGACY_RECYCLE_ROOM_IDS, normalizeRecycleRoomInLayout } from "@riic/arknights-domain/blueprint";
import { validateLayoutJson } from "@riic/arknights-domain/layout-validation";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";

export { POSTER_STORAGE_KEY, POSTER_HANDOFF_KEY } from "./schedule-poster-storage.ts";
export const POSTER_MAX_BYTES = 256 * 1024;

export class SchedulePosterClientError extends Error {
  readonly status: 400 | 413;

  constructor(message: string, status: 400 | 413 = 400) {
    super(message);
    this.name = "SchedulePosterClientError";
    this.status = status;
  }
}

const text = (max: number) => z.string().max(max);
const product = z.union([
  z.object({ trade: z.object({ order: z.enum(["gold", "originium"]) }) }),
  z.object({ factory: z.object({ recipe: z.enum(["all", "gold", "battle_record", "originium"]) }) }),
]);
const assignment = z.object({
  operators: z.array(text(80).nullable()).max(5),
  skillIndexes: z.array(z.number().int().min(1).max(3).nullable()).max(5).optional(),
  candidates: z.array(text(80)).optional(),
  skip: z.boolean().optional(),
  useGroups: z.boolean().optional(),
  maaGroupName: text(80).nullable().optional(),
  maaSource: z.object({
    primary: z.array(text(80).nullable()).max(5),
    operators: z.array(z.union([text(80), z.object({ name: text(80).optional(), skill: z.number().optional() }), z.null()])).optional(),
    candidates: z.array(text(80)).optional(), skip: z.boolean().optional(), useGroups: z.boolean().optional(),
  }).optional(),
  product: product.optional(), autofill: z.boolean().optional(),
  autofillSlots: z.array(z.number().int().min(0).max(4)).max(5).optional(),
  manualSkillEfficiencyPct: z.number().finite().min(0).max(10000).optional(),
});
const legacyDormLock = z.object({
  roomId: text(60),
  slotIndex: z.number().int().min(0).max(4),
  fromShift: z.number().int().min(0).max(3),
  operator: text(80).nullable(),
});
const schema = z.object({
  format: z.literal("riic-schedule-poster"), version: z.literal(1),
  meta: z.object({ title: text(40), author: text(40), instructions: text(240), notes: text(120) }),
  efficiencyMode: z.enum(["native", "manual"]),
  layout: z.object({
    template: text(40), drone_cap: z.number().int().min(0).max(1000),
    scenario: z.object({
      elite_facility_count: z.number().min(0).max(30).optional(),
      sui_facility_count: z.number().min(0).max(30).optional(),
      dorm_occupant_count: z.number().min(0).max(20).optional(),
      base_workforce: z.array(text(80)).max(1000).optional(),
      initial_global: z.object({ monster_cuisine: z.number().min(0).max(100).optional() }).optional(),
    }),
    rooms: z.array(z.object({ id: text(60), kind: z.enum(["control_center", "trade_post", "factory", "power_plant", "dormitory", "office", "meeting_room", "workshop", "training_room", "recycle"]), level: z.number().int().min(1).max(5), product: product.optional(), dorm_beds: z.number().int().min(1).max(5).optional() })).min(1).max(25),
  }),
  draft: z.object({
    version: z.union([z.literal(3), z.literal(4)]), scheduleMode: z.enum(["sequential", "period"]),
    maaImport: z.string().optional(),
    importContext: z.record(z.string(), z.unknown()).nullable().optional(),
    externalOperatorNames: z.array(text(80)).max(1000), startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).or(z.literal("")),
    activeShift: z.number().int().min(0).max(3), fiammettaEnabled: z.boolean(),
    dormLocks: z.union([z.array(z.string()), z.array(legacyDormLock).max(20)]).optional(),
    dormSlotLocks: z.array(legacyDormLock).max(20).optional(),
    shifts: z.array(z.object({
      maaGroups: z.array(z.object({ name: text(80), operators: z.array(text(80)) })).optional(),
      maaTraining: z.array(z.object({ operatorsA: z.array(text(80)).optional(), operatorsB: z.array(text(80)).optional(), skip: z.boolean().optional() })).max(1).optional(),
      emptyRecycle: z.boolean().optional(),
      durationHours: z.number().positive().max(24), rooms: z.record(text(60), assignment),
      fiammettaTarget: text(80).nullable(), droneTargetRoomId: text(60).nullable(),
    })).min(1).max(4),
  }),
  operators: z.array(z.object({
    id: text(80),
    name: text(80),
    elite: z.number().int().min(-1).max(2),
    level: z.number().int().min(0).max(90),
    own: z.boolean(),
    potential: z.number().int().min(0).max(6),
    rarity: z.number().int().min(1).max(6),
    mainSkillLevel: z.number().int().min(0).max(7).optional(),
    skills: z.array(z.object({
      index: z.number().int().min(1).max(3),
      specializeLevel: z.number().int().min(0).max(3),
    })).max(3).refine(
      (entries) => new Set(entries.map((entry) => entry.index)).size === entries.length,
      { message: "Operator skill indices must be unique." },
    ).optional(),
  }).refine(
    (entry) => !entry.own || (
      entry.elite >= 0
      && entry.level >= 1
      && entry.potential >= 1
      && (entry.mainSkillLevel === undefined || entry.mainSkillLevel >= 1)
    ),
    { message: "Owned operators must have valid elite, level, potential and skill level." },
  )).max(1000),
  presentation: z.object({
    hiddenFacilities: z.array(text(60)).max(25),
    backgroundColor: z.string().regex(/^#[\da-fA-F]{6}$/),
    showInstructions: z.boolean().default(true),
    dormHangerOperators: z.array(text(80).nullable()).max(4).default([]),
  }),
});

export interface SchedulePosterDocument {
  format: "riic-schedule-poster";
  version: 1;
  meta: { title: string; author: string; instructions: string; notes: string };
  efficiencyMode: "native" | "manual";
  layout: BaseBlueprint;
  draft: ManualScheduleDraft & {
    dormLocks?: string[];
    dormSlotLocks?: ManualDormLock[];
    importContext?: ContractScheduleImportContext | null;
  };
  operators: OperBoxEntry[];
  presentation: { hiddenFacilities: string[]; backgroundColor: string; showInstructions: boolean; dormHangerOperators: (string | null)[] };
}

function validateLegacyMaaImportJson(raw: string): void {
  if (new TextEncoder().encode(raw).byteLength > POSTER_MAX_BYTES) {
    throw new SchedulePosterClientError("MAA 排班内容过大。", 400);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SchedulePosterClientError("MAA 排班内容无效。", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SchedulePosterClientError("MAA 排班内容无效。", 400);
  }
}

/** Files contain editable data only. Portraits, background images and computed results are not embedded. */
export function parsePosterDocument(value: unknown): SchedulePosterDocument {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new SchedulePosterClientError(`作业文件格式不正确：${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`, 400);
  const rawDoc = parsed.data;
  const errors = validateLayoutJson(rawDoc.layout);
  if (!rawDoc.layout.rooms.some(room => room.kind === "recycle") && rawDoc.layout.rooms.length >= 25) {
    errors.push("补入回收站后设施总数不能超过 25。");
  }
  if (errors.length) throw new SchedulePosterClientError(errors.join("\n"), 400);

  const normalizedLayout = normalizeRecycleRoomInLayout(rawDoc.layout);
  const recycleRoom = normalizedLayout.rooms.find(room => room.kind === "recycle");
  const normalizedDraft = { ...rawDoc.draft };
  const normalizedPresentation = { ...rawDoc.presentation };
  const recycleAliases = LEGACY_RECYCLE_ROOM_IDS.filter(id => !normalizedLayout.rooms.some(room => room.id === id));
  if (recycleRoom) {
    const recycleId = recycleRoom.id;
    const normalizeRoomId = (id: string) => recycleAliases.includes(id) ? recycleId : id;
    normalizedDraft.shifts = rawDoc.draft.shifts.map((shift, index) => {
      const [legacy, otherLegacy] = Object.entries(shift.rooms).filter(([id]) => recycleAliases.includes(id));
      if (!legacy) return shift;
      const [alias, assignment] = legacy;
      const conflictingId = Object.hasOwn(shift.rooms, recycleId) ? recycleId : otherLegacy?.[0];
      if (conflictingId !== undefined) {
        errors.push(`第 ${index + 1} 班同时包含 ${alias} 与 ${conflictingId} 回收站配置。`);
        return shift;
      }
      const rooms = { ...shift.rooms, [recycleId]: assignment };
      delete rooms[alias];
      return { ...shift, rooms };
    });
    normalizedPresentation.hiddenFacilities = [...new Set(rawDoc.presentation.hiddenFacilities.map(normalizeRoomId))];
    const importContext = normalizedDraft.importContext;
    const baselines = importContext?.shift_room_baselines;
    if (importContext && Array.isArray(baselines)) {
      normalizedDraft.importContext = {
        ...importContext,
        shift_room_baselines: baselines.map((rooms: unknown) => Array.isArray(rooms)
          ? rooms.map((room: unknown) => {
              if (!room || typeof room !== "object" || !("room_id" in room) || typeof room.room_id !== "string") return room;
              return { ...room, room_id: normalizeRoomId(room.room_id) };
            })
          : rooms),
      };
    }
  } else {
    const unknownAlias = rawDoc.presentation.hiddenFacilities.find(id => recycleAliases.includes(id));
    if (unknownAlias !== undefined) throw new SchedulePosterClientError(`未知设施 ${unknownAlias}`, 400);
  }
  const doc = { ...rawDoc, layout: normalizedLayout, draft: normalizedDraft, presentation: normalizedPresentation };
  if (doc.draft.maaImport) {
    validateLegacyMaaImportJson(doc.draft.maaImport);
  }
  const rooms = manualEditableRooms(doc.layout);
  if (doc.layout.rooms.filter(room => room.kind === "trade_post" || room.kind === "factory").length > 7) errors.push("单页最多支持 7 个生产设施。");
  if (doc.layout.rooms.filter(room => room.kind === "power_plant").length > 3) errors.push("最多支持 3 个发电站。");
  for (const [index, shift] of doc.draft.shifts.entries()) {
    const used = new Set<string>();
    for (const [id, assignment] of Object.entries(shift.rooms)) {
      const room = rooms.find(room => room.id === id);
      if (!room) { errors.push(`未知设施 ${id}`); continue; }
      if (assignment.operators.length > manualRoomCapacity(room)) errors.push(`${id} 人数超过容量。`);
      if (new Set(assignment.autofillSlots ?? []).size !== (assignment.autofillSlots ?? []).length) errors.push(`${id} 的 AUTO 槽位重复。`);
      if (assignment.autofillSlots?.length && room.kind === "training_room") errors.push(`${id} 不支持 MAA 自动填充。`);
      for (const slotIndex of assignment.autofillSlots ?? []) {
        if (slotIndex >= manualRoomCapacity(room)) errors.push(`${id} 的 AUTO 槽位超过设施容量。`);
        if (assignment.operators[slotIndex]) errors.push(`${id} 的 AUTO 槽位不能同时安排固定干员。`);
      }
      if (assignment.autofillSlots?.length && assignment.autofill === false) errors.push(`${id} 设置了 AUTO 槽位但关闭了设施自动填充。`);
      for (const name of assignment.operators.filter(Boolean)) {
        if (!doc.draft.maaImport && !doc.draft.importContext && used.has(name!)) errors.push(`第 ${index + 1} 班的 ${name} 重复入驻。`);
        used.add(name!);
      }
      const p = assignment.product;
      if (p && !(room.kind === "trade_post" && "trade" in p || room.kind === "factory" && "factory" in p)) errors.push(`${id} 产物类型不符。`);
      if (p && "trade" in p && p.trade.order === "originium" && room.level < 3) errors.push(`${id} 合成玉需要 3 级贸易站。`);
      if (p && "factory" in p && p.factory.recipe === "originium" && !doc.layout.rooms.some(room => room.kind === "factory" && room.level >= 3)) errors.push(`${id} 源石碎片需要 3 级制造站解锁。`);
    }
  }
  if (errors.length) throw new SchedulePosterClientError(errors.join("\n"), 400);
  const rawDormLocks = doc.draft.dormLocks;
  const hasLegacyObjectLocks = Array.isArray(rawDormLocks) && rawDormLocks.some((entry) => typeof entry !== "string");
  if (hasLegacyObjectLocks || doc.draft.dormSlotLocks !== undefined) {
    const legacySlotLocks = hasLegacyObjectLocks ? (rawDormLocks as ManualDormLock[]) : [];
    const mergedSlotLocks = readManualDormLocks(
      [...(doc.draft.dormSlotLocks ?? []), ...legacySlotLocks],
      doc.draft.shifts.length,
    );
    const stringLocks = Array.isArray(rawDormLocks)
      ? rawDormLocks.filter((entry): entry is string => typeof entry === "string")
      : [];
    const mergedStringLocks = [
      ...new Set([...stringLocks, ...slotLocksToDormLockStrings(mergedSlotLocks, doc.draft.shifts.length)]),
    ];
    const nextDraft = { ...doc.draft } as Record<string, unknown>;
    if (mergedStringLocks.length) nextDraft.dormLocks = mergedStringLocks;
    else delete nextDraft.dormLocks;
    if (mergedSlotLocks.length) nextDraft.dormSlotLocks = mergedSlotLocks;
    else delete nextDraft.dormSlotLocks;
    return { ...doc, draft: nextDraft } as unknown as SchedulePosterDocument;
  }
  return doc as unknown as SchedulePosterDocument;
}

export function readPosterFile(content: string): SchedulePosterDocument {
  if (new TextEncoder().encode(content).length > POSTER_MAX_BYTES) throw new SchedulePosterClientError("作业文件不能超过 256 KB。", 413);
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new SchedulePosterClientError("作业文件不是有效的 JSON。", 400);
  }
  const doc = parsePosterDocument(parsed);
  serializePosterDocument(doc);
  return doc as unknown as SchedulePosterDocument;
}

export function serializePosterDocument(doc: SchedulePosterDocument): string {
  const content = JSON.stringify(posterDataOnly(doc));
  if (new TextEncoder().encode(content).length > POSTER_MAX_BYTES) {
    throw new SchedulePosterClientError("作业文件不能超过 256 KB。", 413);
  }
  return content;
}

export function serializePosterFileDownload(doc: SchedulePosterDocument): string {
  const normalized = posterDataOnly(doc);
  const encoder = new TextEncoder();
  const pretty = JSON.stringify(normalized, null, 2);
  if (encoder.encode(pretty).length <= POSTER_MAX_BYTES) return pretty;
  const compact = JSON.stringify(normalized);
  if (encoder.encode(compact).length <= POSTER_MAX_BYTES) return compact;
  throw new SchedulePosterClientError("作业文件不能超过 256 KB。", 413);
}

export function createPosterDocument(layout: BaseBlueprint, draft = createManualScheduleDraft([8, 8, 8]), operators: readonly OperBoxEntry[] = []): SchedulePosterDocument {
  return {
    format: "riic-schedule-poster", version: 1,
    meta: { title: `${layout.template} ${draft.shifts.length}班轮换`, author: "", instructions: "", notes: "" },
    layout: structuredClone(layout), draft: structuredClone(draft), operators: structuredClone([...operators]),
    efficiencyMode: "native", presentation: { hiddenFacilities: [], backgroundColor: "#eff0ec", showInstructions: true, dormHangerOperators: Array.from({ length: draft.shifts.length }, () => null) },
  };
}

export function posterDataOnly(doc: SchedulePosterDocument): SchedulePosterDocument {
  return parsePosterDocument(doc);
}

/** Retain the site's complete dorm assignments; the poster chooses which occupants to show. */
export function posterDraftForManual(doc: SchedulePosterDocument): ManualScheduleDraft & { dormLocks?: string[]; dormSlotLocks?: ManualDormLock[] } {
  const draft = structuredClone(doc.draft);
  draft.externalOperatorNames = [...new Set(draft.shifts.flatMap(shift => Object.values(shift.rooms).flatMap(room => room.operators.filter((name): name is string => Boolean(name)))))];
  const reconciled = reconcileManualScheduleDraft(draft, doc.layout);
  return {
    ...reconciled,
    ...(doc.draft.dormLocks !== undefined ? { dormLocks: [...doc.draft.dormLocks] } : {}),
    ...(reconciled.dormSlotLocks?.length ? { dormSlotLocks: reconciled.dormSlotLocks } : {}),
  };
}

export function posterDraftForPersonalBox(
  doc: SchedulePosterDocument,
  personalBox: readonly OperBoxEntry[],
  layout: BaseBlueprint = doc.layout,
): ManualScheduleDraft & { dormLocks?: string[]; dormSlotLocks?: ManualDormLock[] } {
  const ownedInPersonal = new Set(personalBox.filter(entry => entry.own).map(entry => entry.name));
  const scheduledInDraft = new Set(
    doc.draft.shifts.flatMap(shift => Object.values(shift.rooms).flatMap(room => room.operators).concat(shift.fiammettaTarget))
      .filter((name): name is string => Boolean(name)),
  );
  const externalOperatorNames = [...scheduledInDraft].filter(name => !ownedInPersonal.has(name));
  const reconciled = reconcileManualScheduleDraft(
    { ...structuredClone(doc.draft), externalOperatorNames },
    layout,
    [...personalBox],
  );
  return {
    ...reconciled,
    ...(doc.draft.dormLocks !== undefined ? { dormLocks: [...doc.draft.dormLocks] } : {}),
    ...(reconciled.dormSlotLocks?.length ? { dormSlotLocks: reconciled.dormSlotLocks } : {}),
  };
}
