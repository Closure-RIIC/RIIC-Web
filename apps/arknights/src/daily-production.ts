import type {
  ContractRoomEfficiencyDetail,
  ContractScheduleModel,
  ContractScheduleShift,
  ContractShiftRoom,
} from "@riic/contracts/solver-http";
import type { BaseBlueprint, BlueprintRoom } from "@riic/arknights-domain/types";

export type DailyProductionUnavailableReason =
  | "missing-room-data"
  | "ambiguous-recipe"
  | "missing-drone-data";

export interface DailyProductionAmount {
  value: number | null;
  natural: number | null;
  drones: number | null;
  unavailableReason?: DailyProductionUnavailableReason;
}

export interface LmdOrderDailyProduction extends DailyProductionAmount {
  droneTrade: number | null;
}

export interface OrundumDailyProduction extends DailyProductionAmount {
  manufactureCapacity: number | null;
  tradeCapacity: number | null;
  manufactureDrones: number | null;
  tradeDrones: number | null;
  bottleneck: "manufacture" | "trade" | "balanced" | "none" | "unavailable";
}

export interface DailyProductionEstimate {
  lmdOrders: LmdOrderDailyProduction;
  gold: DailyProductionAmount;
  experience: DailyProductionAmount;
  shards: DailyProductionAmount;
  orundum: OrundumDailyProduction;
}

type FactoryRecipe = "gold" | "battle_record" | "originium" | "ambiguous";
type TradeOrder = "gold" | "originium" | "ambiguous";

interface ShiftRoomContext {
  blueprint: BlueprintRoom;
  shiftRoom?: ContractShiftRoom;
  efficiency?: ContractRoomEfficiencyDetail | null;
}

interface MutableAmount {
  natural: number;
  drones: number;
  unavailableReason?: DailyProductionUnavailableReason;
}

const TRADE_BASE_DAILY: Record<number, number> = {
  1: 10_000,
  2: 10_141,
  3: 10_265,
};

const EXPERIENCE_BASE_DAILY = 8_000;
const SHARD_BASE_DAILY = 24;
const ORUNDUM_ORDER_BASE_DAILY = 240;
const GOLD_VALUE_BASE_DAILY = 10_000;
const ORUNDUM_PER_SHARD = 10;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function unavailable(target: MutableAmount, reason: DailyProductionUnavailableReason) {
  target.unavailableReason ??= reason;
}

function layoutRooms(layout: BaseBlueprint, kind: BlueprintRoom["kind"]): BlueprintRoom[] {
  return layout.rooms.filter((room) => room.kind === kind);
}

function shiftRoomForBlueprint(
  shift: ContractScheduleShift,
  blueprint: BlueprintRoom,
  facility: ContractShiftRoom["facility"],
  index: number,
): ContractShiftRoom | undefined {
  const byId = shift.rooms.find((room) => room.room_id === blueprint.id);
  if (byId) return byId;
  return shift.rooms.filter((room) => room.facility === facility)[index];
}

function roomAt(
  rooms: BlueprintRoom[],
  shift: ContractScheduleShift,
  facility: "trade_post" | "factory",
  index: number,
): ShiftRoomContext {
  const blueprint = rooms[index]!;
  const shiftRoom = shiftRoomForBlueprint(shift, blueprint, facility, index);
  return {
    blueprint,
    shiftRoom,
    efficiency: shiftRoom?.efficiency,
  };
}

function factoryRecipe(room: ShiftRoomContext): FactoryRecipe {
  const product = room.shiftRoom?.product ?? room.blueprint.product;
  if (product && "factory" in product) {
    const recipe = product.factory.recipe;
    return recipe === "all" ? "ambiguous" : recipe;
  }
  return "ambiguous";
}

function tradeOrder(room: ShiftRoomContext): TradeOrder {
  const product = room.shiftRoom?.product ?? room.blueprint.product;
  if (product && "trade" in product) {
    return product.trade.order;
  }
  return "ambiguous";
}

function finalEfficiency(efficiency: ContractRoomEfficiencyDetail | null | undefined): number | null {
  if (!efficiency) return null;
  const total = finite(efficiency.total_efficiency) ? efficiency.total_efficiency : undefined;
  if (total !== undefined) {
    const order = finite(efficiency.order_multiplier) ? efficiency.order_multiplier : 1;
    return total * order;
  }
  return finite(efficiency.final_efficiency) ? efficiency.final_efficiency : null;
}

function finalizedAmount(source: MutableAmount): DailyProductionAmount {
  if (source.unavailableReason) {
    return {
      value: null,
      natural: null,
      drones: null,
      unavailableReason: source.unavailableReason,
    };
  }
  return {
    value: source.natural + source.drones,
    natural: source.natural,
    drones: source.drones,
  };
}

