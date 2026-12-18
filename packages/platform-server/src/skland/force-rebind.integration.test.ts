import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import test from "node:test";

import { PRIVACY_VERSION, TERMS_VERSION } from "@riic/platform/legal-policy";
import { PublicApiError } from "../api-contract.ts";
import { getDatabasePool } from "../db/index.ts";
import { captureReferralForNewUser, getReferralSummary } from "../referral/service.ts";
import {
  bindSklandAccount,
  getOwnedSklandBindings,
  SklandBindingConflictError,
  type BindSklandAccountOptions,
} from "./bindings.ts";
import { readSklandAccountStore } from "./http.ts";
import {
  createSklandStoredAccount,
  sealOwnedSklandAccount,
  sealSklandAccountIndex,
  SKLAND_ACCOUNT_INDEX_COOKIE,
  sklandAccountCookieName,
  sklandBindingKey,
  websiteUserOwnerTag,
  type SklandPolicyConsent,
} from "./session.ts";

const dbUrl = process.env.FORCE_REBIND_TEST_DATABASE_URL?.trim();
const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

function buildCookieHeader(websiteUserId: string, sklandUserId: string, accountId: string, roleUid: string): Headers {
  const now = Date.now();
  const stored = createSklandStoredAccount(
    {
      version: 3,
      cred: `cred-${sklandUserId}`,
      token: `token-${sklandUserId}`,
      dId: `did-${sklandUserId}`,
      userId: sklandUserId,
      selectedUid: roleUid,
      refreshedAt: now,
      expiresAt: now + 7 * 24 * 60 * 60 * 1000,
      policyConsent: { termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, acceptedAt: now },
    },
    [{ uid: roleUid, nickname: "Doctor", channelName: "官服", isDefault: true }],
    accountId,
  );
  const indexCookie = sealSklandAccountIndex({
    version: 3,
    accountIds: [accountId],
    activeAccountId: accountId,
    expiresAt: now + 7 * 24 * 60 * 60 * 1000,
  });
  const accountCookie = sealOwnedSklandAccount(stored, websiteUserOwnerTag(websiteUserId));
  return new Headers({
    cookie: `${SKLAND_ACCOUNT_INDEX_COOKIE}=${indexCookie}; ${sklandAccountCookieName(accountId)}=${accountCookie}`,
  });
}

