import manifest from "@riic/arknights-domain/generated/arkntools/mood-coverage.json" with { type: "json" };

interface PendingSkill {
  name: string; skillId: string; skillName: string; elite: number; level: number;
}

export class PendingMoodSkillsError extends Error {
  readonly entries: readonly PendingSkill[];
  constructor(entries: readonly PendingSkill[]) {
    super(`Mood rules pending: ${entries.map(e => `${e.name}: ${e.skillName} (${e.skillId})`).join("; ")}`);
    this.entries = entries;
  }
}

export function indexMoodCoverage(data: { names: readonly string[]; pending: readonly PendingSkill[] }) {
  const byName = new Map<string, PendingSkill[]>();
  for (const row of data.pending) {
    const rows = byName.get(row.name) ?? [];
    rows.push(row);
    byName.set(row.name, rows);
  }
  return { names: new Set(data.names), byName };
}
export const publicMoodCoverage = indexMoodCoverage(manifest);

export function activePending(rows: readonly PendingSkill[], progress?: { elite: number; level: number }) {
  // A schedule import without progression cannot prove a pending skill is locked.
  return rows.filter(row => !progress || progress.elite > row.elite ||
    (progress.elite === row.elite && progress.level >= row.level));
}
