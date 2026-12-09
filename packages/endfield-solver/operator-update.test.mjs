import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { URL } from "node:url";
import { DEFAULT_OPTIONS, manualTemplate, parseWorkspace, prepare } from "./model.mjs";
import { evaluateManual, solve } from "./index.mjs";
import { endfieldTables, githubEndfieldSource, loadEndfieldTables } from "../../scripts/endfield-upstream.mjs";

const EXPECTED_SOLVER_TABLES = [
  "CharacterTable",
  "CharGrowthTable",
  "SpaceshipCharSkillTable",
  "SpaceshipSkillTable",
  "I18nTextTable_CN",
];

const options = { ...DEFAULT_OPTIONS, levels: { center: 1, mfg1: 1, mfg2: 1, grow: 0, guest: 0 }, grow: { 晶植: 0, 菌类: 0, 矿物: 0 } };
const input = (name, elite) => ({ operators: [{ name, elite }], options });

test("Argent Flow unlocks manufacturing efficiency and morale skills at the actual elite stages", () => {
  for (const [elite, efficiency, reduction] of [[0, 0, 0], [1, 0.2, 0], [2, 0.2, 0.14], [3, 0.3, 0.14], [4, 0.3, 0.18]]) {
    const { ops } = prepare(input("明河", elite));
    assert.equal(ops[0].charId, "chr_0037_minghe");
    assert.equal(Math.max(0, ...ops[0].skills.filter(s => s.kind === "加成").map(s => s.value)), efficiency);
    assert.equal(Math.max(0, ...ops[0].skills.filter(s => s.kind === "减免").map(s => s.value)), reduction);
    assert.ok(ops[0].skills.every(s => s.room === "制造舱" && (s.kind !== "加成" || s.cat === "干员经验")));
  }
  const actual = { ...input("明河", 4), operators: [{ name: "明河", elite: 4, latestSpaceshipSkillNodes: ["spaceship_skill_chr_0037_minghe_1_1"] }] };
  assert.equal(prepare(actual).ops[0].skills.length, 1);
  assert.equal(prepare(actual).ops[0].skills[0].value, 0.2, "Skland's actual unlocked nodes override hypothetical elite upgrades");
  assert.deepEqual(parseWorkspace(JSON.stringify({ version: 1, ...input("明河", 4) })).operators, input("明河", 4).operators);
});

test("Argent Flow contributes to operator EXP manufacturing in a verified manual schedule", () => {
  const plan = manualTemplate(options).map(room => room.key === "制造舱1" ? { ...room, a: ["明河"] } : room);
  const result = evaluateManual(input("明河", 4), plan);
  assert.equal(result.verification.ok, true, result.verification.errors.join("; "));
  const manufacturing = result.rooms.find(room => room.key === "制造舱1");
  assert.ok(Math.abs(manufacturing.bonusA - 0.82) < 1e-9);
  assert.ok(manufacturing.value > 0);
});

