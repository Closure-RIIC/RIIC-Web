import type { BaseBlueprint, OperBoxEntry, PublicPlanData, RotationProfile } from "./types.ts";

export function effectiveFiammettaSetting(
  operbox: readonly OperBoxEntry[] | null,
  rotationProfile: RotationProfile,
  enabled: boolean,
): boolean {
  const ownsFiammetta = Boolean(operbox?.some((operator) => operator.own && operator.name === "菲亚梅塔"));
  return ownsFiammetta && (rotationProfile === "fiammetta_8_8_4_4" || enabled);
}

export function resolvePlanPresentationLayout(layout: BaseBlueprint, result: PublicPlanData): BaseBlueprint {
  let next = layout;
  const firstShiftRooms = result.schedule.shifts[0]?.rooms;
  if (!firstShiftRooms) return next;
  const shiftFactoryRooms = firstShiftRooms.filter((room) => room.facility === "factory");
  const layoutFactoryRooms = layout.rooms.filter((room) => room.kind === "factory");
  for (let index = 0; index < layoutFactoryRooms.length; index += 1) {
    const layoutRoom = layoutFactoryRooms[index]!;
    const currentRecipe = layoutRoom.product && "factory" in layoutRoom.product
      ? layoutRoom.product.factory.recipe
      : "gold";
    if (currentRecipe !== "all") continue;
    const shiftRoom = shiftFactoryRooms.find((room) => room.room_id === layoutRoom.id) ?? shiftFactoryRooms[index];
    const product = shiftRoom?.product;
    const recipe = product && "factory" in product ? product.factory.recipe : null;
    if (!recipe || recipe === "all") continue;
    next = {
      ...next,
      rooms: next.rooms.map((room) => room.id === layoutRoom.id && room.kind === "factory"
        ? { ...room, product: { factory: { recipe } } }
        : room),
    };
  }
  return next;
}
