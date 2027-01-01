import assert from "node:assert/strict";
import test from "node:test";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { defaultMcpApiPolicy } from "../../mcp-policy.ts";
import {
  authenticateMcpApiKey,
  extractBearerToken,
  generateRawMcpApiKey,
  hasDuplicateActiveApiKeyName,
  hashMcpApiKey,
  invalidateMcpApiKeyCache,
  isValidMcpApiKeyFormat,
  MCP_API_KEY_PREFIX,
  MCP_MAX_KEY_HISTORY_PER_USER,
  parseApiKeyExpiresAt,
  resetMcpApiKeyAuthState,
  resolveWebsiteMcpKeyAccessState,
  selectPrunableApiKeyIds,
  validateApiKeyName,
  verifyMcpApiKeyHash,
  type DbApiKeyAuthRecord,
} from "./api-keys.ts";
import { resetMcpDbGateState } from "./db-gate.ts";
import { resetMcpRateLimitState } from "./rate-limit.ts";
import { getMcpWalletReadOnly } from "./wallet-read.ts";

test("generateRawMcpApiKey produces prefixed 256-bit keys with verifiable SHA-256 hash", () => {
  const first = generateRawMcpApiKey();
  const second = generateRawMcpApiKey();
  assert.notEqual(first.rawKey, second.rawKey);
  assert.equal(first.rawKey.startsWith(MCP_API_KEY_PREFIX), true);
  assert.equal(isValidMcpApiKeyFormat(first.rawKey), true);
  assert.equal(first.keyPrefix, first.rawKey.slice(0, MCP_API_KEY_PREFIX.length + 8));
  assert.equal(first.keyHash, hashMcpApiKey(first.rawKey));
  assert.equal(verifyMcpApiKeyHash(first.rawKey, first.keyHash), true);
  assert.equal(verifyMcpApiKeyHash(second.rawKey, first.keyHash), false);
  assert.equal(verifyMcpApiKeyHash("invalid_key", first.keyHash), false);
});

test("extractBearerToken parses Authorization Bearer headers cleanly", () => {
  const key = generateRawMcpApiKey().rawKey;
  assert.equal(extractBearerToken(new Headers({ Authorization: `Bearer ${key}` })), key);
  assert.equal(extractBearerToken(new Headers({ authorization: `bearer ${key}` })), key);
  assert.equal(extractBearerToken(new Headers({ Authorization: `Basic ${key}` })), null);
  assert.equal(extractBearerToken(new Headers()), null);
});

test("validateApiKeyName and parseApiKeyExpiresAt enforce bounds", () => {
  assert.equal(validateApiKeyName("  Claude Desktop  "), "Claude Desktop");
  assert.throws(() => validateApiKeyName("   "));
  assert.throws(() => validateApiKeyName("x".repeat(65)));

  const now = new Date("2026-12-31T00:00:00.000Z");
  assert.equal(parseApiKeyExpiresAt(undefined, now), null);
  assert.equal(parseApiKeyExpiresAt(null, now), null);
  assert.equal(parseApiKeyExpiresAt(30, now)?.toISOString(), "2027-01-30T00:00:00.000Z");
  assert.throws(() => parseApiKeyExpiresAt(0, now));
  assert.throws(() => parseApiKeyExpiresAt(366, now));
  assert.throws(() => parseApiKeyExpiresAt(1.5, now));
});

test("hasDuplicateActiveApiKeyName rejects duplicate active names case-insensitively but allows reusing revoked or expired names", () => {
  const now = new Date("2027-01-01T12:00:00.000Z").getTime();
  const existing = [
    { name: "Claude Desktop", status: "active", expiresAt: null },
    { name: "Old Revoked", status: "revoked", expiresAt: null },
    { name: "Old Expired", status: "active", expiresAt: new Date("2027-01-01T11:59:59.000Z") },
    { name: "Future Key", status: "active", expiresAt: new Date("2027-02-01T00:00:00.000Z") },
  ];
  assert.equal(hasDuplicateActiveApiKeyName(existing, "Claude Desktop", now), true);
  assert.equal(hasDuplicateActiveApiKeyName(existing, "  claude desktop  ", now), true);
  assert.equal(hasDuplicateActiveApiKeyName(existing, "FUTURE KEY", now), true);
  assert.equal(hasDuplicateActiveApiKeyName(existing, "Old Revoked", now), false);
  assert.equal(hasDuplicateActiveApiKeyName(existing, "Old Expired", now), false);
  assert.equal(hasDuplicateActiveApiKeyName(existing, "Cursor", now), false);
});

