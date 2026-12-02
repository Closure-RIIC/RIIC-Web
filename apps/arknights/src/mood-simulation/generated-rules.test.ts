import assert from "node:assert/strict";
import test from "node:test";
import publicOperators from "@riic/arknights-domain/generated/arkntools/operator-catalog.json" with { type: "json" };
import { indexMoodCoverage, type GeneratedMoodSkill } from "./coverage.ts";
import { D, catalog, ledger, operator } from "./rules.ts";

const source = publicOperators.find(op => op.name === "浊心斯卡蒂")!;
const rows: GeneratedMoodSkill[] = source.buildingSkills.slice(0, 2).map((ref, index) => ({
  name: source.name, operatorId: source.id, skillId: ref.id, skillName: `generated ${index}`,
  elite: ref.elite, level: ref.level, slot: 1, kind: "dorm_group", value: index ? "0.7" : "0.2",
}));
const coverage = (generated: unknown[], pending: GeneratedMoodSkill[] = []) =>
  indexMoodCoverage({ names: [source.name], pending, generated, sourceSlots: {[source.id]: rows} });

test("generated skills select the highest unlocked row, with elite compared before level", () => {
  const early = operator(source.name, 0, 1, coverage(rows));
  const high = operator(source.name, 2, 1, coverage(rows));
  assert.equal(early.skills.find(s => s.name === "generated 0")?.value, "0.2");
  assert.equal(high.skills.find(s => s.name === "generated 1")?.value, "0.7");
  assert.ok(!high.skills.some(s => s.name === "generated 0"));
  const room = { id: "d", type: "dormitory", level: 1, capacity: 5, ops: [high] };
  const entry = ledger({ rooms: [room], initial: {} }, high).entries.find(e => e.skill === `${rows[1]!.skillId}#1`);
  assert.equal(entry?.value.toString(), "0.7");
  assert.equal(catalog.skills[`${rows[1]!.skillId}#1`], undefined);
});

test("neutral and pending upgrades replace lower generated rules and mark pending as replaced", () => {
  for (const kind of ["neutral", "pending"] as const) {
    const [low, high] = rows;
    const pending = kind === "pending" ? [low!, high!] : [low!];
    const upgrade = kind === "pending" ? {...high!, kind, value: null} : {...high!, kind, value: "0"};
    const op = operator(source.name, 2, 1, coverage([low!, upgrade], pending));
    assert.ok(op.replaced?.has(low!.skillId));
    assert.ok(!op.skills.some(s => s.name.startsWith("generated")));
    assert.ok(!operator(source.name, 0, 1, coverage([low!, upgrade], pending)).replaced?.has(low!.skillId));
  }
});

test("invalid rules and unmatched source bindings fail loudly", () => {
  const [low, high] = rows;
  for (const invalid of [{...high!, operatorId: "unknown"}, {...high!, skillId: "unknown"}, {...high!, level: 99},
    {...high!, slot: 2}, {...high!, kind: "unknown"}, {...high!, value: "NaN"}, {...high!, value: "Infinity"},
    {...high!, value: "1e999"}, {...high!, kind: "pending"}, {...high!, kind: "pending", value: "0"},
    {...high!, kind: "pending", value: undefined}, {...high!, kind: "neutral", value: null},
    {...high!, kind: "neutral", value: "0.0"}, {...high!, value: null}]) {
    assert.throws(() => coverage([low!, invalid]));
  }
  assert.throws(() => indexMoodCoverage({names:[source.name], pending:[], generated:[low!]}));
  assert.equal(indexMoodCoverage({names: [], pending: [], generated: []}).generatedByName.size, 0);
});

test("pending accepts null with a matching pending entry and never reaches the ledger", () => {
  const pending = {...rows[1]!, kind: "pending" as const, value: null};
  const op = operator(source.name, 2, 1, coverage([pending], [pending]));
  const room = {id:"d", type:"dormitory", level:1, capacity:5, ops:[op]};
  assert.ok(!op.skills.some(s => s.id === `${pending.skillId}#1`));
  assert.ok(!ledger({rooms:[room], initial:{}}, op).entries.some(e => e.skill === `${pending.skillId}#1`));
  assert.throws(() => coverage([pending]));
});

test("nonempty JSON-shaped generated rows accept widened string kinds", () => {
  const json = JSON.parse(JSON.stringify({names:[source.name], pending:[], generated:rows, sourceSlots:{[source.id]:rows}})) as {
    names: string[]; pending: never[]; generated: {kind: string}[]; sourceSlots: Record<string, typeof rows>;
  };
  assert.equal(indexMoodCoverage(json).generatedByName.get(source.name)?.length, 2);
});

test("generated self-consumption affects only its holder and facility", () => {
  const row = {...rows[0]!, kind: "self_consume" as const, value: "0.3", facility: "power"};
  const op = operator(source.name, 0, 1, coverage([row]));
  const other = operator("12F");
  op.mood = other.mood = new D(20);
  const room = { id: "p", type: "power", level: 1, capacity: 3, ops: [op, other] };
  const world = { rooms: [room], initial: {} };
  assert.equal(ledger(world, op).entries.find(e => e.skill === `${row.skillId}#1`)?.value.toString(), "0.3");
  assert.ok(!ledger(world, other).entries.some(e => e.skill === `${row.skillId}#1`));
  room.type = "office";
  assert.ok(!ledger(world, op).entries.some(e => e.skill === `${row.skillId}#1`));
});
