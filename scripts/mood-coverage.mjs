import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL, URL } from "node:url";
import process from "node:process";
import baseline from "../apps/arknights/src/mood-simulation/coverage-baseline.json" with { type: "json" };

const digest = text => createHash("sha256").update(text).digest("hex");

// A public skill ID alone is not a rule: effects can depend on the holder,
// replacement, or original text. Only explicitly neutral effects transfer.
export function buildMoodCoverage(operators, skills, review = baseline) {
  const pending = [];
  const names = [];
  for (const op of operators) {
    names.push(op.name);
    const previous = Object.hasOwn(review.operators, op.id) ? review.operators[op.id] : undefined;
    const byId = new Map();
    for (const ref of op.buildingSkills) {
      const refs = byId.get(ref.id) ?? [];
      refs.push(ref);
      byId.set(ref.id, refs);
    }
    for (const [id, refs] of byId) {
      const {elite, level} = refs.reduce((a,b) => a.elite < b.elite || a.elite === b.elite && a.level < b.level ? a : b);
      const { name: skillName, descriptionRich } = skills[id];
      const hash = digest(descriptionRich);
      const accepted = previous && Object.hasOwn(previous.bindings,id) ? previous.bindings[id] : undefined;
      if (review.neutral[id] === hash && (!previous || previous.name === op.name)) continue;
      const reason = refs.length > 1 ? "ambiguous-binding" : previous && previous.name !== op.name ? "renamed-operator"
        : !accepted ? "new-binding" : accepted[2] !== hash ? "changed-description"
        : accepted[0] !== elite || accepted[1] !== level ? "changed-unlock" : null;
      if (reason) pending.push({ operatorId: op.id, name: op.name, skillId: id, skillName, elite, level, reason });
    }
    // Old named rules and producers may still execute after a public removal.
    for (const [id, [elite, level, hash]] of Object.entries(previous?.bindings ?? {})) {
      if (!byId.has(id) && review.neutral[id] !== hash) pending.push({ operatorId: op.id,
        name: op.name, skillId: id, skillName: skills[id]?.name ?? id, elite, level, reason: "removed-binding" });
    }
  }
  const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  return { names: names.sort(cmp), pending: pending.sort((a,b) => cmp(a.operatorId,b.operatorId) || cmp(a.skillId,b.skillId)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = new URL("../packages/arknights-domain/src/generated/arkntools/", import.meta.url);
  const json = async file => JSON.parse(await readFile(new URL(file, root), "utf8"));
  const operators = await json("operator-catalog.json"), skills = await json("building-skill-catalog.json");
  const [option, id] = process.argv.slice(2);
  if (option === "--inspect" && id) {
    const op = operators.find(entry => entry.id === id);
    if (!op) throw new Error(`Unknown operator: ${id}`);
    process.stdout.write(JSON.stringify({ name: op.name, bindings: Object.fromEntries(op.buildingSkills.map(ref =>
      [ref.id, [ref.elite, ref.level, digest(skills[ref.id].descriptionRich)]])) }) + "\n");
  } else if (option === undefined) {
    await writeFile(new URL("mood-coverage.json", root), JSON.stringify(buildMoodCoverage(operators, skills), null, 2) + "\n");
  } else throw new Error("Usage: node scripts/mood-coverage.mjs [--inspect char_id]");
}
