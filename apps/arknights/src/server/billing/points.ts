import { Decimal } from "decimal.js";
import { POINT_DECIMAL_PLACES } from "../../billing-points.ts";
import { validPoints } from "@riic/agent-core/billing-guard/points";

export * from "@riic/agent-core/billing-guard/points";

/** Temporary shim until Branch 4 removes legacy chat/route split-charge settlement. */
export function splitPoints(points: number, count: number, index: number): number {
  if (!validPoints(points) || !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(index) || index < 0 || index >= count) throw new Error("Invalid point allocation");
  const units = new Decimal(points).mul(10 ** POINT_DECIMAL_PLACES).toNumber();
  return (Math.floor(units / count) + (index < units % count ? 1 : 0)) / 10 ** POINT_DECIMAL_PLACES;
}