test("Skland force rebind checks the current owner before moving archives, recording transfers or qualifying referrals", async () => {
  assert.ok(dbUrl, "Set FORCE_REBIND_TEST_DATABASE_URL to an isolated, migrated PostgreSQL test database");
  process.env.DATABASE_URL = dbUrl;
  process.env.SKLAND_SESSION_SECRET = TEST_SECRET;
  process.env.SKLAND_FEATURE_ENABLED = "1";

  const pool = getDatabasePool();
  const consent: SklandPolicyConsent = { termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, acceptedAt: Date.now() };
  const suffix = randomUUID();
  const inviterId = `inviter-${suffix}`;
  const userA = `user-a-${suffix}`;
  const userB = `user-b-${suffix}`;
  const userC = `user-c-${suffix}`;
  const userD = `user-d-${suffix}`;
  const sklandUserId = `skland-uid-${suffix}`;
  const bindingKey = sklandBindingKey(sklandUserId);
  const roleUid = String(randomInt(1_000_000_000_000, 10_000_000_000_000));
  const referralCode = randomUUID().replaceAll("-", "").slice(0, 24).toUpperCase();

  try {
    // The signup marker records campaign admission. Do not change the database-wide campaign.
    for (const [id, email, name, signupCode] of [
      [inviterId, `inviter-${suffix}@example.com`, "Inviter", null],
      [userA, `old-secret-${suffix}@example.com`, "OldSecretName", null],
      [userB, `user-b-${suffix}@example.com`, "UserB", referralCode],
      [userC, `user-c-${suffix}@example.com`, "UserC", null],
      [userD, `user-d-${suffix}@example.com`, "UserD", null],
    ] as const) {
      await pool.query(
        `INSERT INTO public."user" (id, name, email, email_verified, created_at, updated_at, signup_referral_code)
         VALUES ($1, $2, $3, true, now() - interval '2 minutes', now(), $4)`,
        [id, name, email, signupCode],
      );
    }
    await pool.query(
      `INSERT INTO app.referral_code (user_id, code, created_at) VALUES ($1, $2, now() - interval '5 minutes')`,
      [inviterId, referralCode],
    );
    await captureReferralForNewUser(userB, referralCode);

    await pool.query(
      `INSERT INTO app.billing_wallet (user_id, paid_points) VALUES ($1, 500) ON CONFLICT (user_id) DO UPDATE SET paid_points = 500`,
      [userA],
    );

    // Claim a fresh fixture UID before binding can move an existing archive.
    await pool.query(
      `INSERT INTO app.gacha_archive (uid, user_id, nickname, saved_at, storage_version)
       VALUES ($1, $2, 'DoctorA', now(), 1)`,
      [roleUid, userA],
    );
    const boundA = await bindSklandAccount(userA, sklandUserId, consent, {
      authMethod: "qr",
      appSurface: "arknights",
      arknightsRoleUids: [roleUid],
    });
    assert.equal(boundA.reassigned, false);

    // Simulate a legacy pre-2026-11-18 binding (present in skland_binding, absent from referral_identity)
    // to verify the in-transaction pre-transfer backfill double-guard!
    await pool.query("DELETE FROM app.referral_identity WHERE binding_key = $1", [bindingKey]);

    // 2. User B attempts normal bind -> must get 409 conflict with rebindToken and ZERO User A PII
    let conflictToken = "";
    await assert.rejects(
      () => bindSklandAccount(userB, sklandUserId, consent, {
        authMethod: "qr",
        appSurface: "arknights",
        scanId: "scan-b-1",
        arknightsRoleUids: [roleUid],
      }),
      (error: unknown) => {
        assert.ok(error instanceof SklandBindingConflictError);
        assert.equal(error.details.kind, "skland_binding_conflict");
        assert.equal(error.details.canForceRebind, true);
        if (!error.details.canForceRebind) return false;
        assert.ok(error.details.rebindToken);
        assert.ok(error.details.expiresAt > Date.now());
        const serialized = JSON.stringify({ message: error.message, details: error.details });
        assert.equal(serialized.includes(userA), false);
        assert.equal(serialized.includes("old-secret-"), false);
        assert.equal(serialized.includes("OldSecretName"), false);
        conflictToken = error.details.rebindToken;
        return true;
      },
    );

    // 3. Bypass attempts (missing token / wrong scanId / wrong method) must fail without modifying binding
    await assert.rejects(
      () => bindSklandAccount(userB, sklandUserId, consent, {
        forceRebind: true,
        authMethod: "qr",
        appSurface: "arknights",
        scanId: "scan-b-1",
      }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1001",
    );
    await assert.rejects(
      () => bindSklandAccount(userB, sklandUserId, consent, {
        forceRebind: true,
        rebindToken: conflictToken,
        authMethod: "qr",
        appSurface: "arknights",
        scanId: "scan-wrong",
      }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-REQ-1001",
    );

    // 4. User B confirms force rebind (#1) -> succeeds, evicts User A cookies, transfers gacha, rejects referral
    const headersA = buildCookieHeader(userA, sklandUserId, "acct-a-1", roleUid);
    const storeABefore = await readSklandAccountStore(userA, headersA);
    assert.equal(storeABefore.accounts.length, 1);

    // Both confirmations were issued while A owned the account.
    const endfield: BindSklandAccountOptions = { authMethod: "credential", appSurface: "endfield", arknightsRoleUids: [roleUid] };
    async function challengeForC(rebindToken?: string) {
      try {
        await bindSklandAccount(userC, sklandUserId, consent, {
          ...endfield, forceRebind: Boolean(rebindToken), rebindToken,
        });
      } catch (error) {
        assert.ok(error instanceof SklandBindingConflictError && error.details.canForceRebind);
        return error.details;
      }
      assert.fail("C must confirm the current binding before transfer");
    }
    const pendingC = await challengeForC();
    const boundB = await bindSklandAccount(userB, sklandUserId, consent, {
      forceRebind: true,
      rebindToken: conflictToken,
      authMethod: "qr",
      appSurface: "arknights",
      scanId: "scan-b-1",
      arknightsRoleUids: [roleUid],
    });
    assert.equal(boundB.reassigned, true);
    assert.equal(boundB.previousUserId, userA);

    // The stale confirmation must leave B's binding, archive and transfer quota intact.
    const refreshedC = await challengeForC(pendingC.rebindToken);
    assert.notEqual(refreshedC.rebindToken, pendingC.rebindToken);
    assert.equal(refreshedC.expiresAt, pendingC.expiresAt);

    // Unique binding now belongs exclusively to User B
    const bindingRows = await pool.query<{ user_id: string }>(
      "SELECT user_id FROM public.skland_binding WHERE binding_key = $1",
      [bindingKey],
    );
    assert.deepEqual(bindingRows.rows.map(row => row.user_id), [userB]);

    // Old Website Account A's still-unexpired cookie is immediately rejected and marked stale
    const ownedA = await getOwnedSklandBindings(userA);
    assert.equal(ownedA.ownedBindingKeys.has(bindingKey), false);
    const storeAAfter = await readSklandAccountStore(userA, headersA);
    assert.equal(storeAAfter.accounts.length, 0);
    assert.equal(storeAAfter.activeAccountId, null);
    assert.ok(storeAAfter.staleCookieNames.includes(sklandAccountCookieName("acct-a-1")));

    // New Website Account B's cookie works normally
    const headersB = buildCookieHeader(userB, sklandUserId, "acct-b-1", roleUid);
    const storeBAfter = await readSklandAccountStore(userB, headersB);
    assert.equal(storeBAfter.accounts.length, 1);

    // Gacha archive followed Skland account to User B; wallet points stayed strictly on User A
    const gachaAfterB = await pool.query<{ user_id: string }>("SELECT user_id FROM app.gacha_archive WHERE uid = $1", [roleUid]);
    assert.equal(gachaAfterB.rows[0]?.user_id, userB);
    const walletA = await pool.query<{ paid_points: string }>("SELECT paid_points FROM app.billing_wallet WHERE user_id = $1", [userA]);
    assert.equal(Number(walletA.rows[0]?.paid_points), 500);
    const walletB = await pool.query<{ paid_points: string }>("SELECT paid_points FROM app.billing_wallet WHERE user_id = $1", [userB]);
    assert.equal(Number(walletB.rows[0]?.paid_points ?? 0), 0);

    // Referral identity permanently records User A; User B registration rejected with 0 points for inviter & invitee
    const identityRow = await pool.query<{ first_user_id: string }>(
      "SELECT first_user_id FROM app.referral_identity WHERE binding_key = $1",
      [bindingKey],
    );
    assert.equal(identityRow.rows[0]?.first_user_id, userA);
    const regRow = await pool.query<{ status: string; reason: string; points: number; invitee_points: number }>(
      "SELECT status, reason, points, invitee_points FROM app.referral_registration WHERE invitee_user_id = $1",
      [userB],
    );
    assert.deepEqual(regRow.rows[0], { status: "rejected", reason: "identity_used", points: 0, invitee_points: 0 });
    const summaryB = await getReferralSummary(userB);
    assert.equal(summaryB.account?.welcomePoints, 0);
    const summaryInviter = await getReferralSummary(inviterId);
    assert.equal(summaryInviter.account?.earnedPoints, 0);

    // Audit record written with de-identified fields only
    const auditRows = await pool.query<{ from_user_id: string; to_user_id: string; auth_method: string; app_surface: string }>(
      "SELECT from_user_id, to_user_id, auth_method, app_surface FROM app.skland_binding_transfer WHERE binding_key = $1",
      [bindingKey],
    );
    assert.deepEqual(auditRows.rows, [{
      from_user_id: userA,
      to_user_id: userB,
      auth_method: "qr",
      app_surface: "arknights",
    }]);

    // 5. Banned source account (User B) forbids self-service force rebind without leaking ban status
    await pool.query(`UPDATE public."user" SET banned = true, ban_expires = NULL WHERE id = $1`, [userB]);
    await assert.rejects(
      () => bindSklandAccount(userC, sklandUserId, consent, {
        authMethod: "credential",
        appSurface: "endfield",
        arknightsRoleUids: [roleUid],
      }),
      (error: unknown) => {
        assert.ok(error instanceof SklandBindingConflictError);
        assert.equal(error.details.canForceRebind, false);
        if (error.details.canForceRebind) return false;
        assert.equal(error.details.blockedReason, "source_account_restricted");
        assert.equal("rebindToken" in error.details, false);
        assert.equal(/封禁|ban/i.test(error.message), false);
        return true;
      },
    );

    // Unban User B -> User C can complete transfer #2 (via Endfield credential, transferring gacha too!)
    await pool.query(`UPDATE public."user" SET banned = false WHERE id = $1`, [userB]);
    const boundC = await bindSklandAccount(userC, sklandUserId, consent, {
      ...endfield,
      forceRebind: true,
      rebindToken: refreshedC.rebindToken,
    });
    assert.equal(boundC.reassigned, true);
    assert.equal(boundC.previousUserId, userB);
    const gachaAfterC = await pool.query<{ user_id: string }>("SELECT user_id FROM app.gacha_archive WHERE uid = $1", [roleUid]);
    assert.equal(gachaAfterC.rows[0]?.user_id, userC);

    // Deleting old Website Account A must NOT cascade-delete transferred gacha archive or referral/audit rows
    await pool.query(`DELETE FROM public."user" WHERE id = $1`, [userA]);
    const gachaAfterDeleteA = await pool.query<{ user_id: string }>("SELECT user_id FROM app.gacha_archive WHERE uid = $1", [roleUid]);
    assert.equal(gachaAfterDeleteA.rows[0]?.user_id, userC);
    const identityAfterDeleteA = await pool.query("SELECT first_user_id FROM app.referral_identity WHERE binding_key = $1", [bindingKey]);
    assert.equal(identityAfterDeleteA.rowCount, 1);

    // 6. Attempt #3 within 24h -> blocked by 24h cooldown (max 2 per 24h)
    await assert.rejects(
      () => bindSklandAccount(userD, sklandUserId, consent, {
        authMethod: "credential",
        appSurface: "arknights",
        arknightsRoleUids: [roleUid],
      }),
      (error: unknown) => {
        assert.ok(error instanceof SklandBindingConflictError);
        assert.equal(error.details.canForceRebind, false);
        if (error.details.canForceRebind) return false;
        assert.equal(error.details.blockedReason, "cooldown");
        assert.ok((error.details.retryAfterSeconds ?? 0) > 0);
        return true;
      },
    );
    await assert.rejects(
      () => bindSklandAccount(userD, sklandUserId, consent, {
        forceRebind: true,
        rebindToken: "any-token",
        authMethod: "credential",
        appSurface: "arknights",
        arknightsRoleUids: [roleUid],
      }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-RATE-6001" && (error.retryAfter ?? 0) > 0,
    );

    // A confirmation cannot turn into a first-time login after removal of the binding.
    await pool.query("DELETE FROM public.skland_binding WHERE binding_key = $1", [bindingKey]);
    await assert.rejects(
      () => bindSklandAccount(userC, sklandUserId, consent, {
        ...endfield, forceRebind: true, rebindToken: refreshedC.rebindToken,
      }),
      (error: unknown) => error instanceof PublicApiError && error.code === "AIC-AUTH-2001",
    );
    assert.equal((await getOwnedSklandBindings(userC)).ownedBindingKeys.size, 0);
  } finally {
    try {
      // These three records deliberately outlive deleted website accounts.
      await pool.query("DELETE FROM app.skland_binding_transfer WHERE binding_key = $1", [bindingKey]);
      await pool.query("DELETE FROM app.referral_identity WHERE binding_key = $1", [bindingKey]);
      await pool.query("DELETE FROM app.referral_registration WHERE invitee_user_id = $1", [userB]);
      await pool.query('DELETE FROM public."user" WHERE id = ANY($1::text[])', [[inviterId, userA, userB, userC, userD]]);
    } finally {
      await pool.end();
    }
  }
});
