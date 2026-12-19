import type { ContractScheduleModel } from "@riic/contracts/solver-http";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import { DAILY_GOLD_UNITS } from "./daily-production-presentation.ts";
import { createCalculatorProductionPresentation } from "./production-summary-adapters.ts";
import { originiumLmdCost, type OriginiumShardRecipe } from "./originium-lmd-cost.ts";

const PRODUCT_IDS = ["experience", "lmd-orders", "gold", "orundum", "shards"] as const;

export interface AgentProductionProduct {
  id: (typeof PRODUCT_IDS)[number];
  label: string;
  unit: string;
  /** The calculator's displayed daily value, already rounded and including drones. */
  value: number | null;
  net: boolean;
  breakdown: Array<{ label: string; value: number | null; unit: string }>;
}

const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Uses the same solver value-domain accounting as the production summary, without rounding inputs. */
export function scheduleGoldBalance(result: unknown) {
  const schedule = record(result) && record(result.schedule) ? result.schedule : null;
  const daily = schedule && record(schedule.daily) ? schedule.daily : null;
  const p = daily && record(daily.production) ? daily.production : null;
  const d = daily && record(daily.drone_production) ? daily.drone_production : null;
  const equivalentGold = p?.equivalent_gold === undefined || p?.equivalent_gold === null ? 0 : p.equivalent_gold;
  if (!p || !d || !amount(p.pure_gold) || !amount(p.lmd) || !amount(equivalentGold) || !amount(d.pure_gold) || !amount(d.lmd)) return {
    available: false as const, reason: "这份排班缺少完整的赤金、订单或无人机产出数据，无法可靠计算余量。",
  };
  const netGoldBars = (p.pure_gold + equivalentGold + d.pure_gold - p.lmd - d.lmd) / 500;
  return {
    available: true as const, periodHours: 24,
    factoryGoldBars: p.pure_gold / 500,
    tradeLmd: p.lmd, tradeEquivalentGoldBars: equivalentGold / 500,
    tradeGoldEquivalentDemandBars: (p.lmd - equivalentGold) / 500,
    droneGoldEquivalentBars: d.pure_gold / 500, droneTradeLmd: d.lmd,
    netGoldBars, surplus: netGoldBars > 0,
    dailyGiftGoldBars: DAILY_GOLD_UNITS, netGoldBarsWithDaily: netGoldBars + DAILY_GOLD_UNITS,
    formula: "(制造赤金价值 + 贸易等效赤金价值 + 无人机赤金价值 - 自然订单龙门币 - 无人机订单龙门币) / 500",
    scope: "每24小时，netGoldBars 只计排班，netGoldBarsWithDaily 加入日常获取。两者均不代表仓库库存。贸易等效赤金是特殊机制补偿项，不应另称实物制造产量。",
  };
}

type GoldBalance = Pick<Extract<ReturnType<typeof scheduleGoldBalance>, { available: true }>,
  "netGoldBars" | "dailyGiftGoldBars" | "netGoldBarsWithDaily">;

export interface AgentDailyProduction {
  goldBalance?: GoldBalance;
  schemaVersion: 1;
  basis: "daily_24h";
  includesDrones: true;
  source: "solver" | "estimate" | "pending";
  products: AgentProductionProduct[];
  shardRecipe: OriginiumShardRecipe;
  droneAllocations: Array<{
    shift: number;
    durationHours: number;
    room: "trading" | "manufacture";
    index: number;
  }>;
}

export interface AgentDailyProductionPresentation {
  includesDrones: boolean;
  shardRecipe: OriginiumShardRecipe;
  products: Array<{
    id: (typeof PRODUCT_IDS)[number];
    value: number | null;
    net: boolean;
    label?: string;
    unit?: string;
    breakdown?: Array<{ label: string; value: number | null; unit: string }>;
  }>;
}

function displayedValue(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.round(value);
}

