import assert from "node:assert/strict";
import test from "node:test";

import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import { encodeRotationKey } from "../../arknights-domain/src/rotation-settings.ts";
import { PUBLIC_PLAN_PROJECTION_VERSION, stablePlanCacheHmac, type StablePlanCacheKeyInput } from "./plan-cache-key.ts";
import { createPlanCacheKey, doesSolverMatchCacheLease } from "./plan-cache.ts";
import { normalizeSolverOperbox } from "./plan-solver-input.ts";

const key = Buffer.alloc(32, 3);
const layout = {
  template: "243",
  drone_cap: 0,
  scenario: {},
  rooms: [{ id: "room_1", kind: "control_center", level: 5 }],
} as BaseBlueprint;
const operbox = [{ id: "char_1", name: "能天使", own: true, elite: 2, level: 90, potential: 1, rarity: 6 }] as OperBoxEntry[];
const base: StablePlanCacheKeyInput = {
  layout,
  operbox,
  sourceType: "maa",
  sourceName: "box.json",
  rotation: "abc_12_6_6",
  fiammettaEnable: false,
  solverExecutableSha256: "a".repeat(64),
  protocolVersion: 1,
  planSchemaVersion: 3,
};

test("plan cache key is canonical and stable across object key order", () => {
  const reordered = { ...base, layout: { rooms: layout.rooms, scenario: {}, drone_cap: 0, template: "243" } as BaseBlueprint };
  assert.equal(stablePlanCacheHmac(key, base), stablePlanCacheHmac(key, reordered));
  assert.equal(stablePlanCacheHmac(key, base), stablePlanCacheHmac(key, { ...base, publicProjectionVersion: PUBLIC_PLAN_PROJECTION_VERSION }));
});

test("every solver or planning input dimension invalidates the shared cache key", () => {
  const original = stablePlanCacheHmac(key, base);
  const variants: StablePlanCacheKeyInput[] = [
    { ...base, layout: { ...layout, drone_cap: 1 } },
    { ...base, operbox: [{ ...operbox[0], level: 89 }] },
    { ...base, sourceName: "other.json" },
    { ...base, sourceType: "skland" },
    { ...base, rotation: "abc_12_12_12" },
    { ...base, fiammettaEnable: true },
    { ...base, supportCombinationsEnable: true },
    { ...base, dataFingerprint: "data-fp-v2" },
    { ...base, publicProjectionVersion: "v1" },
    { ...base, publicProjectionVersion: "v3" },
    { ...base, solverExecutableSha256: "b".repeat(64) },
    { ...base, protocolVersion: 2 },
    { ...base, planSchemaVersion: 4 },
  ];
  for (const variant of variants) assert.notEqual(stablePlanCacheHmac(key, variant), original);

  const rotationWireSpecs = [
    encodeRotationKey("auto"),
    encodeRotationKey({ topology: "auto", shift_hours: [24, 24] }),
    encodeRotationKey({ topology: "auto", shift_hours: [16, 8] }),
    encodeRotationKey("main_backup_24_24"),
  ] as const;
  assert.deepEqual(rotationWireSpecs, ["auto", "auto_24_24", "auto_16_8", "main_backup_24_24"]);

  const matrixHmacs = new Set<string>();
  for (const wireRotation of rotationWireSpecs) {
    for (const supportCombinationsEnable of [false, true]) {
      for (const dataFingerprint of ["fp-v1", "fp-v2"]) {
        matrixHmacs.add(stablePlanCacheHmac(key, {
          ...base,
          rotation: wireRotation,
          supportCombinationsEnable,
          dataFingerprint,
        }));
      }
    }
  }
  assert.equal(matrixHmacs.size, 16);
});

test("solver-effective input removes unowned, duplicate, and unsupported Amiya variants deterministically", () => {
  const entries = [
    ...operbox,
    { ...operbox[0], id: "duplicate" },
    { ...operbox[0], id: "unowned", name: "银灰", own: false },
    { ...operbox[0], id: "amiya", name: "阿米娅（近卫）" },
  ] as OperBoxEntry[];
  assert.deepEqual(normalizeSolverOperbox(entries), operbox);
});

