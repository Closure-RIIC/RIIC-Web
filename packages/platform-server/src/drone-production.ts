import { droneStoragePlanIndex } from "@riic/arknights-domain/drone-plan-mapping";
import {
  droneDailyProductionForActualShift,
  droneProductionForShift as calculateDroneProductionForShift,
  droneTradeOutputForEfficiency as calculateDroneTradeOutputForEfficiency,
  NORMAL_TRADE_DAILY,
  normalizeDroneDailyProduction,
  powerEfficiencyForShift as calculatePowerEfficiencyForShift,
  type DroneDailyProduction,
  type DroneOutputTarget,
  type DroneTradeTarget,
  type PowerStationContribution,
} from "@riic/arknights-domain/drone-production-core";
import type {
  ContractRoomEfficiencyDetail,
  ContractScheduleModel,
  ContractScheduleShift,
  ContractShiftRoom,
} from "@riic/contracts/solver-http";
import type { BaseBlueprint } from "@riic/arknights-domain/types";

export type { DroneDailyProduction, DroneTradeTarget } from "@riic/arknights-domain/drone-production-core";

export type DroneProduction = {
  drones: number;
  equivalentEfficiency: number;
};

export type DroneTradeOutput = {
  lmd: number;
  goldValue: number;
};

export type DroneRoomTarget = {
  room: "trading" | "manufacture";
  index: number;
  roomId: string;
  product: "lmd" | "gold" | "experience";
};

export type DroneShiftAllocation = {
  shiftIndex: number;
  target: DroneRoomTarget;
  outputTarget: DroneOutputTarget;
  drones: number;
  equivalentEfficiency: number;
  production: DroneDailyProduction;
  lmd: number;
  goldValue: number;
  experience: number;
};

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function positive(value: unknown): value is number {
  return finite(value) && value >= 0;
}

export function equivalentGoldForSchedule(schedule: Pick<ContractScheduleModel, "shifts">): number {
  const totalHours = schedule.shifts.reduce((sum, shift) => sum + (positive(shift.duration_hours) ? shift.duration_hours : 0), 0);
  if (totalHours <= 0) return 0;
  const cycleValue = schedule.shifts.reduce((sum, shift) => {
    const efficiency = shift.rooms.reduce(
      (roomSum, room) => roomSum + (positive(room.efficiency?.gold_equivalent_efficiency) ? room.efficiency.gold_equivalent_efficiency : 0),
      0,
    );
    return sum + efficiency * 10_000 * shift.duration_hours / 24;
  }, 0);
  return cycleValue * 24 / totalHours;
}

export function powerEfficiencyForShift(input: { powerStations: PowerStationContribution[] }): number {
  return calculatePowerEfficiencyForShift(input.powerStations);
}

export function droneProductionForShift(input: {
  powerStations: PowerStationContribution[];
  durationHours: number;
}): DroneProduction {
  return calculateDroneProductionForShift(input);
}

export function droneTradeOutputForEfficiency(target: DroneTradeTarget, equivalentEfficiency: number): DroneTradeOutput {
  const output = calculateDroneTradeOutputForEfficiency(target, equivalentEfficiency);
  return { lmd: output.lmd, goldValue: output.pure_gold };
}

export function droneTradeOutputForShift(input: {
  powerStations: PowerStationContribution[];
  durationHours: number;
  target: DroneTradeTarget;
}): DroneTradeOutput & DroneProduction {
  const output = droneDailyProductionForActualShift({
    powerStations: input.powerStations,
    durationHours: input.durationHours,
    target: { room: "trading", index: 1, profile: input.target },
  });
  return {
    drones: output.drones,
    equivalentEfficiency: output.equivalentEfficiency,
    lmd: output.lmd,
    goldValue: output.pure_gold,
  };
}

export function powerStationsFromScheduleShift(layout: BaseBlueprint, shift: ContractScheduleShift): PowerStationContribution[] {
  const powerRooms = layout.rooms.filter((room) => room.kind === "power_plant");
  return powerRooms.map((room) => {
    const shiftRoom = shift.rooms.find((candidate) => candidate.room_id === room.id && candidate.facility === "power_plant");
    const rawEfficiency = shiftRoom?.efficiency?.total_efficiency ?? shiftRoom?.efficiency?.final_efficiency ?? 0;
    const equivalentEfficiency = positive(rawEfficiency) ? rawEfficiency : 0;
    const hasOperator = Boolean(
      shiftRoom?.slots.some((slot) => typeof slot.operator === "string" && slot.operator.trim().length > 0),
    );
    return {
      equivalentEfficiency,
      working: hasOperator && equivalentEfficiency > 0,
    };
  });
}

