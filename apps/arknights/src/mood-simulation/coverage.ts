import manifest from "@riic/arknights-domain/generated/arkntools/mood-coverage.json" with { type: "json" };

interface PendingSkill {
  name: string; skillId: string; skillName: string; elite: number; level: number;
}
export type GeneratedMoodSkill = PendingSkill & { operatorId: string; slot: number; facility?: string } & (
  | { kind: "dorm_group" | "dorm_single" | "dorm_self" | "self_consume"; value: string }
  | { kind: "neutral"; value: "0" }
  | { kind: "pending"; value: null }
);
export type ExecutableGeneratedMoodSkill = Extract<GeneratedMoodSkill, { value: string; kind: "dorm_group" | "dorm_single" | "dorm_self" | "self_consume" }>;

export class PendingMoodSkillsError extends Error {
  readonly entries: readonly PendingSkill[];
  constructor(entries: readonly PendingSkill[]) {
    super(`Mood rules pending: ${entries.map(e => `${e.name}: ${e.skillName} (${e.skillId})`).join("; ")}`);
    this.entries = entries;
  }
}

interface SourceSlot { skillId: string; slot: number; elite: number; level: number }
export function indexMoodCoverage(data: { names: readonly string[]; pending: readonly PendingSkill[]; generated?: readonly unknown[]; sourceSlots?: Readonly<Record<string, readonly SourceSlot[]>> }) {
  const byName = new Map<string, PendingSkill[]>();
  for (const row of data.pending) {
    const rows = byName.get(row.name) ?? [];
    rows.push(row);
    byName.set(row.name, rows);
  }
  const generatedByName = new Map<string, GeneratedMoodSkill[]>();
  const names = new Set(data.names);
  const kinds = new Set(["dorm_group", "dorm_single", "dorm_self", "self_consume", "neutral", "pending"]);
  const seenSkills = new Set<string>(), seenGates = new Set<string>(), identities = new Map<string, string>();
  for (const value of data.generated ?? []) {
    if (!value || typeof value !== "object") throw new Error("Invalid generated mood rule");
    const row = value as GeneratedMoodSkill;
    const fail = () => { throw new Error(`Invalid generated mood rule: ${String(row.operatorId)} / ${String(row.skillId)}`); };
    if (typeof row.name !== "string" || !names.has(row.name) || typeof row.operatorId !== "string" || !row.operatorId ||
      typeof row.skillId !== "string" || !row.skillId || typeof row.skillName !== "string" || !row.skillName ||
      !Number.isSafeInteger(row.slot) || row.slot < 1 || !Number.isSafeInteger(row.elite) || row.elite < 0 || row.elite > 2 ||
      !Number.isSafeInteger(row.level) || row.level < 1 || !kinds.has(row.kind) ||
      (row.kind === "pending" ? row.value !== null : row.kind === "neutral" ? row.value !== "0" :
        typeof row.value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(row.value) || !Number.isFinite(Number(row.value))) ||
      (row.facility !== undefined && (typeof row.facility !== "string" || !row.facility))) fail();
    const sources = data.sourceSlots?.[row.operatorId];
    if (!Array.isArray(sources) || sources.filter(ref => ref && ref.skillId === row.skillId).length !== 1 ||
      !sources.some(ref => ref && ref.skillId === row.skillId && ref.slot === row.slot &&
        ref.elite === row.elite && ref.level === row.level)) fail();
    const skillKey = `${row.operatorId}\0${row.skillId}`, gateKey = `${row.operatorId}\0${row.slot}\0${row.elite}\0${row.level}`;
    if (seenSkills.has(skillKey) || seenGates.has(gateKey) || (identities.has(row.operatorId) && identities.get(row.operatorId) !== row.name)) fail();
    if (row.kind === "pending" && !data.pending.some(p => p.name === row.name && p.skillId === row.skillId && p.elite === row.elite && p.level === row.level)) fail();
    seenSkills.add(skillKey); seenGates.add(gateKey); identities.set(row.operatorId, row.name);
    const rows = generatedByName.get(row.name) ?? [];
    rows.push(row);
    generatedByName.set(row.name, rows);
  }
  return { names, byName, generatedByName };
}
export const publicMoodCoverage = indexMoodCoverage(manifest);

export function activePending(rows: readonly PendingSkill[], progress?: { elite: number; level: number }) {
  // A schedule import without progression cannot prove a pending skill is locked.
  return rows.filter(row => !progress || progress.elite > row.elite ||
    (progress.elite === row.elite && progress.level >= row.level));
}