test("solver operbox projection strips skills/mainSkillLevel and keeps cache key unchanged", () => {
  const withTrainingFields = [
    {
      ...operbox[0],
      mainSkillLevel: 7,
      skills: [{ index: 0, specializeLevel: 3 }, { index: 1, specializeLevel: 2 }],
    },
  ] as unknown as OperBoxEntry[];
  const modifiedTrainingFields = [
    {
      ...operbox[0],
      mainSkillLevel: 4,
      skills: [{ index: 0, specializeLevel: 0 }],
    },
  ] as unknown as OperBoxEntry[];

  const normalized = normalizeSolverOperbox(withTrainingFields);
  assert.deepEqual(normalized, operbox);
  assert.deepEqual(Object.keys(normalized[0]!).sort(), ["elite", "id", "level", "name", "own", "potential", "rarity"]);
  assert.equal("skills" in (normalized[0] as unknown as Record<string, unknown>), false);
  assert.equal("mainSkillLevel" in (normalized[0] as unknown as Record<string, unknown>), false);

  assert.equal(
    stablePlanCacheHmac(key, { ...base, operbox: normalizeSolverOperbox(withTrainingFields) }),
    stablePlanCacheHmac(key, { ...base, operbox: normalizeSolverOperbox(modifiedTrainingFields) }),
  );
  assert.equal(
    stablePlanCacheHmac(key, { ...base, operbox: normalizeSolverOperbox(withTrainingFields) }),
    stablePlanCacheHmac(key, base),
  );
});

test("doesSolverMatchCacheLease and createPlanCacheKey reject partial or inconsistent solver identities safely", () => {
  const prevEnabled = process.env.PLAN_CACHE_ENABLED;
  const prevDbEnabled = process.env.BETA_BUSINESS_DB_ENABLED;
  const prevKey = process.env.PLAN_CACHE_HMAC_KEY;
  process.env.PLAN_CACHE_ENABLED = "1";
  process.env.BETA_BUSINESS_DB_ENABLED = "1";
  process.env.PLAN_CACHE_HMAC_KEY = "test-plan-cache-hmac-key-at-least-32-bytes";
  try {
    const validSolver = {
      solver_executable_sha256: "a".repeat(64),
      protocol_version: 2,
      plan_schema_version: 100,
      data_fingerprint: "fp-1",
      observed_at: "2026-12-04T00:00:00.000Z",
    };
    const partialLease = {
      expectedSolver: {
        solverExecutableSha256: "a".repeat(64),
        protocolVersion: 2,
        planSchemaVersion: 100,
        dataFingerprint: undefined as unknown as string,
      },
    };
    assert.equal(doesSolverMatchCacheLease(partialLease, validSolver), false);
    assert.equal(doesSolverMatchCacheLease({ expectedSolver: { ...partialLease.expectedSolver, dataFingerprint: "" } }, validSolver), false);
    assert.equal(doesSolverMatchCacheLease({ expectedSolver: { ...partialLease.expectedSolver, dataFingerprint: "fp-1" } }, validSolver), true);

    const cacheInput = {
      layout,
      operbox,
      sourceType: "maa" as const,
      sourceName: "box.json",
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      solver: validSolver,
    };
    assert.equal(createPlanCacheKey({
      ...cacheInput,
      dataFingerprint: "fp-mismatch",
    }), null);
    assert.ok(createPlanCacheKey({
      ...cacheInput,
      dataFingerprint: "fp-1",
    }));
    const autoKey = createPlanCacheKey({ ...cacheInput, rotation: "auto" });
    assert.ok(autoKey);
    assert.equal(createPlanCacheKey({ ...cacheInput, rotation: "auto_24_24" }), autoKey);
    assert.notEqual(createPlanCacheKey({ ...cacheInput, rotation: "auto_16_8" }), autoKey);
  } finally {
    if (prevEnabled === undefined) delete process.env.PLAN_CACHE_ENABLED;
    else process.env.PLAN_CACHE_ENABLED = prevEnabled;
    if (prevDbEnabled === undefined) delete process.env.BETA_BUSINESS_DB_ENABLED;
    else process.env.BETA_BUSINESS_DB_ENABLED = prevDbEnabled;
    if (prevKey === undefined) delete process.env.PLAN_CACHE_HMAC_KEY;
    else process.env.PLAN_CACHE_HMAC_KEY = prevKey;
  }
});
