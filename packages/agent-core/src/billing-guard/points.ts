import { Decimal } from "decimal.js";
import { POINT_DECIMAL_PLACES } from "./billing-points.ts";

/** Round once at settlement; wallet arithmetic stays on the same decimal grid. */
export function roundPoints(value: Decimal.Value): number {
  return new Decimal(value).toDecimalPlaces(POINT_DECIMAL_PLACES, Decimal.ROUND_HALF_UP).toNumber();
}

export function sumPoints(...values: Decimal.Value[]): number {
  return roundPoints(values.reduce<Decimal>((sum, value) => sum.add(value), new Decimal(0)));
}

export function validPoints(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    && value <= 2_000_000_000 && new Decimal(value).decimalPlaces() <= POINT_DECIMAL_PLACES;
}
