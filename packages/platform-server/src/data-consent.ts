import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";

import { and, desc, eq, sql } from "drizzle-orm";
import type { PoolClient } from "pg";

import { PRIVACY_VERSION, TERMS_VERSION } from "@riic/arknights-domain/legal-policy";
import type { AccountDataConsentData, AccountDataConsentRequest } from "@riic/arknights-domain/types";
import { PublicApiError } from "./api-contract";
import { isAccountCloudSyncEnabled } from "./business-config";
import { getDatabase } from "./db";
import { policyConsent } from "./db/schema";

export function isCurrentAccountDataConsent(value: unknown): value is AccountDataConsentRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const consent = value as Partial<AccountDataConsentRequest>;
  return consent.termsAccepted === true
    && consent.privacyAccepted === true
    && consent.termsVersion === TERMS_VERSION
    && consent.privacyVersion === PRIVACY_VERSION;
}

function assertCloudAvailable(): void {
  if (!isAccountCloudSyncEnabled()) throw new PublicApiError("AIC-DATA-8002");
}

/** Call under the account advisory lock for writes. Reuse the caller's connection. */
async function consentRow(tx: Pick<PoolClient, "query">, userId: string) {
  const { rows: [row] } = await tx.query<{ current: boolean; generation: string }>(
    `SELECT revoked_at IS NULL AS current,
      concat_ws('/', id, extract(epoch FROM accepted_at), extract(epoch FROM revoked_at)) AS generation
     FROM app.policy_consent WHERE user_id=$1 AND terms_version=$2 AND privacy_version=$3`,
    [userId, TERMS_VERSION, PRIVACY_VERSION],
  );
  return row;
}

export async function accountDataConsentInTransaction(tx: Pick<PoolClient, "query">, userId: string) {
  return isAccountCloudSyncEnabled() && (await consentRow(tx, userId))?.current === true;
}

export async function accountConsentGeneration(tx: Pick<PoolClient, "query">, userId: string) {
  return (await consentRow(tx, userId))?.generation ?? "none";
}

export async function accountDataConsent(userId: string): Promise<AccountDataConsentData> {
  if (!isAccountCloudSyncEnabled()) {
    return {
      current: false,
      termsVersion: TERMS_VERSION,
      privacyVersion: PRIVACY_VERSION,
      acceptedAt: null,
      revokedAt: null,
      cloudSyncEnabled: false,
    };
  }
  const [current] = await getDatabase().select({
    acceptedAt: policyConsent.acceptedAt,
    revokedAt: policyConsent.revokedAt,
  }).from(policyConsent).where(and(
    eq(policyConsent.userId, userId),
    eq(policyConsent.termsVersion, TERMS_VERSION),
    eq(policyConsent.privacyVersion, PRIVACY_VERSION),
  )).orderBy(desc(policyConsent.acceptedAt)).limit(1);
  return {
    current: Boolean(current && !current.revokedAt),
    termsVersion: TERMS_VERSION,
    privacyVersion: PRIVACY_VERSION,
    acceptedAt: current?.acceptedAt.toISOString() ?? null,
    revokedAt: current?.revokedAt?.toISOString() ?? null,
    cloudSyncEnabled: true,
  };
}

export async function acceptAccountDataConsent(userId: string, value: unknown): Promise<AccountDataConsentData> {
  assertCloudAvailable();
  if (!isCurrentAccountDataConsent(value)) throw new PublicApiError("AIC-DATA-8003");
  const now = new Date();
  await getDatabase().transaction(async (tx) => {
    // Serialize explicit acceptance with revocation and workspace writes so the
    // last completed account action has an unambiguous policy state.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${userId}))`);
    await tx.insert(policyConsent).values({
      id: randomUUID(),
      userId,
      termsVersion: TERMS_VERSION,
      privacyVersion: PRIVACY_VERSION,
      acceptedAt: now,
      revokedAt: null,
    }).onConflictDoUpdate({
      target: [policyConsent.userId, policyConsent.termsVersion, policyConsent.privacyVersion],
      set: { acceptedAt: now, revokedAt: null },
    });
  });
  return accountDataConsent(userId);
}

export async function requireAccountDataConsent(userId: string): Promise<void> {
  assertCloudAvailable();
  if (!(await accountDataConsent(userId)).current) throw new PublicApiError("AIC-DATA-8001");
}