test("selectPrunableApiKeyIds caps per-user history at 50 while never pruning active keys", () => {
  assert.equal(MCP_MAX_KEY_HISTORY_PER_USER, 50);

  const base = Date.parse("2027-01-01T00:00:00.000Z");
  const underLimit = Array.from({ length: 50 }, (_, index) => ({
    id: `rev-${String(index).padStart(2, "0")}`,
    status: "revoked",
    createdAt: new Date(base + index * 1000),
  }));
  assert.deepEqual(selectPrunableApiKeyIds(underLimit), []);

  // 3 very old active keys + 55 newer revoked keys => total 58 => keep all 3 active + newest 47 revoked, prune oldest 8 revoked
  const oldActive = [0, 1, 2].map((index) => ({
    id: `act-${index}`,
    status: "active",
    createdAt: new Date(base - (100 - index) * 1000),
  }));
  const newerRevoked = Array.from({ length: 55 }, (_, index) => ({
    id: `rev-${String(index).padStart(2, "0")}`,
    status: "revoked",
    createdAt: new Date(base + (index + 1) * 1000),
    revokedAt: new Date(base + (index + 1) * 1000 + 500),
  }));
  const pruned = selectPrunableApiKeyIds([...oldActive, ...newerRevoked]);
  assert.equal(pruned.length, 8);
  assert.deepEqual(
    pruned.sort(),
    ["rev-00", "rev-01", "rev-02", "rev-03", "rev-04", "rev-05", "rev-06", "rev-07"],
  );
  assert.equal(pruned.some((id) => id.startsWith("act-")), false);
});

test("resolveWebsiteMcpKeyAccessState enforces disabled, admin, public, and emailVerified rules", () => {
  const wallet = { paidPoints: 12, monthlyPoints: 3, monthlyExpiresAt: null, totalPoints: 15, reservedPoints: 0 };

  const disabledPolicy = defaultMcpApiPolicy({ MCP_API_ACCESS_MODE: "disabled" });
  const disabledAdmin = resolveWebsiteMcpKeyAccessState({
    policy: disabledPolicy,
    signedIn: true,
    active: true,
    emailVerified: true,
    isAdmin: true,
    wallet,
  });
  assert.equal(disabledAdmin.visible, false);
  assert.equal(disabledAdmin.canManage, false);
  assert.equal(disabledAdmin.wallet, null);
  assert.equal(disabledAdmin.tools.length, 0);

  const adminPolicy = defaultMcpApiPolicy({ MCP_API_ACCESS_MODE: "admin" });
  const adminAsUser = resolveWebsiteMcpKeyAccessState({
    policy: adminPolicy,
    signedIn: true,
    active: true,
    emailVerified: true,
    isAdmin: false,
    wallet,
  });
  assert.equal(adminAsUser.visible, false);
  assert.equal(adminAsUser.canManage, false);

  const adminAsAdmin = resolveWebsiteMcpKeyAccessState({
    policy: adminPolicy,
    signedIn: true,
    active: true,
    emailVerified: true,
    isAdmin: true,
    wallet,
  });
  assert.equal(adminAsAdmin.visible, true);
  assert.equal(adminAsAdmin.emailVerified, true);
  assert.equal(adminAsAdmin.canManage, true);
  assert.equal(adminAsAdmin.wallet?.totalPoints, 15);
  assert.equal(adminAsAdmin.tools.length, 11);

  const publicPolicy = defaultMcpApiPolicy({ MCP_API_ACCESS_MODE: "public" });
  publicPolicy.tools.solve_schedule.enabled = false;
  const publicGuest = resolveWebsiteMcpKeyAccessState({
    policy: publicPolicy,
    signedIn: false,
    active: false,
    emailVerified: false,
    isAdmin: false,
    wallet: null,
  });
  assert.equal(publicGuest.visible, true);
  assert.equal(publicGuest.canManage, false);
  assert.equal(publicGuest.tools.length, 10);

  const publicUnverified = resolveWebsiteMcpKeyAccessState({
    policy: publicPolicy,
    signedIn: true,
    active: true,
    emailVerified: false,
    isAdmin: false,
    wallet,
  });
  assert.equal(publicUnverified.visible, true);
  assert.equal(publicUnverified.emailVerified, false);
  assert.equal(publicUnverified.canManage, false);
  assert.equal(publicUnverified.wallet, null);

  const publicBanned = resolveWebsiteMcpKeyAccessState({
    policy: publicPolicy,
    signedIn: true,
    active: false,
    emailVerified: true,
    isAdmin: false,
    wallet,
  });
  assert.equal(publicBanned.visible, false);
  assert.equal(publicBanned.canManage, false);

  const publicActive = resolveWebsiteMcpKeyAccessState({
    policy: publicPolicy,
    signedIn: true,
    active: true,
    emailVerified: true,
    isAdmin: false,
    wallet,
  });
  assert.equal(publicActive.visible, true);
  assert.equal(publicActive.emailVerified, true);
  assert.equal(publicActive.canManage, true);
  assert.equal(publicActive.wallet?.totalPoints, 15);
});

