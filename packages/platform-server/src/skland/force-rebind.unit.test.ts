import assert from "node:assert/strict";
import test from "node:test";

import { apiProblem, parseSklandBindingConflictDetails } from "@riic/contracts/api";
import { RecentSklandOAuth } from "./recent-oauth.ts";
import {
  createSklandStoredAccount,
  sealOwnedSklandAccount,
  sealSklandRebindChallenge,
  sklandBindingKey,
  unsealSklandRebindChallenge,
  websiteUserOwnerTag,
} from "./session.ts";
import { PRIVACY_VERSION, TERMS_VERSION } from "@riic/platform/legal-policy";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

test("sealSklandRebindChallenge / unsealSklandRebindChallenge enforces binding, revision, method, surface, scanId, and expiry", () => {
  const now = 1_750_000_000_000;
  const bindingKey = sklandBindingKey("skland-user-1", TEST_SECRET);
  const context = {
    websiteUserId: "web-user-b",
    bindingKey,
    bindingRevision: "revision-a",
    method: "qr",
    surface: "arknights",
    scanId: "scan-123",
  } as const;
  const challenge = sealSklandRebindChallenge(context, TEST_SECRET, now);
  assert.equal(challenge.expiresAt, now + 120_000);
  assert.ok(challenge.token.length > 32 && challenge.token.length <= 1024);

  const changed = { ...context, bindingRevision: "revision-b" };
  const verify = (expected: Parameters<typeof unsealSklandRebindChallenge>[1], elapsed = 1000) =>
    unsealSklandRebindChallenge(challenge.token, expected, TEST_SECRET, now + elapsed);

  assert.equal(verify(context, 60_000).status, "valid");
  assert.deepEqual(verify(changed), { status: "stale" });
  assert.equal(verify(context, 120_001).status, "expired");
  assert.equal(verify(changed, 120_000).status, "expired");

  // Wrong website user / bindingKey / method / surface / scanId / tampered must always be invalid (never stale)
  assert.equal(verify({ ...changed, websiteUserId: "web-user-c" }).status, "invalid");
  assert.equal(verify({ ...context, bindingKey: sklandBindingKey("other", TEST_SECRET) }).status, "invalid");
  assert.equal(verify({ ...context, method: "credential", scanId: undefined }).status, "invalid");
  assert.equal(verify({ ...context, surface: "endfield" }).status, "invalid");
  assert.equal(verify({ ...context, scanId: "scan-other" }).status, "invalid");
  const tampered = (challenge.token[0] === "A" ? "B" : "A") + challenge.token.slice(1);
  assert.equal(unsealSklandRebindChallenge(tampered, context, TEST_SECRET, now + 1000).status, "invalid");

  // A sealed Skland session cookie must NEVER be accepted as a rebind challenge token.
  const stored = createSklandStoredAccount(
    {
      version: 3,
      cred: "cred",
      token: "token",
      dId: "did",
      userId: "skland-user-1",
      selectedUid: "100001",
      refreshedAt: now,
      expiresAt: now + 3_600_000,
      policyConsent: { termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, acceptedAt: now },
    },
    [{ uid: "100001", nickname: "Doc", channelName: "官服", isDefault: true }],
  );
  const cookieToken = sealOwnedSklandAccount(stored, websiteUserOwnerTag("web-user-b", TEST_SECRET), TEST_SECRET);
  assert.equal(
    unsealSklandRebindChallenge(cookieToken, { ...context, method: "credential", scanId: undefined }, TEST_SECRET, now + 1000).status,
    "invalid",
  );
});

test("parseSklandBindingConflictDetails whitelists conflict fields and drops unknown fields", () => {
  const parsed = parseSklandBindingConflictDetails({
    kind: "skland_binding_conflict",
    canForceRebind: true,
    rebindToken: "tok-123",
    expiresAt: 1_800_000_000_000,
    email: "old-user@example.com",
    userId: "old-id",
  });
  assert.deepEqual(parsed, {
    kind: "skland_binding_conflict",
    canForceRebind: true,
    rebindToken: "tok-123",
    expiresAt: 1_800_000_000_000,
  });

  // canForceRebind=true without token or expiresAt is rejected
  assert.equal(parseSklandBindingConflictDetails({ kind: "skland_binding_conflict", canForceRebind: true }), undefined);

  // Blocked cooldown payload parses through apiProblem
  const problem = apiProblem({
    success: false,
    error: {
      code: "AIC-AUTH-2006",
      message: "cooldown",
      retryable: false,
      details: {
        kind: "skland_binding_conflict",
        canForceRebind: false,
        blockedReason: "cooldown",
        retryAfterSeconds: 3600.2,
      },
    },
  });
  assert.equal(problem.code, "AIC-AUTH-2006");
  assert.deepEqual(problem.details, {
    kind: "skland_binding_conflict",
    canForceRebind: false,
    blockedReason: "cooldown",
    retryAfterSeconds: 3601,
  });

  // Blocked binding_changed payload parses cleanly while unknown blockedReason is stripped
  assert.deepEqual(
    parseSklandBindingConflictDetails({
      kind: "skland_binding_conflict",
      canForceRebind: false,
      blockedReason: "binding_changed",
      ownerEmail: "leaked@example.com",
    }),
    {
      kind: "skland_binding_conflict",
      canForceRebind: false,
      blockedReason: "binding_changed",
    },
  );
  assert.deepEqual(
    parseSklandBindingConflictDetails({
      kind: "skland_binding_conflict",
      canForceRebind: false,
      blockedReason: "unknown_reason",
    }),
    {
      kind: "skland_binding_conflict",
      canForceRebind: false,
    },
  );
});

test("RecentSklandOAuth.forgetOwner removes only the evicted owner's cached OAuth tokens", () => {
  const cache = new RecentSklandOAuth();
  cache.remember("user-a", "cred-x", "oauth-a1");
  cache.remember("user-a", "cred-y", "oauth-a2");
  cache.remember("user-b", "cred-x", "oauth-b1");

  cache.forgetOwner("user-a");

  assert.equal(cache.get("user-a", "cred-x"), null);
  assert.equal(cache.get("user-a", "cred-y"), null);
  assert.equal(cache.get("user-b", "cred-x"), "oauth-b1");
});
