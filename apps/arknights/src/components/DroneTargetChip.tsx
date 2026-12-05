"use client";

import { useLocale, useTranslations } from "use-intl";

import { localizedRoomTitle } from "@/i18n/game-data";
import { useGameCatalog } from "@/i18n/game-data-client";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import { DroneIcon } from "@/components/DroneIcon";

export function resolveDroneTargetDisplay(
  roomId: string | null | undefined,
  layout: BaseBlueprint | undefined,
): { group: "trading" | "manufacture"; index: number } | null {
  if (!roomId || !layout) return null;
  const room = layout.rooms.find((candidate) => candidate.id === roomId);
  if (!room || (room.kind !== "trade_post" && room.kind !== "factory")) return null;
  const group = room.kind === "trade_post" ? "trading" : "manufacture";
  const index = layout.rooms
    .filter((candidate) => candidate.kind === room.kind)
    .findIndex((candidate) => candidate.id === room.id) + 1;
  return index > 0 ? { group, index } : null;
}

export function DroneTargetChip({
  droneTargetRoomId,
  layout,
}: {
  droneTargetRoomId?: string | null;
  layout?: BaseBlueprint;
}) {
  const intl = useTranslations("components");
  const locale = useLocale();
  const catalog = useGameCatalog();
  const target = resolveDroneTargetDisplay(droneTargetRoomId, layout);
  if (!target) return null;
  const fallback = target.group === "trading" ? "贸易站" : "制造站";
  const room = localizedRoomTitle(`${fallback} ${target.index}`, target.group, locale, catalog);
  const label = intl("droneTarget", { room });
  return (
    <span className="flex h-7 items-center gap-1 rounded-[min(var(--radius-md),12px)] border border-purple-700/30 bg-purple-700/10 px-2.5 text-[0.8rem] text-purple-700 max-sm:h-11" title={label} data-drone-target-chip>
      <DroneIcon className="size-4 shrink-0" />
      <span className="whitespace-nowrap">{label}</span>
    </span>
  );
}