test("N1 regression: authenticateMcpApiKey coalesces simultaneous requests yet reflects ban, demotion, deletion, and revocation immediately", async () => {
  resetMcpApiKeyAuthState();
  resetMcpDbGateState();
  resetMcpRateLimitState();

  const generated = generateRawMcpApiKey();
  let dbCalls = 0;
  let status: "active" | "revoked" = "active";
  let banned = false;
  let role: "admin" | "user" = "admin";
  let deleted = false;
  let accessMode: "public" | "admin" = "public";

  const makeRecord = (): DbApiKeyAuthRecord | null => (deleted ? null : {
    keyId: "11111111-1111-4111-8111-111111111111",
    userId: "user-n1-test",
    name: "Primary",
    keyPrefix: generated.keyPrefix,
    keyHash: generated.keyHash,
    scopes: ["tools:invoke"],
    status,
    expiresAt: null,
    role,
    banned,
    emailVerified: true,
    accountCreatedAt: new Date("2026-01-01T00:00:00.000Z"),
  });

  const deps = {
    getPolicy: async () => ({
      policy: defaultMcpApiPolicy({ MCP_API_ACCESS_MODE: accessMode }),
      source: "database" as const,
      updatedAt: null,
    }),
    lookupByHash: async () => {
      dbCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return makeRecord();
    },
    loadActivePrefixes: async () => [generated.keyPrefix],
    resolveVerifiedIp: () => null,
    touchLastUsed: () => undefined,
  };

  const makeReq = () => new Headers({ Authorization: `Bearer ${generated.rawKey}` });

  // 10 simultaneous calls for the same key coalesce into 1 single DB lookup (single-flight).
  const callers = await Promise.all(
    Array.from({ length: 10 }, () => authenticateMcpApiKey(makeReq(), "tools:invoke", deps)),
  );
  assert.equal(callers.length, 10);
  assert.equal(dbCalls, 1);

  // N1a: Admin ban takes effect immediately with 0ms delay (no stale positive cache).
  banned = true;
  await assert.rejects(
    () => authenticateMcpApiKey(makeReq(), "tools:invoke", deps),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-AUTH-2009" && error.status === 403,
  );
  banned = false;

  // N1b: Role demotion + switch to admin-only mode takes effect immediately.
  role = "user";
  accessMode = "admin";
  await assert.rejects(
    () => authenticateMcpApiKey(makeReq(), "tools:invoke", deps),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-AUTH-2009" && error.status === 403,
  );
  accessMode = "public";

  // N1c: Key revocation takes effect immediately (even without calling invalidateMcpApiKeyCache).
  status = "revoked";
  await assert.rejects(
    () => authenticateMcpApiKey(makeReq(), "tools:invoke", deps),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-AUTH-2008" && error.status === 401,
  );

  // N1d: Account deletion (key row removed) takes effect immediately;
  // invalidateMcpApiKeyCache also clears negative cache so re-creating/re-checking isn't stale.
  invalidateMcpApiKeyCache({ keyHash: generated.keyHash });
  deleted = true;
  await assert.rejects(
    () => authenticateMcpApiKey(makeReq(), "tools:invoke", deps),
    (error: unknown) => error instanceof PublicApiError && error.code === "AIC-AUTH-2008" && error.status === 401,
  );
});

