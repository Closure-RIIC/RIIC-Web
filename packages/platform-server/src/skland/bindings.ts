import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { SklandBindingConflictDetails } from "@riic/contracts/api";
import { PRIVACY_VERSION, TERMS_VERSION } from "@riic/platform/legal-policy";
import { PublicApiError } from "../api-contract";
import { getDatabase, getDatabasePool } from "../db";
import { sklandBinding } from "../db/schema";
import { qualifyReferral } from "../referral/service";
import { emptySklandBindingSummary, summarizeSklandBindings } from "@riic/arknights-domain/skland-binding-state";
import type { SklandBindingSummary } from "@riic/arknights-domain/types";
import { invalidateEndfieldSnapshots } from "./endfield-adapter";
import { recentSklandOAuth } from "./recent-oauth";
import {
  sealSklandRebindChallenge,
  sklandBindingKey,
  unsealSklandRebindChallenge,
  websiteUserOwnerTag,
  type SklandAppSurface,
  type SklandAuthMethod,
  type SklandPolicyConsent,
} from "./session";

export const SKLAND_FORCE_REBIND_MAX_PER_24H = 2;
const SKLAND_FORCE_REBIND_WINDOW_MS = 24 * 60 * 60 * 1000;

export class SklandBindingConflictError extends Error {
  readonly details: SklandBindingConflictDetails;
  readonly retryAfter?: number;

  constructor(
    details: SklandBindingConflictDetails = { kind: "skland_binding_conflict", canForceRebind: false },
    message = "这个森空岛账号已经绑定到其他网站账号。",
  ) {
    super(message);
    this.name = "SklandBindingConflictError";
    this.details = details;
    this.retryAfter = details.canForceRebind ? undefined : details.retryAfterSeconds;
  }
}

export interface BindSklandAccountOptions {
  forceRebind?: boolean;
  rebindToken?: string;
  authMethod?: SklandAuthMethod;
  appSurface?: SklandAppSurface;
  scanId?: string;
  arknightsRoleUids?: string[];
}

export interface BindSklandAccountResult {
  bindingSummary: SklandBindingSummary;
  reassigned: boolean;
  previousUserId: string | null;
}

export async function bindSklandAccount(
  websiteUserId: string,
  sklandUserId: string,
  consent: SklandPolicyConsent,
  options: BindSklandAccountOptions = {},
): Promise<BindSklandAccountResult> {
  // Recheck at completion: a QR flow may have started under an older policy.
  if (consent?.termsVersion !== TERMS_VERSION || consent?.privacyVersion !== PRIVACY_VERSION) {
    throw new PublicApiError("AIC-AUTH-2005");
  }
  const bindingKey = sklandBindingKey(sklandUserId);
  const client = await getDatabasePool().connect();
  let reassigned = false;
  let previousUserId: string | null = null;
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO skland_binding (binding_key, user_id, created_at, last_authorized_at)
      VALUES ($1, $2, now(), now()) ON CONFLICT (binding_key) DO NOTHING`, [bindingKey, websiteUserId]);
    const result = await client.query<{ user_id: string; created_at: Date; bound_at: string }>(
      `SELECT user_id, created_at, extract(epoch FROM created_at)::text AS bound_at
       FROM skland_binding WHERE binding_key = $1 FOR UPDATE`,
      [bindingKey],
    );
    const existing = result.rows[0];
    if (!existing) throw new PublicApiError("AIC-SYS-5000");

    if (existing.user_id !== websiteUserId) {
      const ownerState = await client.query<{ is_banned: boolean }>(
        `SELECT (coalesce(banned, false) AND (ban_expires IS NULL OR ban_expires > now())) AS is_banned
         FROM public."user" WHERE id = $1`,
        [existing.user_id],
      );
      if (ownerState.rows[0]?.is_banned === true) {
        throw new SklandBindingConflictError(
          { kind: "skland_binding_conflict", canForceRebind: false, blockedReason: "source_account_restricted" },
          "该森空岛账号当前暂不支持自助换绑，请使用原网站账号登录或联系站点管理员。",
        );
      }

      const recentTransfers = await client.query<{ created_at: Date }>(
        `SELECT created_at FROM app.skland_binding_transfer
         WHERE binding_key = $1 AND created_at > now() - interval '24 hours'
         ORDER BY created_at ASC`,
        [bindingKey],
      );
      if (recentTransfers.rows.length >= SKLAND_FORCE_REBIND_MAX_PER_24H) {
        const oldestMs = new Date(recentTransfers.rows[0].created_at).getTime();
        const retryAfterSeconds = Math.max(1, Math.ceil((oldestMs + SKLAND_FORCE_REBIND_WINDOW_MS - Date.now()) / 1000));
        if (options.forceRebind) {
          throw new PublicApiError("AIC-RATE-6001", {
            message: "该森空岛账号近期已多次换绑，请稍后再试。",
            retryAfter: retryAfterSeconds,
          });
        }
        throw new SklandBindingConflictError(
          { kind: "skland_binding_conflict", canForceRebind: false, blockedReason: "cooldown", retryAfterSeconds },
          "该森空岛账号近期已多次换绑，请稍后再试。",
        );
      }

      // created_at changes on transfer, not on reauthorization. Keep PostgreSQL's full precision.
      const bindingRevision = `${websiteUserOwnerTag(existing.user_id)}:${existing.bound_at}`;

      if (!options.forceRebind) {
        if (!options.authMethod || !options.appSurface) {
          throw new SklandBindingConflictError({ kind: "skland_binding_conflict", canForceRebind: false });
        }
        const challenge = sealSklandRebindChallenge({
          websiteUserId,
          bindingKey,
          bindingRevision,
          method: options.authMethod,
          surface: options.appSurface,
          scanId: options.scanId,
        });
        throw new SklandBindingConflictError({
          kind: "skland_binding_conflict",
          canForceRebind: true,
          rebindToken: challenge.token,
          expiresAt: challenge.expiresAt,
        });
      }

      if (!options.authMethod || !options.appSurface || !options.rebindToken) {
        throw new PublicApiError("AIC-REQ-1001");
      }
      const verified = unsealSklandRebindChallenge(options.rebindToken, {
        websiteUserId,
        bindingKey,
        bindingRevision,
        method: options.authMethod,
        surface: options.appSurface,
        scanId: options.scanId,
      });
      if (verified.status === "expired") {
        throw new PublicApiError("AIC-AUTH-2001", { message: "换绑确认已超时，请重新扫码或提交凭证。" });
      }
      if (verified.status === "stale") {
        throw new SklandBindingConflictError(
          { kind: "skland_binding_conflict", canForceRebind: false, blockedReason: "binding_changed" },
          "此森空岛账号已换绑到其他网站账号，请稍后重试。",
        );
      }
      if (verified.status !== "valid") {
        throw new PublicApiError("AIC-REQ-1001");
      }

      // Preserve the prior binding identity BEFORE transferring so old Skland accounts
      // (including pre-2026-11-18 bindings) can never trigger referral rewards on a new account.
      await client.query(
        `INSERT INTO app.referral_identity (binding_key, first_user_id, first_seen_at)
         VALUES ($1, $2, $3) ON CONFLICT (binding_key) DO NOTHING`,
        [bindingKey, existing.user_id, existing.created_at],
      );
      await client.query(
        "UPDATE skland_binding SET user_id = $2, created_at = now(), last_authorized_at = now() WHERE binding_key = $1",
        [bindingKey, websiteUserId],
      );
      await client.query(
        `INSERT INTO app.skland_binding_transfer (id, binding_key, from_user_id, to_user_id, auth_method, app_surface)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), bindingKey, existing.user_id, websiteUserId, options.authMethod, options.appSurface],
      );
      reassigned = true;
      previousUserId = existing.user_id;
    } else {
      await client.query(
        "UPDATE skland_binding SET last_authorized_at = now() WHERE binding_key = $1 AND user_id = $2",
        [bindingKey, websiteUserId],
      );
    }

    // Gacha archives follow the Skland account's Arknights roles.
    const validRoleUids = [...new Set((options.arknightsRoleUids ?? []).filter((uid) => /^\d{4,20}$/.test(uid)))];
    if (validRoleUids.length > 0) {
      await client.query(
        "UPDATE app.gacha_archive SET user_id = $1 WHERE uid = ANY($2::text[]) AND user_id <> $1",
        [websiteUserId, validRoleUids],
      );
    }

    // Authentication ownership, identity history and any reward commit together.
    // Reauthorization safely retries qualification without granting twice.
    await qualifyReferral(websiteUserId, bindingKey, client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  if (reassigned && previousUserId) {
    invalidateEndfieldSnapshots(previousUserId);
    recentSklandOAuth.forgetOwner(previousUserId);
  }
  return {
    bindingSummary: await getSklandBindingSummary(websiteUserId),
    reassigned,
    previousUserId,
  };
}