test("Kay unlocks weapon EXP manufacturing efficiency and morale skills at the actual elite stages", () => {
  for (const [elite, efficiency, reduction] of [[0, 0, 0], [1, 0.2, 0], [2, 0.2, 0.14], [3, 0.3, 0.14], [4, 0.3, 0.18]]) {
    const { ops } = prepare(input("小刻", elite));
    assert.equal(ops[0].charId, "chr_0040_sweetpie");
    assert.equal(Math.max(0, ...ops[0].skills.filter(s => s.kind === "加成").map(s => s.value)), efficiency);
    assert.equal(Math.max(0, ...ops[0].skills.filter(s => s.kind === "减免").map(s => s.value)), reduction);
    assert.ok(ops[0].skills.every(s => s.room === "制造舱" && (s.kind !== "加成" || s.cat === "武器经验")));
  }
  const actual = { ...input("小刻", 4), operators: [{ name: "小刻", elite: 4, latestSpaceshipSkillNodes: ["spaceship_skill_chr_0040_sweetpie_1_1"] }] };
  assert.equal(prepare(actual).ops[0].skills.length, 1);
  assert.equal(prepare(actual).ops[0].skills[0].value, 0.2, "Skland's actual unlocked nodes override hypothetical elite upgrades");
  const restored = parseWorkspace(JSON.stringify({ version: 1, ...actual }));
  assert.deepEqual(restored.operators, actual.operators);
  assert.deepEqual(prepare(restored).ops[0].skills, prepare(actual).ops[0].skills);

  // Explicit empty skill nodes must stay empty instead of falling back to elite-4 skills.
  const emptyNodes = { ...input("小刻", 4), operators: [{ name: "小刻", elite: 4, latestSpaceshipSkillNodes: [] }] };
  assert.deepEqual(prepare(emptyNodes).ops[0].skills, []);
  const restoredEmpty = parseWorkspace(JSON.stringify({ version: 1, ...emptyNodes }));
  assert.deepEqual(restoredEmpty.operators, emptyNodes.operators);
  assert.deepEqual(prepare(restoredEmpty).ops[0].skills, []);
  const emptyPlan = manualTemplate(options).map(room => room.key === "制造舱2" ? { ...room, a: ["小刻"] } : room);
  const emptyEval = evaluateManual(restoredEmpty, emptyPlan);
  assert.equal(emptyEval.verification.ok, true, emptyEval.verification.errors.join("; "));
  assert.ok(Math.abs(emptyEval.rooms.find(room => room.key === "制造舱2").bonusA - 0.4) < 1e-9, "empty skill nodes receive only base cabin bonus");
});

test("Kay boosts weapon EXP without applying that efficiency to operator EXP", () => {
  for (const [roomKey, bonus] of [["制造舱1", 0.4], ["制造舱2", 0.82]]) {
    const plan = manualTemplate(options).map(room => room.key === roomKey ? { ...room, a: ["小刻"] } : room);
    const result = evaluateManual(input("小刻", 4), plan);
    assert.equal(result.verification.ok, true, result.verification.errors.join("; "));
    const manufacturing = result.rooms.find(room => room.key === roomKey);
    assert.ok(Math.abs(manufacturing.bonusA - bonus) < 1e-9, roomKey);
    assert.ok(manufacturing.value > 0);
  }

  // Unassigned manual draft slots round-trip in parseWorkspace and evaluate cleanly once compacted.
  const multiSlotOptions = { ...options, levels: { ...options.levels, center: 5, mfg2: 3 } };
  const sparsePlan = manualTemplate(multiSlotOptions).map(room =>
    room.key === "制造舱2" ? { ...room, a: ["", "小刻", ""], b: ["", "", ""] } : room,
  );
  const restoredSparse = parseWorkspace(JSON.stringify({ version: 1, operators: [{ name: "小刻", elite: 4 }], options: multiSlotOptions, manual: sparsePlan }));
  assert.deepEqual(restoredSparse.manual.find(room => room.key === "制造舱2").a, ["", "小刻", ""]);
  assert.deepEqual(restoredSparse.manual.find(room => room.key === "制造舱2").b, ["", "", ""]);
  const compactedManual = restoredSparse.manual.map(room => ({ ...room, a: room.a.filter(Boolean), b: room.b.filter(Boolean) }));
  const sparseEval = evaluateManual(restoredSparse, compactedManual);
  assert.equal(sparseEval.verification.ok, true, sparseEval.verification.errors.join("; "));
  const sparseMfg2 = sparseEval.rooms.find(room => room.key === "制造舱2");
  assert.deepEqual(sparseMfg2.a, ["小刻"]);
  assert.deepEqual(sparseMfg2.b, []);
  assert.ok(Math.abs(sparseMfg2.bonusA - 0.82) < 1e-9);
  assert.equal(sparseMfg2.bonusB, null);
  const sparseMfg1 = sparseEval.rooms.find(room => room.key === "制造舱1");
  assert.equal(sparseMfg1.bonusA, null);
  assert.equal(sparseMfg1.bonusB, null);
  assert.equal(sparseMfg1.value, 0, "unassigned cabin produces no output");

  const result = solve({ ...input("小刻", 4), options: { ...options, mfg: "2武器" } });
  assert.equal(result.verification.ok, true, result.verification.errors.join("; "));
  const assigned = [
    ...(result.center?.a ?? []),
    ...(result.center?.b ?? []),
    ...result.rooms.flatMap(room => [...room.a, ...room.b]),
  ].filter(Boolean);
  assert.deepEqual(assigned, ["小刻"], "Single-operator solve assigns Kay exactly once and leaves remaining slots unassigned");
  assert.deepEqual(result.center?.a ?? [], []);
  assert.deepEqual(result.center?.b ?? [], []);
  const manufacturing = result.rooms.find(room => room.a.includes("小刻"));
  assert.ok(manufacturing, "Automatic scheduling assigns Kay to a manufacturing cabin");
  assert.deepEqual(manufacturing.b, []);
  assert.equal(manufacturing.bonusB, null);
  assert.ok(Math.abs(manufacturing.bonusA - 0.82) < 1e-9);
  assert.ok(result.scores["武器经验"] > 0);
  for (const room of result.rooms) {
    if (room === manufacturing) continue;
    assert.deepEqual(room.a, []);
    assert.deepEqual(room.b, []);
    assert.equal(room.bonusA, null);
    assert.equal(room.bonusB, null);
    assert.equal(room.value, 0);
  }
});