test("N2 regression: active-prefix two-lane auth stops direct fake-key floods without starving 20 cold valid users", async () => {
  resetMcpApiKeyAuthState();
  resetMcpDbGateState();
  resetMcpRateLimitState();
  const prevRateFlag = process.env.BETA_RATE_LIMIT_ENABLED;
  process.env.BETA_RATE_LIMIT_ENABLED = "1";

  try {
    const publicPolicy = async () => ({
      policy: defaultMcpApiPolicy({ MCP_API_ACCESS_MODE: "public" }),
      source: "database" as const,
      updatedAt: null,
    });

    // 1. Negative cache stops repeated probes of the same fake key after 1 DB lookup.
    const sameFake = generateRawMcpApiKey().rawKey;
    let sameFakeLookups = 0;
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(
        () => authenticateMcpApiKey(new Headers({ Authorization: `Bearer ${sameFake}` }), "tools:invoke", {
          getPolicy: publicPolicy,
          lookupByHash: async () => { sameFakeLookups += 1; return null; },
          resolveVerifiedIp: () => null,
        }),
        (error: unknown) => error instanceof PublicApiError && error.status === 401,
      );
    }
    assert.equal(sameFakeLookups, 1);

    // 2. Per-IP failed auth rate limit blocks distinct random fake keys BEFORE hitting DB.
    let ipFloodLookups = 0;
    for (let i = 0; i < 3; i += 1) {
      const fake = generateRawMcpApiKey().rawKey;
      await assert.rejects(
        () => authenticateMcpApiKey(new Headers({ Authorization: `Bearer ${fake}` }), "tools:invoke", {
          getPolicy: publicPolicy,
          lookupByHash: async () => { ipFloodLookups += 1; return null; },
          resolveVerifiedIp: () => "203.0.113.77",
          authFailLimitPerMin: 3,
        }),
        (error: unknown) => error instanceof PublicApiError && error.status === 401,
      );
    }
    assert.equal(ipFloodLookups, 3);
    const fourthFake = generateRawMcpApiKey().rawKey;
    await assert.rejects(
      () => authenticateMcpApiKey(new Headers({ Authorization: `Bearer ${fourthFake}` }), "tools:invoke", {
        getPolicy: publicPolicy,
        lookupByHash: async () => { ipFloodLookups += 1; return null; },
        resolveVerifiedIp: () => "203.0.113.77",
        authFailLimitPerMin: 3,
      }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && error.status === 429,
    );
    assert.equal(ipFloodLookups, 3);

    // 3. Direct 50-concurrency random fake-key flood vs 20 cold valid users (N2 Scenario B2):
    //    Active-prefix fast lane guarantees 20/20 cold valid users succeed while fake probes stay capped.
    resetMcpApiKeyAuthState();
    resetMcpDbGateState();
    resetMcpRateLimitState();

    const realUsers = Array.from({ length: 20 }, (_, i) => {
      const generated = generateRawMcpApiKey();
      const record: DbApiKeyAuthRecord = {
        keyId: `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`,
        userId: `cold-valid-user-${i}`,
        name: `Key-${i}`,
        keyPrefix: generated.keyPrefix,
        keyHash: generated.keyHash,
        scopes: ["tools:invoke"],
        status: "active",
        expiresAt: null,
        role: "user",
        banned: false,
        emailVerified: true,
        accountCreatedAt: new Date("2026-01-01T00:00:00.000Z"),
      };
      return { rawKey: generated.rawKey, keyHash: generated.keyHash, keyPrefix: generated.keyPrefix, record };
    });
    const byHash = new Map(realUsers.map((u) => [u.keyHash, u.record]));
    const activePrefixes = realUsers.map((u) => u.keyPrefix);
    const randomFakes = Array.from({ length: 50 }, () => generateRawMcpApiKey().rawKey);

    let fakeDbHits = 0;
    let unknownActive = 0;
    let peakUnknownActive = 0;

    const sharedDeps = {
      getPolicy: publicPolicy,
      loadActivePrefixes: async () => activePrefixes,
      resolveVerifiedIp: () => null,
      touchLastUsed: () => undefined,
      unknownPrefixProbesPerSec: 5,
      useDbBudget: true,
      lookupByHash: async (digest: string) => {
        const hit = byHash.get(digest) ?? null;
        if (!hit) {
          fakeDbHits += 1;
          unknownActive += 1;
          peakUnknownActive = Math.max(peakUnknownActive, unknownActive);
          await new Promise((r) => setTimeout(r, 20));
          unknownActive -= 1;
          return null;
        }
        await new Promise((r) => setTimeout(r, 2));
        return hit;
      },
    };

    // Launch 50 direct random fake keys AND 20 cold valid users simultaneously.
    const fakeTasks = randomFakes.map((key) =>
      authenticateMcpApiKey(new Headers({ Authorization: `Bearer ${key}` }), "tools:invoke", sharedDeps)
        .then(() => 200, (err: unknown) => (err instanceof PublicApiError ? err.status : 500)),
    );
    const validTasks = realUsers.map((u) =>
      authenticateMcpApiKey(new Headers({ Authorization: `Bearer ${u.rawKey}` }), "tools:invoke", sharedDeps)
        .then((caller) => ({ ok: true as const, userId: caller.userId }), (err: unknown) => ({ ok: false as const, err })),
    );

    const [fakeStatuses, validResults] = await Promise.all([Promise.all(fakeTasks), Promise.all(validTasks)]);
    // Every single one of the 20 cold valid accounts succeeded!
    assert.equal(validResults.filter((r) => r.ok).length, 20);
    // Fake unknown-prefix DB concurrency never exceeded 1 and almost all were shed without hitting DB!
    assert.equal(peakUnknownActive <= 1, true);
    assert.equal(fakeDbHits <= 5, true);
    assert.equal(fakeStatuses.filter((s) => s === 429).length >= 45, true);
  } finally {
    if (prevRateFlag === undefined) delete process.env.BETA_RATE_LIMIT_ENABLED;
    else process.env.BETA_RATE_LIMIT_ENABLED = prevRateFlag;
  }
});