export async function getOwnedSklandBindings(
  websiteUserId: string,
  now = Date.now(),
): Promise<{ ownedBindingKeys: Set<string>; bindingSummary: SklandBindingSummary }> {
  const records = await getDatabase()
    .select({ bindingKey: sklandBinding.bindingKey, lastAuthorizedAt: sklandBinding.lastAuthorizedAt })
    .from(sklandBinding)
    .where(eq(sklandBinding.userId, websiteUserId));
  return {
    ownedBindingKeys: new Set(records.map((record) => record.bindingKey)),
    bindingSummary: summarizeSklandBindings(records.map((record) => record.lastAuthorizedAt.getTime()), now),
  };
}

export async function countSklandBindings(websiteUserId: string): Promise<number> {
  return (await getSklandBindingSummary(websiteUserId)).totalCount;
}

export async function getSklandBindingSummary(
  websiteUserId: string,
  now = Date.now(),
): Promise<SklandBindingSummary> {
  return (await getOwnedSklandBindings(websiteUserId, now)).bindingSummary;
}

export async function sklandBindingSummariesByUserIds(
  userIds: string[],
  now = Date.now(),
): Promise<Map<string, SklandBindingSummary>> {
  if (!userIds.length) return new Map();
  const records = await getDatabase()
    .select({ userId: sklandBinding.userId, lastAuthorizedAt: sklandBinding.lastAuthorizedAt })
    .from(sklandBinding)
    .where(inArray(sklandBinding.userId, userIds));
  const authorizedAtByUser = new Map<string, number[]>();
  for (const record of records) {
    const values = authorizedAtByUser.get(record.userId) ?? [];
    values.push(record.lastAuthorizedAt.getTime());
    authorizedAtByUser.set(record.userId, values);
  }
  return new Map(userIds.map((userId) => [
    userId,
    authorizedAtByUser.has(userId)
      ? summarizeSklandBindings(authorizedAtByUser.get(userId) ?? [], now)
      : emptySklandBindingSummary(),
  ]));
}

export async function removeSklandBindings(websiteUserId: string, sklandUserIds?: string[]): Promise<void> {
  if (sklandUserIds && sklandUserIds.length === 0) return;
  const condition = sklandUserIds
    ? and(
        eq(sklandBinding.userId, websiteUserId),
        inArray(sklandBinding.bindingKey, sklandUserIds.map((userId) => sklandBindingKey(userId))),
      )
    : eq(sklandBinding.userId, websiteUserId);
  await getDatabase().delete(sklandBinding).where(condition);
}
