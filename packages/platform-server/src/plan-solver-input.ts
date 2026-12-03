import type { OperBoxEntry } from "@riic/arknights-domain/types";

const SKIPPED_OPERATOR_NAMES = new Set(["阿米娅（近卫）", "阿米娅（医疗）"]);

export function projectSolverOperboxEntry(entry: OperBoxEntry): OperBoxEntry {
  return {
    id: entry.id,
    name: entry.name.trim(),
    elite: entry.elite,
    level: entry.level,
    own: entry.own,
    potential: entry.potential,
    rarity: entry.rarity,
  };
}

export function normalizeSolverOperbox(operbox: readonly OperBoxEntry[]): OperBoxEntry[] {
  const seenNames = new Set<string>();
  const normalized: OperBoxEntry[] = [];
  for (const entry of operbox) {
    if (!entry.own) continue;
    const name = entry.name.trim();
    if (SKIPPED_OPERATOR_NAMES.has(name) || seenNames.has(name)) continue;
    seenNames.add(name);
    normalized.push({
      id: entry.id,
      name,
      elite: entry.elite,
      level: entry.level,
      own: entry.own,
      potential: entry.potential,
      rarity: entry.rarity,
    });
  }
  return normalized;
}