/** Use the calculator's product groups, gold units and shard costs without recalculating yields. */
export function createAgentDailyProduction(input: {
  layout: BaseBlueprint;
  schedule: ContractScheduleModel;
  shardRecipe?: OriginiumShardRecipe;
}): AgentDailyProduction {
  const shardRecipe = input.shardRecipe ?? "orirock";
  const presentation = createCalculatorProductionPresentation({ layout: input.layout, schedule: input.schedule });
  const products = presentation.groups.flatMap((group) => [group.primary, ...(group.supporting ? [group.supporting] : [])]);
  const balance = scheduleGoldBalance(input);
  const shards = products.find((product) => product.id === "shards")?.amount;
  const hasShardCosts = !!shards && shards.value !== 0;
  const { cost } = originiumLmdCost(shards?.value ?? null, shardRecipe);
  return {
    schemaVersion: 1,
    basis: "daily_24h",
    includesDrones: true,
    source: presentation.source,
    ...(balance.available && presentation.source === "solver" ? { goldBalance: {
      netGoldBars: balance.netGoldBars, dailyGiftGoldBars: balance.dailyGiftGoldBars,
      netGoldBarsWithDaily: balance.netGoldBarsWithDaily,
    } } : {}),
    products: PRODUCT_IDS.map((id) => {
      const product = products.find((item) => item.id === id)!;
      const net = id === "lmd-orders" && hasShardCosts;
      const value = net
        ? product.amount.value === null || cost === null ? null : product.amount.value - cost
        : product.amount.value;
      return {
        id,
        label: net ? "净龙门币" : product.label,
        unit: product.unit,
        value: displayedValue(value),
        net,
        breakdown: [
          ...product.rows.map(([label, amount, unit]) => ({ label, value: displayedValue(amount), unit })),
          ...(net ? [
            { label: "碎片制造成本", value: cost === null ? null : displayedValue(-cost), unit: product.unit },
            { label: "净收入", value: displayedValue(value), unit: product.unit },
          ] : []),
        ],
      };
    }),
    shardRecipe,
    droneAllocations: input.schedule.shifts.flatMap((shift, position) => {
      const targetRoomId = shift.events?.drone_target_room_id;
      if (!targetRoomId || !(typeof shift.duration_hours === "number" && Number.isFinite(shift.duration_hours) && shift.duration_hours > 0)) return [];
      const targetRoom = input.layout.rooms.find((room) => room.id === targetRoomId);
      if (!targetRoom || (targetRoom.kind !== "trade_post" && targetRoom.kind !== "factory")) return [];
      const room = targetRoom.kind === "trade_post" ? "trading" as const : "manufacture" as const;
      const index = input.layout.rooms.filter((r) => r.kind === targetRoom.kind).findIndex((r) => r.id === targetRoom.id) + 1;
      return index > 0 ? [{ shift: position + 1, durationHours: shift.duration_hours, room, index }] : [];
    }),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validValue(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Historical messages contain efficiency fields under this name; never interpret them as yields. */
export function readAgentDailyProduction(value: unknown): AgentDailyProduction | AgentDailyProductionPresentation | null {
  if (!record(value)) return null;

  if ("schemaVersion" in value) {
    if (
      value.schemaVersion !== 1
      || value.basis !== "daily_24h"
      || value.includesDrones !== true
      || !["solver", "estimate", "pending"].includes(String(value.source))
      || !["orirock", "device"].includes(String(value.shardRecipe))
      || !Array.isArray(value.products)
      || value.products.length !== PRODUCT_IDS.length
      || !Array.isArray(value.droneAllocations)
    ) return null;
    const ids = new Set<string>();
    for (const product of value.products) {
      if (
        !record(product)
        || !PRODUCT_IDS.includes(product.id as AgentProductionProduct["id"])
        || ids.has(String(product.id))
        || typeof product.label !== "string"
        || typeof product.unit !== "string"
        || !validValue(product.value)
        || typeof product.net !== "boolean"
        || !Array.isArray(product.breakdown)
        || !product.breakdown.every((row) => record(row) && typeof row.label === "string" && typeof row.unit === "string" && validValue(row.value))
      ) return null;
      ids.add(String(product.id));
    }
    if (
      !value.droneAllocations.every((item) => record(item)
        && Number.isInteger(item.shift) && Number(item.shift) > 0
        && typeof item.durationHours === "number" && Number.isFinite(item.durationHours) && item.durationHours > 0
        && ["trading", "manufacture"].includes(String(item.room))
        && Number.isInteger(item.index) && Number(item.index) > 0)
    ) return null;
    // Old cards have no breakdown. Drop a malformed extension without losing
    // their previously validated product amounts.
    if ("goldBalance" in value) {
      const balance = value.goldBalance;
      if (value.source !== "solver" || !record(balance) || finiteNumber(balance.netGoldBars) === null ||
        !amount(balance.dailyGiftGoldBars) || finiteNumber(balance.netGoldBarsWithDaily) === null ||
        balance.netGoldBarsWithDaily !== Number(balance.netGoldBars) + balance.dailyGiftGoldBars) {
        const cleaned = { ...value };
        delete cleaned.goldBalance;
        return cleaned as unknown as AgentDailyProduction;
      }
    }
    return value as unknown as AgentDailyProduction;
  }

  // Fallback for earlier release/integrate-v1 artifacts storing raw ContractDailyProduction.
  const battleRecords = finiteNumber(value.battle_records);
  const lmd = finiteNumber(value.lmd);
  const pureGold = finiteNumber(value.pure_gold);
  const orundum = finiteNumber(value.orundum);
  const originiumShards = finiteNumber(value.originium_shards);
  if (
    battleRecords === null
    && lmd === null
    && pureGold === null
    && orundum === null
    && originiumShards === null
  ) {
    return null;
  }
  const equivalentGold = finiteNumber(value.equivalent_gold) ?? 0;
  const shards = displayedValue(originiumShards);
  const hasShardCosts = shards !== null && shards > 0;
  const netLmd = lmd === null
    ? null
    : hasShardCosts
      ? displayedValue(lmd - shards * 1_600)
      : displayedValue(lmd);
  const goldUnits = pureGold === null ? null : Math.floor((pureGold + equivalentGold) / 500);
  return {
    includesDrones: false,
    shardRecipe: "orirock",
    products: [
      { id: "experience", value: displayedValue(battleRecords), net: false },
      { id: "lmd-orders", value: netLmd, net: hasShardCosts && netLmd !== null },
      { id: "gold", value: goldUnits, net: false },
      { id: "orundum", value: displayedValue(orundum), net: false },
      { id: "shards", value: shards, net: false },
    ],
  };
}

export function agentDailyProductionLines(production: AgentDailyProduction): string[] {
  return [
    `预估日均产出（完整轮班折算24小时，已含无人机）：${production.products.map((product) => `${product.label} ${product.value ?? "不可用"} ${product.unit}/日`).join("，")}。`,
    ...(production.products.some((product) => product.net)
      ? [`碎片成本假设：${production.shardRecipe === "device" ? "装置，每枚1000" : "固源岩，每枚1600"}龙门币；此摘要使用明确的配方假设，不读取计算器抽屉中的临时成本切换。`]
      : []),
    `产出口径：${JSON.stringify({ source: production.source, shardRecipe: production.shardRecipe, products: production.products })}`,
  ];
}