test("H2 regression: getMcpWalletReadOnly avoids transactional FOR UPDATE unless missing or monthly expired", async () => {
  const now = Date.parse("2027-01-01T12:00:00.000Z");
  let fallbackCalls = 0;

  // Active monthly + held points -> pure lock-free read.
  const activeWallet = await getMcpWalletReadOnly("u1", {
    nowMs: () => now,
    selectWalletRow: async () => ({
      paidPoints: 10,
      monthlyPoints: 5,
      monthlyExpiresAt: new Date("2027-02-01T00:00:00.000Z"),
      heldPaidPoints: 1.5,
      heldMonthlyPoints: 0.5,
    }),
    fallbackTransactionalGetWallet: async () => {
      fallbackCalls += 1;
      throw new Error("should not fall back");
    },
  });
  assert.equal(fallbackCalls, 0);
  assert.equal(activeWallet.paidPoints, 10);
  assert.equal(activeWallet.monthlyPoints, 5);
  assert.equal(activeWallet.totalPoints, 13);
  assert.equal(activeWallet.reservedPoints, 2);

  // Expired unheld monthly balance -> falls back to transactional getWallet to settle expiry ledger.
  const expiredWallet = await getMcpWalletReadOnly("u2", {
    nowMs: () => now,
    selectWalletRow: async () => ({
      paidPoints: 4,
      monthlyPoints: 3,
      monthlyExpiresAt: new Date("2027-01-01T11:59:59.000Z"),
      heldPaidPoints: 0,
      heldMonthlyPoints: 0,
    }),
    fallbackTransactionalGetWallet: async () => {
      fallbackCalls += 1;
      return { paidPoints: 4, monthlyPoints: 0, monthlyExpiresAt: null, totalPoints: 4, reservedPoints: 0 };
    },
  });
  assert.equal(fallbackCalls, 1);
  assert.equal(expiredWallet.totalPoints, 4);

  // Missing row -> falls back to transactional getWallet to initialize wallet row.
  const newWallet = await getMcpWalletReadOnly("u3", {
    nowMs: () => now,
    selectWalletRow: async () => null,
    fallbackTransactionalGetWallet: async () => {
      fallbackCalls += 1;
      return { paidPoints: 0, monthlyPoints: 0, monthlyExpiresAt: null, totalPoints: 0, reservedPoints: 0 };
    },
  });
  assert.equal(fallbackCalls, 2);
  assert.equal(newWallet.totalPoints, 0);
});