export function estimateDailyProduction({
  layout,
  schedule,
}: {
  layout: BaseBlueprint;
  schedule: Pick<ContractScheduleModel, "shifts">;
}): DailyProductionEstimate {
  const tradeRooms = layoutRooms(layout, "trade_post");
  const factoryRooms = layoutRooms(layout, "factory");
  const lmdOrders: MutableAmount = { natural: 0, drones: 0 };
  const gold: MutableAmount = { natural: 0, drones: 0 };
  const experience: MutableAmount = { natural: 0, drones: 0 };
  const shards: MutableAmount = { natural: 0, drones: 0 };
  const orundumTrade: MutableAmount = { natural: 0, drones: 0 };
  let droneTrade = 0;

  schedule.shifts.forEach((shift) => {
    const durationWeight = shift.duration_hours / 24;
    if (!Number.isFinite(durationWeight) || durationWeight <= 0) return;

    tradeRooms.forEach((_, roomIndex) => {
      const room = roomAt(tradeRooms, shift, "trade_post", roomIndex);
      const order = tradeOrder(room);
      if (order === "ambiguous") {
        unavailable(lmdOrders, "ambiguous-recipe");
        unavailable(orundumTrade, "ambiguous-recipe");
        return;
      }
      const multiplier = finalEfficiency(room.efficiency);
      if (multiplier === null) {
        unavailable(order === "gold" ? lmdOrders : orundumTrade, "missing-room-data");
        return;
      }
      const baseDaily = order === "gold"
        ? TRADE_BASE_DAILY[room.blueprint.level]
        : ORUNDUM_ORDER_BASE_DAILY;
      if (!finite(baseDaily)) {
        unavailable(order === "gold" ? lmdOrders : orundumTrade, "missing-room-data");
        return;
      }
      const output = baseDaily * multiplier * durationWeight;
      if (order === "gold") lmdOrders.natural += output;
      else orundumTrade.natural += output;
    });

    factoryRooms.forEach((_, roomIndex) => {
      const room = roomAt(factoryRooms, shift, "factory", roomIndex);
      const recipe = factoryRecipe(room);
      if (recipe === "ambiguous") {
        unavailable(gold, "ambiguous-recipe");
        unavailable(experience, "ambiguous-recipe");
        unavailable(shards, "ambiguous-recipe");
        return;
      }
      const multiplier = finalEfficiency(room.efficiency);
      const target = recipe === "gold" ? gold : recipe === "battle_record" ? experience : shards;
      if (multiplier === null) {
        unavailable(target, "missing-room-data");
        return;
      }
      const baseDaily = recipe === "gold"
        ? GOLD_VALUE_BASE_DAILY
        : recipe === "battle_record"
          ? EXPERIENCE_BASE_DAILY
          : SHARD_BASE_DAILY;
      const output = baseDaily * multiplier * durationWeight;
      target.natural += output;
    });
  });

  const totalDurationHours = schedule.shifts.reduce(
    (sum, shift) => sum + (Number.isFinite(shift.duration_hours) ? shift.duration_hours : 0),
    0,
  );
  const normalizeScale = totalDurationHours > 0 ? 24 / totalDurationHours : 1;
  if (normalizeScale !== 1) {
    for (const amount of [lmdOrders, gold, experience, shards, orundumTrade]) {
      amount.natural *= normalizeScale;
      amount.drones *= normalizeScale;
    }
    droneTrade *= normalizeScale;
  }

  const lmdOrderAmount = finalizedAmount(lmdOrders);
  const goldAmount = finalizedAmount(gold);
  const experienceAmount = finalizedAmount(experience);
  const shardAmount = finalizedAmount(shards);
  const tradeAmount = finalizedAmount(orundumTrade);
  const orundumUnavailableReason = shards.unavailableReason ?? orundumTrade.unavailableReason;
  const manufactureCapacity = shardAmount.value === null ? null : shardAmount.value * ORUNDUM_PER_SHARD;
  const tradeCapacity = tradeAmount.value;
  const orundumValue = orundumUnavailableReason || manufactureCapacity === null || tradeCapacity === null
    ? null
    : Math.min(manufactureCapacity, tradeCapacity);
  let bottleneck: OrundumDailyProduction["bottleneck"];
  if (orundumValue === null || manufactureCapacity === null || tradeCapacity === null) bottleneck = "unavailable";
  else if (manufactureCapacity === 0 && tradeCapacity === 0) bottleneck = "none";
  else if (Math.abs(manufactureCapacity - tradeCapacity) < 0.000_001) bottleneck = "balanced";
  else bottleneck = manufactureCapacity < tradeCapacity ? "manufacture" : "trade";

  return {
    lmdOrders: {
      ...lmdOrderAmount,
      droneTrade: lmdOrders.unavailableReason ? null : droneTrade,
    },
    gold: goldAmount,
    experience: experienceAmount,
    shards: shardAmount,
    orundum: {
      value: orundumValue,
      natural: orundumValue === null ? null : Math.min(shards.natural * ORUNDUM_PER_SHARD, orundumTrade.natural),
      drones: orundumValue === null
        ? null
        : Math.max(0, orundumValue - Math.min(shards.natural * ORUNDUM_PER_SHARD, orundumTrade.natural)),
      ...(orundumUnavailableReason ? { unavailableReason: orundumUnavailableReason } : {}),
      manufactureCapacity,
      tradeCapacity,
      manufactureDrones: shardAmount.drones === null ? null : shardAmount.drones * ORUNDUM_PER_SHARD,
      tradeDrones: tradeAmount.drones,
      bottleneck,
    },
  } satisfies DailyProductionEstimate;
}
