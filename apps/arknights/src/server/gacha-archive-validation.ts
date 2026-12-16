import operatorCatalogJson from "@riic/arknights-domain/generated/arkntools/operator-catalog.json" with { type: "json" };
import operatorEnglishNamesJson from "@riic/arknights-domain/generated/operator-english-names.json" with { type: "json" };
import type { GachaRecord } from "@riic/arknights-domain/gacha-history";
import {
  createOperatorLookup,
  parseGachaTransferPayload,
  type DetectedGachaFormat,
} from "@riic/arknights-domain/gacha-transfer";

const SERVER_OPERATOR_LOOKUP = createOperatorLookup(
  operatorCatalogJson as ReadonlyArray<{ id: string; name: string; rarity: number }>,
  operatorEnglishNamesJson as Readonly<Record<string, string>>,
);

// A pull keeps its identity even if a later official response corrects its name.
export function gachaDrawKey(record: GachaRecord): string {
  return `${record.category}:${record.timestamp}:${record.pos}`;
}

export type ValidatedGachaImport = {
  detectedFormat: DetectedGachaFormat;
  records: GachaRecord[];
  parsedCount: number;
  discarded: boolean;
};

export function validateGachaTransferImport(value: unknown, uid: string): ValidatedGachaImport {
  const parsed = parseGachaTransferPayload(value, SERVER_OPERATOR_LOOKUP);
  if (parsed.sourceUid !== null && parsed.sourceUid !== uid) {
    throw new Error(`导入文件的角色 UID（${parsed.sourceUid}）与当前角色（${uid}）不匹配。`);
  }
  if (parsed.unknownOperators.length > 0) {
    const shown = parsed.unknownOperators.slice(0, 30).join("、");
    const suffix = parsed.unknownOperators.length > 30 ? ` 等共 ${parsed.unknownOperators.length} 名` : "";
    throw new Error(`以下干员无法识别，已取消本次导入：${shown}${suffix}。`);
  }
  if (!parsed.records.length && !parsed.discarded) {
    throw new Error("导入文件中没有可写入的寻访记录。");
  }
  return {
    detectedFormat: parsed.format,
    records: parsed.records,
    parsedCount: parsed.stats.validCount,
    discarded: parsed.discarded,
  };
}

/** Backward-compatible helper returning only normalized records. */
export function validateGachaImport(value: unknown, uid: string): GachaRecord[] {
  return validateGachaTransferImport(value, uid).records;
}