test("R3-1 regression: known-prefix + random-suffix flood is capped per prefix and degraded without starving 20 unrelated valid users", async () => {
  resetMcpApiKeyAuthState();
  resetMcpDbGateState();
  resetMcpRateLimitState();
  const prevRateFlag = process.env.BETA_RATE_LIMIT_ENABLED;
  process.env.BETA_RATE_LIMIT_ENABLED = "1";

  try {
    const publicPolicy = async () => ({
      policy: defaultMcpApiPolicy({ MCP_API_ACCESS_MODE: "public" }),
      source: "database" as const,
      updatedAt: null,
    });

    const attackerKey = generateRawMcpApiKey();
    const attackerPrefix = attackerKey.keyPrefix;
    const unrelatedUsers = Array.from({ length: 20 }, (_, i) => {
      const gen = generateRawMcpApiKey();
      const record: DbApiKeyAuthRecord = {
        keyId: `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`,
        userId: `r3-valid-user-${i}`,
        name: `Key-${i}`,
        keyPrefix: gen.keyPrefix,
        keyHash: gen.keyHash,
        scopes: ["tools:invoke"],
        status: "active",
        expiresAt: null,
        role: "user",
        banned: false,
        emailVerified: true,
        accountCreatedAt: new Date("2026-01-01T00:00:00.000Z"),
      };
      return { rawKey: gen.rawKey, keyHash: gen.keyHash, keyPrefix: gen.keyPrefix, record };
    });

    const byHash = new Map(unrelatedUsers.map((u) => [u.keyHash, u.record]));
    const activePrefixes = [attackerPrefix, ...unrelatedUsers.map((u) => u.keyPrefix)];

    // Generate 50 distinct fake keys sharing the attacker's OWN known active prefix + random 56-hex suffixes.
    const randomSuffixFakes = Array.from({ length: 50 }, (_, i) => {
      const suffix = `${i.toString(16).padStart(8, "0")}${"f".repeat(48)}`;
      return `${attackerPrefix}${suffix}`;
    });

    let activeAttackerLookups = 0;
    let peakAttackerLookups = 0;
    let totalAttackerDbHits = 0;

    const deps = {
      getPolicy: publicPolicy,
      loadActivePrefixes: async () => activePrefixes,
      resolveVerifiedIp: () => null,
      touchLastUsed: () => undefined,
      authFailPrefixLimitPerMin: 4,
      degradedPrefixProbesPerSec: 1,
      useDbBudget: true,
      lookupByHash: async (digest: string) => {
        const hit = byHash.get(digest) ?? null;
        if (!hit) {
          totalAttackerDbHits += 1;
          activeAttackerLookups += 1;
          peakAttackerLookups = Math.max(peakAttackerLookups, activeAttackerLookups);
          await new Promise((r) => setTimeout(r, 15));
          activeAttackerLookups -= 1;
          return null;
        }
        await new Promise((r) => setTimeout(r, 2));
        return hit;
      },
    };

    // Wave 1: 50 concurrent known-prefix random-suffix probes vs 20 unrelated valid users.
    const attackTasks = randomSuffixFakes.map((key) =>
      authenticateMcpApiKey(new Headers({ Authorization: `Bearer ${key}` }), "tools:invoke", deps)
        .then(() => 200, (err: unknown) => (err instanceof PublicApiError ? err.status : 500)),
    );
    const validTasks = unrelatedUsers.map((u) =>
      authenticateMcpApiKey(new Headers({ Authorization: `Bearer ${u.rawKey}` }), "tools:invoke", deps)
        .then((caller) => ({ ok: true as const, userId: caller.userId }), (err: unknown) => ({ ok: false as const, err })),
    );

    const [attackStatuses, validResults] = await Promise.all([Promise.all(attackTasks), Promise.all(validTasks)]);
    // 20/20 unrelated valid users succeed (ZERO starvation from attacker's known-prefix flood)!
    assert.equal(validResults.filter((r) => r.ok).length, 20);
    // Distinct in-flight lookups for attacker's prefix never exceeded 2!
    assert.equal(peakAttackerLookups <= 2, true);
    assert.equal(attackStatuses.filter((s) => s === 429).length >= 45, true);

    // Trigger prefix degradation (>= 4 misses total) and verify attacker's prefix is throttled to 1/sec.
    for (let i = 0; i < 4; i += 1) {
      const probe = `${attackerPrefix}${`aa${i}`.padEnd(56, "0")}`;
      await assert.rejects(() => authenticateMcpApiKey(new Headers({ Authorization: `Bearer ${probe}` }), "tools:invoke", deps));
    }
    const hitsBeforeDegradedBurst = totalAttackerDbHits;
    const degradedBurst = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        authenticateMcpApiKey(
          new Headers({ Authorization: `Bearer ${attackerPrefix}${`bb${i}`.padEnd(56, "1")}` }),
          "tools:invoke",
          deps,
        ).then(() => 200, (err: unknown) => (err instanceof PublicApiError ? err.status : 500)),
      ),
    );
    assert.equal(totalAttackerDbHits - hitsBeforeDegradedBurst <= 1, true);
    assert.equal(degradedBurst.filter((s) => s === 429).length >= 9, true);
  } finally {
    if (prevRateFlag === undefined) delete process.env.BETA_RATE_LIMIT_ENABLED;
    else process.env.BETA_RATE_LIMIT_ENABLED = prevRateFlag;
  }
});
