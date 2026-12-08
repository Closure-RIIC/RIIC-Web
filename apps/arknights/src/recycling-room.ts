import { defaultRecycleRoom, LEGACY_RECYCLE_ROOM_ID, normalizeRecycleRoomInLayout, RECYCLE_ROOM_ID } from "@riic/arknights-domain/blueprint";
import type { BaseBlueprint, BlueprintRoom } from "@riic/arknights-domain/types";
import type { RoomRow } from "./schedule.ts";

export { LEGACY_RECYCLE_ROOM_ID };
export const RECYCLING_ROOM_ID = RECYCLE_ROOM_ID;
// 回收站：求解器 wire 名 `recycle`，全布局至多一座、等级 1–3、不带产物。
export type RecyclingRoom = { id: typeof RECYCLING_ROOM_ID; kind: "recycle"; level: 1 | 2 | 3 };

export function recyclingRoom(level = 3): RecyclingRoom {
  return defaultRecycleRoom(level) as RecyclingRoom;
}

export const RECYCLING_ROOM = recyclingRoom();
export type EditableRoom = BlueprintRoom | typeof RECYCLING_ROOM;

export function manualEditableRooms(layout: BaseBlueprint): EditableRoom[] {
  return [...layout.rooms];
}

export function withRecyclingRoomInLayout(layout: BaseBlueprint, recyclingLevel?: number): BaseBlueprint {
  return normalizeRecycleRoomInLayout(layout, recyclingLevel);
}

export function withRecyclingRoom(rows: RoomRow[], recyclingLevel = 3, roomId: string = RECYCLING_ROOM_ID): RoomRow[] {
  if (!rows.length || rows.some((row) => row.group === "recycle")) return rows;
  const resolvedId = roomId.trim() || RECYCLING_ROOM_ID;
  return [...rows, {
    key: resolvedId, roomId: resolvedId, group: "recycle",
    groupLabel: "回收站", title: "回收站", index: 0, level: defaultRecycleRoom(recyclingLevel).level,
    operators: [], operatorSlots: [], autofill: false,
    rule: "支持 MAA 排班与产量计算", suspicious: false,
  }];
}
