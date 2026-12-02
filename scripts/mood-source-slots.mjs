import { createHash } from "node:crypto";

export const moodTextHash = text => createHash("sha256").update(text).digest("hex");

// Only the original engine cohort can inherit behavior on a fingerprint alone.
// Recording a new operator's fingerprints is not an implementation of its effects.
export function inheritedMoodOperators(review) {
  return new Map((review.inheritedOperatorIds ?? []).map(id => [id,review.operators[id]]).filter(([,entry]) => entry));
}

// arkntools flattens each operator's slots; only the game table preserves upgrades.
// Keep the small source slice for new operators so assets:check can replay compilation offline.
export function collectMoodSlots(operators, game, review) {
  const result = {};
  if (!game) return result;
  if (!game.chars || !game.buffs) throw new Error("基建原表缺少 chars 或 buffs");
  const inherited = inheritedMoodOperators(review);
  for (const op of operators) {
    const previous = inherited.get(op.id);
    if (previous && (previous.name !== op.name || op.buildingSkills.every(ref => Object.hasOwn(previous.bindings,ref.id)))) continue;
    const slots = game.chars[op.id]?.buffChar;
    if (!Array.isArray(slots)) continue;
    const rows = [];
    let valid = true;
    for (const [slot, entry] of slots.entries()) {
      if (!Array.isArray(entry?.buffData)) { valid = false; break; }
      for (const buff of entry.buffData) {
        const match = /^(.+)\[(\d+)\]$/.exec(buff?.buffId);
        const phase = /^PHASE_([012])$/.exec(buff?.cond?.phase);
        const def = game.buffs[buff?.buffId];
        if (!match || !phase || !Number.isInteger(buff.cond.level) || typeof def?.description !== "string" || typeof def.roomType !== "string") { valid = false; break; }
        rows.push({skillId:`${match[1]}_${match[2]}`, slot:slot+1, elite:Number(phase[1]), level:buff.cond.level, room:def.roomType, textHash:moodTextHash(def.description)});
      }
    }
    if (valid && matchMoodSlots(op, rows)) result[op.id] = rows;
  }
  return result;
}

export function matchMoodSlots(op, rows) {
  if (!Array.isArray(rows) || rows.length !== op.buildingSkills.length) return null;
  const bySkill = new Map(), gates = new Set();
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.slot) || row.slot < 1 || !/^[a-f0-9]{64}$/.test(row.textHash) || typeof row.room !== "string") return null;
    const key = `${row.slot}:${row.elite}:${row.level}`;
    if (bySkill.has(row.skillId) || gates.has(key)) return null;
    bySkill.set(row.skillId,row); gates.add(key);
  }
  if (new Set(op.buildingSkills.map(ref => ref.id)).size !== rows.length) return null;
  return op.buildingSkills.every(ref => {
    const row = bySkill.get(ref.id);
    return row && row.elite === ref.elite && row.level === ref.level;
  }) ? bySkill : null;
}
