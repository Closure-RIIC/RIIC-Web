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

export function assertUniqueOperboxIdentities(entries: readonly OperBoxEntry[]): void {
  const ids = new Set<string>();
  const names = new Set<string>();

  for (const [index, entry] of entries.entries()) {
    const id = entry.id.trim();
    const name = entry.name.trim();
    if (!id || !name) {
      throw new Error(`operbox[${index}] 的 id 和 name 必须为非空字符串。`);
    }
    if (id !== entry.id || name !== entry.name) {
      throw new Error(`operbox[${index}] 的 id 和 name 不能包含首尾空格。`);
    }
    if (ids.has(id)) {
      throw new Error(`operbox 干员 ID 重复：${id}。`);
    }
    if (names.has(name)) {
      throw new Error(`operbox 干员名称重复：${name}。`);
    }
    ids.add(id);
    names.add(name);
  }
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