function evaluatedTradeProfile(
  level: 1 | 2 | 3,
  efficiency: ContractRoomEfficiencyDetail | null | undefined,
): DroneTradeTarget {
  const orderMultiplier = positive(efficiency?.order_multiplier) && efficiency.order_multiplier > 0
    ? efficiency.order_multiplier
    : 1;
  const total = positive(efficiency?.total_efficiency) ? efficiency.total_efficiency : 0;
  const goldEquivalent = positive(efficiency?.gold_equivalent_efficiency) ? efficiency.gold_equivalent_efficiency : 0;
  return {
    kind: "evaluated",
    level,
    orderMultiplier,
    goldValuePerBase: total > 0 ? goldEquivalent / total * 10_000 : 0,
  };
}

function tradeValuePerBase(profile: DroneTradeTarget): number {
  if (profile.kind === "evaluated") return NORMAL_TRADE_DAILY[profile.level] * profile.orderMultiplier;
  if (profile.kind === "normal") return NORMAL_TRADE_DAILY[profile.level];
  return 0;
}

function bestTradeRoom(
  layout: BaseBlueprint,
  shift: ContractScheduleShift,
): { target: DroneRoomTarget; outputTarget: DroneOutputTarget } | null {
  const rooms = layout.rooms.filter((room) => room.kind === "trade_post");
  return rooms.map((room, index) => {
    const level = room.level === 1 || room.level === 2 ? room.level : 3;
    const shiftRoom = shift.rooms.find((candidate) => candidate.room_id === room.id && candidate.facility === "trade_post");
    const profile = evaluatedTradeProfile(level, shiftRoom?.efficiency);
    return {
      target: { room: "trading" as const, index: index + 1, roomId: room.id, product: "lmd" as const },
      outputTarget: { room: "trading" as const, index: index + 1, profile },
      priority: tradeValuePerBase(profile),
      level: room.level,
    };
  }).sort((left, right) => right.priority - left.priority || right.level - left.level)[0] ?? null;
}

function factoryRecipeForRoom(blueprintRoom: BaseBlueprint["rooms"][number], shiftRoom?: ContractShiftRoom): "gold" | "battle_record" | "originium" | "all" | null {
  if (shiftRoom?.product && "factory" in shiftRoom.product) {
    return shiftRoom.product.factory.recipe;
  }
  if (blueprintRoom.product && "factory" in blueprintRoom.product) {
    return blueprintRoom.product.factory.recipe;
  }
  return null;
}

function bestFactoryRoom(
  layout: BaseBlueprint,
  shift: ContractScheduleShift,
  product: "gold" | "experience",
): { target: DroneRoomTarget; outputTarget: DroneOutputTarget } | null {
  const rooms = layout.rooms.filter((room) => room.kind === "factory");
  const expectedRecipe = product === "gold" ? "gold" : "battle_record";
  return rooms.map((room, index) => {
    const shiftRoom = shift.rooms.find((candidate) => candidate.room_id === room.id && candidate.facility === "factory");
    return { room, index, recipe: factoryRecipeForRoom(room, shiftRoom) };
  })
    .filter(({ recipe }) => recipe === expectedRecipe)
    .sort((left, right) => right.room.level - left.room.level)
    .map(({ room, index }) => ({
      target: { room: "manufacture" as const, index: index + 1, roomId: room.id, product },
      outputTarget: { room: "manufacture" as const, index: index + 1, product },
    }))[0] ?? null;
}

function allocationForTarget(
  shift: ContractScheduleShift,
  powerStations: PowerStationContribution[],
  target: DroneRoomTarget,
  outputTarget: DroneOutputTarget,
): DroneShiftAllocation {
  const production = droneDailyProductionForActualShift({
    powerStations,
    durationHours: shift.duration_hours,
    target: outputTarget,
  });
  return {
    shiftIndex: shift.index,
    target,
    outputTarget,
    drones: production.drones,
    equivalentEfficiency: production.equivalentEfficiency,
    production,
    lmd: production.lmd,
    goldValue: production.pure_gold,
    experience: production.battle_records,
  };
}

