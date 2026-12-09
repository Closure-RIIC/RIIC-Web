import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { URL } from "node:url";
import { createReleasePlan } from "../../scripts/app-release-plan.mjs";
import { candidateDecision, compareEndfieldTables, isDataOnlyRelease, isManagedEndfieldPath, tableFingerprints } from "../../scripts/endfield-data-update.mjs";
import { endfieldTables, githubEndfieldSource, loadEndfieldTables, pinnedEndfieldSource } from "../../scripts/endfield-upstream.mjs";

const original = "a".repeat(40);
const updated = "b".repeat(40);
const tree = { truncated: false, tree: endfieldTables.map(name => ({ path: `${name}.json`, type: "blob", mode: "100644", sha: original })) };
const updateTables = (...names) => ({ ...tree, tree: tree.tree.map(file => names.includes(file.path) ? { ...file, sha: updated } : file) });
const catalog = { operators: { a: {} }, weapons: { w: {} } };
const catalogPath = "packages/endfield-data/catalog.json";
const sources = "packages/endfield-data/sources.json";

test("Endfield checks the consumed blobs, not unrelated changes or commit identity", () => {
  const pins = tableFingerprints(tree);
  assert.deepEqual(compareEndfieldTables(pins, tableFingerprints({ ...tree, sha: updated, tree: [...tree.tree, { path: "UnusedTable.json" }] })), { tables: [], review: false });
  assert.deepEqual(compareEndfieldTables(pins, tableFingerprints(updateTables("ItemTable.json", "I18nTextTable_EN.json"))), { tables: ["ItemTable", "I18nTextTable_EN"], review: false });
  for (const name of ["CharacterTable", "CharGrowthTable", "SpaceshipCharSkillTable", "SpaceshipSkillTable"]) {
    assert.deepEqual(compareEndfieldTables(pins, tableFingerprints(updateTables(`${name}.json`))), { tables: [name], review: true });
  }
  assert.throws(() => tableFingerprints({ ...tree, truncated: true }), /Incomplete/);
  assert.throws(() => tableFingerprints({ ...tree, tree: tree.tree.slice(1) }), /Invalid upstream table/);
});

test("only changed display outputs qualify, while new operators and removals need review", () => {
  assert.deepEqual(candidateDecision([sources], catalog, catalog), { changed: false, managedFiles: [sources], review: [] });
  assert.equal(candidateDecision([catalogPath], catalog, { ...catalog, weapons: { ...catalog.weapons, newWeapon: {} } }).review.length, 0);
  assert.match(candidateDecision([catalogPath], catalog, { ...catalog, operators: { a: {}, b: {} } }).review[0], /New operator/);
  for (const kind of ["operators", "weapons"]) {
    assert.match(candidateDecision([catalogPath], catalog, { ...catalog, [kind]: {} }).review[0], /Removed/);
  }
  assert.match(candidateDecision([catalogPath], catalog, catalog, true).review[0], /solver compatibility/);
  const unexpected = "packages/endfield-data/workbench.json";
  assert.deepEqual(candidateDecision([unexpected], catalog, catalog), { changed: false, managedFiles: [], review: [`Unexpected changed file: ${unexpected}`] });
  assert.equal(isManagedEndfieldPath("apps/endfield/public/images/game/weapons/gun-1.png"), true);
  for (const file of ["packages/endfield-solver/data/ship-data.json", "packages/endfield-data/operator-releases.ts", "apps/endfield/public/images/game/weapons/nested/a.png", "apps/endfield/public/images/game/weapons/a.svg"]) {
    assert.equal(isManagedEndfieldPath(file), false);
  }
});

test("an Endfield PR cannot use data-only checks when another deployment is pending", async () => {
  const deployed = "c".repeat(40);
  const manifests = {
    "apps/arknights": { name: "@riic/arknights" },
    "apps/endfield": { name: "@riic/endfield", dependencies: { "@riic/endfield-data": "*", "@riic/endfield-solver": "*" } },
    "packages/endfield-data": { name: "@riic/endfield-data" },
    "packages/endfield-solver": { name: "@riic/endfield-solver" },
  };
  const makePlan = pending => createReleasePlan({ head: updated, before: original, branch: "develop",
    baselines: { arknights: deployed, endfield: deployed },
    diff: base => base === deployed ? [...pending, catalogPath] : [catalogPath],
    snapshot: () => ({ manifests }),
  });
  assert.equal(isDataOnlyRelease(await makePlan([])), true);
  for (const file of ["apps/endfield/src/router.tsx", "apps/arknights/src/App.tsx", "packages/endfield-solver/data/ship-data.json", "apps/arknights/src/generated/mastery-data.json"]) {
    assert.equal(isDataOnlyRelease(await makePlan([file])), false, file);
  }
});

test("display and solver resolve immutable source pins independently", async () => {
  const json = async relative => JSON.parse(await readFile(new URL(relative, import.meta.url), "utf8"));
  const display = (await json("./sources.json")).data;
  const solver = (await json("../endfield-solver/data/ship-data.json")).meta.operatorUpdates;
  for (const pin of [display, solver, { ...display, revision: updated }]) {
    const source = pinnedEndfieldSource(pin);
    assert.equal(source.revision, pin.revision);
    assert.equal(source.cacheKey, pin.revision);
    assert.ok(source.tableCfgUrl.endsWith(`/${pin.revision}/TableCfg`));
  }
  assert.throws(() => githubEndfieldSource("main"), /immutable Git commit/);
  const alternate = "https://github.com/nagiyume/akedatabase";
  assert.equal(pinnedEndfieldSource({ repository: alternate, revision: "1.7.2@12153128-4" }).repository, alternate);
  assert.throws(() => pinnedEndfieldSource({ repository: alternate, revision: "latest" }), /Unreviewed AKEData/);
});

test("a pinned Endfield source rejects missing input hashes before reading the cache", async () => {
  for (const revision of [original, updated]) {
    const source = githubEndfieldSource(revision);
    const pin = { ...source, inputs: {} };
    await assert.rejects(loadEndfieldTables(["CharacterTable"], { offline: true, pin }), /missing a valid SHA-256 checksum/);
  }
});
