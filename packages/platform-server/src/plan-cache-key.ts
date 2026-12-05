import { createHmac } from "node:crypto";

import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";

export const PUBLIC_PLAN_PROJECTION_VERSION = "v3-shifts";
export const HTTP_CONTRACT_NAMESPACE = "http-v1-shifts-v1";

export type StablePlanCacheKeyInput = {
  layout: BaseBlueprint;
  operbox: OperBoxEntry[];
  sourceType: "sample" | "maa" | "skland";
  sourceName: string;
  rotation: string;
  fiammettaEnable: boolean;
  supportCombinationsEnable?: boolean;
  dataFingerprint?: string | null;
  publicProjectionVersion?: string;
  contractNamespace?: string;
  solverExecutableSha256: string;
  protocolVersion: number;
  planSchemaVersion: number;
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function stablePlanCacheHmac(key: Buffer, input: StablePlanCacheKeyInput): string {
  if (key.byteLength < 32) throw new Error("Plan cache HMAC key must contain at least 32 bytes.");
  const normalized: StablePlanCacheKeyInput = {
    ...input,
    supportCombinationsEnable: input.supportCombinationsEnable === true,
    dataFingerprint: typeof input.dataFingerprint === "string" ? input.dataFingerprint : "",
    publicProjectionVersion:
      typeof input.publicProjectionVersion === "string" && input.publicProjectionVersion.trim().length > 0
        ? input.publicProjectionVersion.trim()
        : PUBLIC_PLAN_PROJECTION_VERSION,
    contractNamespace:
      typeof input.contractNamespace === "string" && input.contractNamespace.trim().length > 0
        ? input.contractNamespace.trim()
        : HTTP_CONTRACT_NAMESPACE,
  };
  return createHmac("sha256", key).update(canonical(normalized)).digest("hex");
}