export function chooseDroneAllocations(input: {
  layout: BaseBlueprint;
  schedule: Pick<ContractScheduleModel, "shifts" | "daily">;
}): DroneShiftAllocation[] {
  const { shifts, daily } = input.schedule;
  const candidates = shifts.map((shift) => {
    const powerStations = powerStationsFromScheduleShift(input.layout, shift);
    const trade = bestTradeRoom(input.layout, shift);
    const gold = bestFactoryRoom(input.layout, shift, "gold");
    const experience = bestFactoryRoom(input.layout, shift, "experience");
    if (input.layout.template === "153") {
      if (experience) return [allocationForTarget(shift, powerStations, experience.target, experience.outputTarget)];
      if (trade) return [allocationForTarget(shift, powerStations, trade.target, trade.outputTarget)];
      return [];
    }
    return [
      ...(trade ? [allocationForTarget(shift, powerStations, trade.target, trade.outputTarget)] : []),
      ...(gold ? [allocationForTarget(shift, powerStations, gold.target, gold.outputTarget)] : []),
    ];
  });
  if (candidates.some((options) => options.length === 0)) return [];
  if (input.layout.template === "153") return candidates.map(([only]) => only);

  const totalHours = shifts.reduce((sum, shift) => sum + Math.max(0, shift.duration_hours), 0);
  const dailyScale = totalHours > 0 ? 24 / totalHours : 1;
  let bestAllocations: DroneShiftAllocation[] = [];
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestLmdNotLower = false;
  const baseLmd = daily.production.lmd;
  const basePureGold = daily.production.pure_gold + (daily.production.equivalent_gold ?? 0);
  const visit = (position: number, allocations: DroneShiftAllocation[]) => {
    if (position < candidates.length) {
      for (const candidate of candidates[position]) visit(position + 1, [...allocations, candidate]);
      return;
    }
    const lmd = baseLmd + allocations.reduce((sum, item) => sum + item.production.lmd, 0) * dailyScale;
    const gold = basePureGold + 5_000 + allocations.reduce((sum, item) => sum + item.production.pure_gold, 0) * dailyScale;
    const balance = lmd - gold;
    const distance = Math.abs(balance);
    const lmdNotLower = balance >= 0;
    if (distance < bestDistance - 1e-9 || (Math.abs(distance - bestDistance) <= 1e-9 && lmdNotLower && !bestLmdNotLower)) {
      bestAllocations = allocations;
      bestDistance = distance;
      bestLmdNotLower = lmdNotLower;
    }
  };
  visit(0, []);
  return bestAllocations;
}

export function applyDroneAllocationsToSchedule(input: {
  layout: BaseBlueprint;
  schedule: ContractScheduleModel;
}): ContractScheduleModel {
  const schedule = structuredClone(input.schedule);
  const allocations = chooseDroneAllocations({
    layout: input.layout,
    schedule,
  });
  for (const allocation of allocations) {
    const position = schedule.shifts.findIndex((shift) => shift.index === allocation.shiftIndex);
    const sourceShiftIndex = schedule.shifts[allocation.shiftIndex] ? allocation.shiftIndex : position;
    if (sourceShiftIndex < 0 || !schedule.shifts[sourceShiftIndex]) continue;
    const storageShiftIndex = droneStoragePlanIndex(sourceShiftIndex, schedule.shifts.length);
    const storageShift = schedule.shifts[storageShiftIndex];
    if (!storageShift) continue;
    const targetFacility = allocation.target.room === "trading" ? "trade_post" : "factory";
    storageShift.events = {
      ...storageShift.events,
      drone_target_facility: targetFacility,
      drone_target_room_id: allocation.target.roomId,
      drone_summary: {
        shift_index: allocation.shiftIndex,
        target_facility: targetFacility,
        target_room_id: allocation.target.roomId,
        lmd_per_day: allocation.production.lmd,
        pure_gold_per_day: allocation.production.pure_gold,
        battle_records_per_day: allocation.production.battle_records,
      },
    };
  }
  return schedule;
}

export function droneProductionForSchedule(input: {
  layout: BaseBlueprint;
  schedule: Pick<ContractScheduleModel, "shifts" | "daily">;
}): DroneDailyProduction {
  const allocations = chooseDroneAllocations(input);
  const cycle = allocations.reduce<DroneDailyProduction>((sum, allocation) => ({
    lmd: sum.lmd + allocation.production.lmd,
    pure_gold: sum.pure_gold + allocation.production.pure_gold,
    battle_records: sum.battle_records + allocation.production.battle_records,
  }), { lmd: 0, pure_gold: 0, battle_records: 0 });
  const totalHours = input.schedule.shifts.reduce((sum, shift) => sum + (positive(shift.duration_hours) ? shift.duration_hours : 0), 0);
  return normalizeDroneDailyProduction(cycle, totalHours);
}
