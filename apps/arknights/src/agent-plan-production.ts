const PRODUCT_IDS = ["experience", "lmd-orders", "gold", "orundum", "shards"] as const;

export interface AgentProductionProduct {
  id: (typeof PRODUCT_IDS)[number];
  value: number | null;
  net: boolean;
}

export interface AgentDailyProductionPresentation {
  includesDrones: boolean;
  shardRecipe: "orirock" | "device";
  products: AgentProductionProduct[];
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function roundDisplay(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.round(value);
}

/**
 * Normalize either the current ContractDailyProduction projection or a legacy
 * schemaVersion=1 AgentDailyProduction snapshot into display-only metrics.
 */
export function readAgentDailyProduction(value: unknown): AgentDailyProductionPresentation | null {
  if (!record(value)) return null;

  if (
    value.schemaVersion === 1
    && value.basis === "daily_24h"
    && value.includesDrones === true
    && ["orirock", "device"].includes(String(value.shardRecipe))
    && Array.isArray(value.products)
    && value.products.length === PRODUCT_IDS.length
  ) {
    const byId = new Map<AgentProductionProduct["id"], AgentProductionProduct>();
    for (const item of value.products) {
      if (
        !record(item)
        || !PRODUCT_IDS.includes(item.id as AgentProductionProduct["id"])
        || byId.has(item.id as AgentProductionProduct["id"])
        || !validNullableNumber(item.value)
        || typeof item.net !== "boolean"
      ) {
        return null;
      }
      byId.set(item.id as AgentProductionProduct["id"], {
        id: item.id as AgentProductionProduct["id"],
        value: roundDisplay(item.value),
        net: item.net,
      });
    }
    return {
      includesDrones: true,
      shardRecipe: value.shardRecipe as "orirock" | "device",
      products: PRODUCT_IDS.map((id) => byId.get(id)!),
    };
  }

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
  const shards = roundDisplay(originiumShards);
  const hasShardCosts = shards !== null && shards > 0;
  const netLmd = lmd === null
    ? null
    : hasShardCosts
      ? roundDisplay(lmd - shards * 1_600)
      : roundDisplay(lmd);
  const goldUnits = pureGold === null ? null : Math.floor((pureGold + equivalentGold) / 500);

  return {
    includesDrones: false,
    shardRecipe: "orirock",
    products: [
      { id: "experience", value: roundDisplay(battleRecords), net: false },
      { id: "lmd-orders", value: netLmd, net: hasShardCosts && netLmd !== null },
      { id: "gold", value: goldUnits, net: false },
      { id: "orundum", value: roundDisplay(orundum), net: false },
      { id: "shards", value: shards, net: false },
    ],
  };
}