test("solver and display provenance validate their independently pinned Endfield snapshots", async () => {
  const ship = JSON.parse(await readFile(new URL("./data/ship-data.json", import.meta.url), "utf8"));
  const sources = JSON.parse(await readFile(new URL("../endfield-data/sources.json", import.meta.url), "utf8"));
  const updates = ship.meta?.operatorUpdates;
  const display = sources.data;
  for (const [label, pin, tables] of [["solver", updates, EXPECTED_SOLVER_TABLES], ["display", display, endfieldTables]]) {
    assert.ok(pin, `${label}: source pin is required`);
    assert.equal(pin.repository, "https://github.com/rmxlinux/EndfieldData", `${label}: repository`);
    assert.match(pin.revision, /^[a-f0-9]{40}$/, `${label}: full commit SHA`);
    assert.equal(pin.tableCfgUrl, githubEndfieldSource(pin.revision).tableCfgUrl, `${label}: TableCfg URL`);
    const expectedTables = [...tables].sort();
    assert.deepEqual([...pin.tables].sort(), expectedTables, `${label}: exact pinned table set`);
    assert.deepEqual(Object.keys(pin.inputs ?? {}).sort(), expectedTables, `${label}: input checksums cover every pinned table`);
    for (const table of tables) {
      assert.match(pin.inputs[table], /^[a-f0-9]{64}$/, `${label} ${table}: valid SHA-256`);
    }
  }
  assert.deepEqual(updates.operatorIds, ["chr_0037_minghe", "chr_0040_sweetpie"]);
  if (display.revision === updates.revision) {
    for (const table of EXPECTED_SOLVER_TABLES) {
      assert.equal(updates.inputs[table], display.inputs[table], `${table}: checksum matches the display pin at the same revision`);
    }
  }
  // Fail-closed checksum gate: pinned revision missing any requested table checksum must throw immediately.
  const partialInputs = { CharacterTable: updates.inputs.CharacterTable };
  await assert.rejects(
    loadEndfieldTables(EXPECTED_SOLVER_TABLES, { offline: true, pin: updates, expectedInputs: partialInputs }),
    /missing a valid SHA-256 checksum/,
  );
  await assert.rejects(
    loadEndfieldTables(["UnexpectedExtraTable"], { offline: true, pin: updates }),
    /missing a valid SHA-256 checksum/,
  );
});
