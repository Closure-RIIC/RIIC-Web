import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL, URL } from "node:url";
import process from "node:process";
import baseline from "../apps/arknights/src/mood-simulation/coverage-baseline.json" with { type: "json" };
import { collectMoodSlots, inheritedMoodOperators, matchMoodSlots, moodTextHash as digest } from "./mood-source-slots.mjs";
import { compileMoodEffect } from "./mood-effect-templates.mjs";

export { baseline as moodReviewBaseline };
const roomTypes = { DORMITORY:"dormitory", MANUFACTURE:"manufacturing", TRADING:"trading", HIRE:"office", MEETING:"reception", POWER:"power", CONTROL:"control_center", WORKSHOP:"workshop", TRAINING:"training", RECYCLE:"recycle" };

// A public skill ID alone is not a rule: effects can depend on the holder,
// replacement, or original text. Only explicitly neutral effects transfer.
export function buildMoodCoverage(operators, skills, review = baseline, sourceSlots = {}) {
  const pending = [];
  const generated = [];
  const verifiedSlots = {};
  const inherited = inheritedMoodOperators(review);
  const manualNames = new Set([...inherited.values()].map(op => op.name));
  const names = [];
  for (const op of operators) {
    names.push(op.name);
    const previous = inherited.get(op.id);
    const mayCompile = previous ? previous.name === op.name && op.buildingSkills.some(ref => !Object.hasOwn(previous.bindings,ref.id)) &&
      Object.keys(previous.bindings).every(id => op.buildingSkills.some(ref => ref.id === id)) : !manualNames.has(op.name);
    const slots = mayCompile && matchMoodSlots(op, sourceSlots[op.id]);
    if (slots) verifiedSlots[op.id] = sourceSlots[op.id];
    // A manually reviewed tier owns its entire upgrade chain, not unrelated slots.
    const manualSlots = new Set(slots && previous ? [...slots.values()].filter(row => Object.hasOwn(previous.bindings,row.skillId)).map(row => row.slot) : []);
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
      if (slots && !manualSlots.has(slots.get(id).slot)) {
        const source = slots.get(id);
        const row = { operatorId:op.id, name:op.name, skillId:id, skillName, elite, level };
        const effect = source.textHash !== hash ? null : review.neutral[id] === hash ? {kind:"neutral", value:"0"} : compileMoodEffect(skills[id]);
        const expectedRoom = effect?.facility ?? (effect?.kind.startsWith("dorm_") ? "dormitory" : undefined);
        if (effect && (!expectedRoom || roomTypes[source.room] === expectedRoom)) {
          generated.push({...row, slot:source.slot, ...effect});
        } else {
          // Even an unimplemented upper tier replaces the lower tier in this slot.
          generated.push({...row, slot:source.slot, kind:"pending", value:null});
          pending.push({...row, reason:source.textHash !== hash ? "source-disagreement" : "unsupported-effect"});
        }
        continue;
      }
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
  const order = (a,b) => cmp(a.operatorId,b.operatorId) || cmp(a.skillId,b.skillId);
  return { names: names.sort(cmp), pending: pending.sort(order), sourceSlots:verifiedSlots, generated:generated.sort(order) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = new URL("../packages/arknights-domain/src/generated/arkntools/", import.meta.url);
  const json = async file => JSON.parse(await readFile(new URL(file, root), "utf8"));
  const operators = await json("operator-catalog.json"), skills = await json("building-skill-catalog.json");
  const [option, id, flag, file] = process.argv.slice(2);
  if (option === "--inspect" && id) {
    const op = operators.find(entry => entry.id === id);
    if (!op) throw new Error(`Unknown operator: ${id}`);
    process.stdout.write(JSON.stringify({ name: op.name, bindings: Object.fromEntries(op.buildingSkills.map(ref =>
      [ref.id, [ref.elite, ref.level, digest(skills[ref.id].descriptionRich)]])) }) + "\n");
  } else if (option === "--preview" && id && flag === "--building-data" && file) {
    // Run the actual new-operator compiler without overwriting accepted rules or site assets.
    const op = operators.find(entry => entry.id === id);
    if (!op) throw new Error(`Unknown operator: ${id}`);
    const game = JSON.parse(await readFile(file, "utf8"));
    const review = {neutral:baseline.neutral,operators:{}};
    const sources = collectMoodSlots([op],game,review);
    const {generated,pending} = buildMoodCoverage([op],skills,review,sources);
    process.stdout.write(JSON.stringify({operator:op.name, skills:op.buildingSkills.map(ref => ({
      text:skills[ref.id].descriptionRich, rule:generated.find(row => row.skillId === ref.id) ?? null,
      pending:pending.find(row => row.skillId === ref.id)?.reason ?? null,
    }))}, null, 2) + "\n");
  } else if (option === undefined) {
    const {sourceSlots} = await json("mood-coverage.json");
    await writeFile(new URL("mood-coverage.json", root), JSON.stringify(buildMoodCoverage(operators, skills, baseline, sourceSlots), null, 2) + "\n");
  } else throw new Error("Usage: node scripts/mood-coverage.mjs [--inspect char_id | --preview char_id --building-data path]");
}
