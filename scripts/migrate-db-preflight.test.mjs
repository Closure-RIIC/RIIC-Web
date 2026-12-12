import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { readMigrationFiles } from "drizzle-orm/migrator";

import {
  MigrationLedgerPreflightError,
  assertMigrationLedgerPreflight,
  computeDrizzleMigrationHash,
  loadJournalMigrations,
  validateMigrationLedgerPreflight,
} from "./migrate-db.mts";

const sampleJournal = [
  { idx: 0, tag: "0000_auth_initial", when: 1786943018286, hash: computeDrizzleMigrationHash("CREATE TABLE a (id int);") },
  { idx: 1, tag: "0031_referral_reward_rules", when: 1795198759913, hash: computeDrizzleMigrationHash("CREATE TABLE b (id int);") },
  { idx: 2, tag: "0032_agent_model_selection_and_settings", when: 1795278201557, hash: computeDrizzleMigrationHash("CREATE TABLE c (id int);") },
  { idx: 3, tag: "0032_lean_siren", when: 1796252864858, hash: computeDrizzleMigrationHash("CREATE TABLE d (id int);") },
];

test("1. normal forward append passes preflight", () => {
  const applied = sampleJournal.slice(0, 2).map((entry, idx) => ({
    id: idx + 1,
    hash: entry.hash,
    created_at: entry.when,
  }));
  const result = assertMigrationLedgerPreflight(sampleJournal, applied);
  assert.equal(result.ok, true);
  assert.equal(result.appliedCount, 2);
  assert.equal(result.maxAppliedCreatedAt, 1795198759913);
  assert.deepEqual(result.pendingTags, [
    "0032_agent_model_selection_and_settings",
    "0032_lean_siren",
  ]);
});

test("2. timestamp inversion causing silent skip (0032 develop vs integrate collision) is blocked fail-closed", () => {
  // DB already applied 0000, 0031, and integrate's newer 0032_lean_siren (1796252864858),
  // while develop's earlier 0032_agent_model_selection_and_settings (1795278201557) was NOT applied.
  const applied = [sampleJournal[0], sampleJournal[1], sampleJournal[3]].map((entry, idx) => ({
    id: idx + 1,
    hash: entry.hash,
    created_at: entry.when,
  }));
  const result = validateMigrationLedgerPreflight(sampleJournal, applied);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((message) =>
      message.includes("Silent-skip divergence detected")
      && message.includes("0032_agent_model_selection_and_settings")
      && message.includes("1795278201557")
      && message.includes("1796252864858"),
    ),
    `Unexpected errors: ${JSON.stringify(result.errors)}`,
  );
  assert.throws(
    () => assertMigrationLedgerPreflight(sampleJournal, applied),
    MigrationLedgerPreflightError,
  );
});

test("3. unknown orphan hash in database ledger is blocked fail-closed", () => {
  const orphanHash = computeDrizzleMigrationHash("ALTER TABLE orphan ADD COLUMN x int;");
  const applied = [
    { id: 1, hash: sampleJournal[0].hash, created_at: sampleJournal[0].when },
    { id: 2, hash: orphanHash, created_at: 1795200000000 },
  ];
  const result = validateMigrationLedgerPreflight(sampleJournal, applied);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((message) =>
      message.includes("Orphan migration drift") && message.includes(orphanHash),
    ),
    `Unexpected errors: ${JSON.stringify(result.errors)}`,
  );
  assert.throws(
    () => assertMigrationLedgerPreflight(sampleJournal, applied),
    MigrationLedgerPreflightError,
  );
});

test("4. brand-new empty database passes preflight", () => {
  const result = assertMigrationLedgerPreflight(sampleJournal, []);
  assert.equal(result.ok, true);
  assert.equal(result.appliedCount, 0);
  assert.equal(result.maxAppliedCreatedAt, null);
  assert.equal(result.pendingTags.length, sampleJournal.length);
});

test("5. loadJournalMigrations matches drizzle-orm readMigrationFiles sha256 algorithm on committed drizzle/", () => {
  const folder = path.join(process.cwd(), "drizzle");
  const loaded = loadJournalMigrations(folder);
  const drizzleLoaded = readMigrationFiles({ migrationsFolder: folder });
  assert.equal(loaded.length, drizzleLoaded.length);
  assert.ok(loaded.length >= 33);
  for (let i = 0; i < loaded.length; i += 1) {
    assert.equal(loaded[i].hash, drizzleLoaded[i].hash, `hash mismatch at ${loaded[i].tag}`);
    assert.equal(loaded[i].when, drizzleLoaded[i].folderMillis, `when mismatch at ${loaded[i].tag}`);
  }
});

test("6. internal journal timestamp inversion (100, 300, 200) is blocked on both empty DB and partially applied DB", () => {
  const invertedJournal = [
    { idx: 0, tag: "0001_first", when: 100, hash: computeDrizzleMigrationHash("CREATE TABLE t1 (id int);") },
    { idx: 1, tag: "0002_newer", when: 300, hash: computeDrizzleMigrationHash("CREATE TABLE t2 (id int);") },
    { idx: 2, tag: "0003_older", when: 200, hash: computeDrizzleMigrationHash("CREATE TABLE t3 (id int);") },
  ];

  // Empty database must still fail-closed because Drizzle will silently skip 0003_older after applying 0002_newer.
  const emptyCheck = validateMigrationLedgerPreflight(invertedJournal, []);
  assert.equal(emptyCheck.ok, false);
  assert.ok(
    emptyCheck.errors.some((message) =>
      message.includes("Journal timestamp inversion detected")
      && message.includes("0003_older")
      && message.includes("200")
      && message.includes("300"),
    ),
    `Unexpected errors: ${JSON.stringify(emptyCheck.errors)}`,
  );
  assert.throws(
    () => assertMigrationLedgerPreflight(invertedJournal, []),
    MigrationLedgerPreflightError,
  );

  // Database that already applied 100 must also fail-closed.
  const partialApplied = [{ id: 1, hash: invertedJournal[0].hash, created_at: 100 }];
  const partialCheck = validateMigrationLedgerPreflight(invertedJournal, partialApplied);
  assert.equal(partialCheck.ok, false);
  assert.ok(
    partialCheck.errors.some((message) => message.includes("Journal timestamp inversion detected")),
    `Unexpected errors: ${JSON.stringify(partialCheck.errors)}`,
  );
  assert.throws(
    () => assertMigrationLedgerPreflight(invertedJournal, partialApplied),
    MigrationLedgerPreflightError,
  );
});

test("7. identical SQL hash at strictly increasing timestamps is tracked by (created_at, hash) tuple without false rejection", () => {
  const repeatedSqlHash = computeDrizzleMigrationHash("SELECT 1;");
  const journal = [
    { idx: 0, tag: "0001_noop_a", when: 1000, hash: repeatedSqlHash },
    { idx: 1, tag: "0002_noop_b", when: 2000, hash: repeatedSqlHash },
  ];

  const onEmpty = assertMigrationLedgerPreflight(journal, []);
  assert.equal(onEmpty.ok, true);
  assert.deepEqual(onEmpty.pendingTags, ["0001_noop_a", "0002_noop_b"]);

  const afterFirst = assertMigrationLedgerPreflight(journal, [
    { id: 1, hash: repeatedSqlHash, created_at: 1000 },
  ]);
  assert.equal(afterFirst.ok, true);
  assert.equal(afterFirst.appliedCount, 1);
  assert.deepEqual(afterFirst.pendingTags, ["0002_noop_b"]);

  const afterBoth = assertMigrationLedgerPreflight(journal, [
    { id: 1, hash: repeatedSqlHash, created_at: 1000 },
    { id: 2, hash: repeatedSqlHash, created_at: 2000 },
  ]);
  assert.equal(afterBoth.ok, true);
  assert.deepEqual(afterBoth.pendingTags, []);
});
