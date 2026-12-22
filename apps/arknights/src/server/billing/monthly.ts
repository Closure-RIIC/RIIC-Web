import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNull, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { getDatabase } from "@riic/platform-server/db";
import { billingLedger, billingMonthlyGrant, billingWallet } from "@riic/platform-server/db/schema";
import { sumPoints } from "./points.ts";

type WalletTx = Pick<ReturnType<typeof getDatabase>, "select" | "insert" | "update" | "execute">;
export type LockedWallet = Awaited<ReturnType<typeof lockCurrentWallet>>;

/** All callers hold the wallet row through grant activation and the subsequent debit/credit.
 * Expired holds remain reserved until their original run settles. They are never available
 * to a new run, even when the next pass has already started. */
export async function lockCurrentWallet(tx: WalletTx, userId: string) {
  const [wallet] = await tx.select().from(billingWallet).where(eq(billingWallet.userId, userId)).for("update");
  if (!wallet) throw new Error("计费钱包不存在。");
  const clock = await tx.execute<{ now: Date }>(sql`SELECT clock_timestamp() AS now`);
  const dbNow = new Date(clock.rows[0].now);
  const due = await tx.select().from(billingMonthlyGrant)
    .where(and(eq(billingMonthlyGrant.userId, userId), isNull(billingMonthlyGrant.activatedAt), lte(billingMonthlyGrant.startsAt, dbNow)))
    .orderBy(asc(billingMonthlyGrant.startsAt));
  let changed = false;
  async function expire() {
    const expiry = wallet.monthlyExpiresAt;
    if (!expiry || +expiry > +dbNow) return;
    const unused = sumPoints(wallet.monthlyPoints, -wallet.heldMonthlyPoints);
    if (unused > 0) {
      wallet.monthlyPoints = wallet.heldMonthlyPoints;
      await tx.insert(billingLedger).values({
        id: randomUUID(), userId, kind: "monthly_expiry", pointsDelta: -unused,
        paidPointsAfter: wallet.paidPoints, monthlyPointsAfter: wallet.monthlyPoints,
        idempotencyKey: `monthly_expiry:${userId}:${expiry.toISOString()}`,
      });
    }
    wallet.monthlyExpiresAt = null;
    changed = true;
  }
  await expire();
  for (const grant of due) {
    if (wallet.monthlyExpiresAt || wallet.monthlyPoints !== wallet.heldMonthlyPoints) {
      throw new Error("月卡排期冲突，请核对历史权益。");
    }
    wallet.monthlyPoints = sumPoints(wallet.monthlyPoints, grant.points);
    wallet.monthlyExpiresAt = grant.expiresAt;
    await tx.insert(billingLedger).values({
      id: randomUUID(), userId, kind: "monthly_grant", pointsDelta: grant.points,
      paidPointsAfter: wallet.paidPoints, monthlyPointsAfter: wallet.monthlyPoints,
      referenceType: "billing_order", referenceId: grant.orderId,
      idempotencyKey: `monthly_grant:${grant.id}`,
      metadata: { position: grant.position, startsAt: grant.startsAt, expiresAt: grant.expiresAt },
    });
    await tx.update(billingMonthlyGrant).set({ activatedAt: dbNow }).where(eq(billingMonthlyGrant.id, grant.id));
    changed = true;
    // Catch up missed boundaries after downtime without rolling unused points forward.
    await expire();
  }
  if (changed) {
    await tx.update(billingWallet).set({
      monthlyPoints: wallet.monthlyPoints, monthlyExpiresAt: wallet.monthlyExpiresAt, updatedAt: dbNow,
    }).where(eq(billingWallet.userId, userId));
  }
  return { ...wallet, dbNow };
}

export function syncMonthlyWallet(client: PoolClient, userId: string) {
  // drizzle(client) uses the caller's existing PostgreSQL transaction.
  return lockCurrentWallet(drizzle(client), userId);
}

export async function schedulePasses(tx: WalletTx, wallet: LockedWallet, orderId: string, quantity: number, points: number, durationDays: number) {
  const [last] = await tx.select({ end: billingMonthlyGrant.expiresAt }).from(billingMonthlyGrant)
    .where(eq(billingMonthlyGrant.userId, wallet.userId)).orderBy(desc(billingMonthlyGrant.startsAt)).limit(1);
  const start = Math.max(+wallet.dbNow, wallet.monthlyExpiresAt?.getTime() ?? 0, last?.end.getTime() ?? 0);
  const span = durationDays * 86_400_000;
  await tx.insert(billingMonthlyGrant).values(Array.from({ length: quantity }, (_, i) => ({
    id: randomUUID(), userId: wallet.userId, orderId, position: i + 1, points,
    startsAt: new Date(start + i * span), expiresAt: new Date(start + (i + 1) * span),
  })));
  return lockCurrentWallet(tx, wallet.userId);
}

export async function pendingPasses(userId: string) {
  const [row] = await getDatabase().select({
    count: sql<number>`count(*)::int`, until: sql<string | null>`max(expires_at)`,
  }).from(billingMonthlyGrant).where(and(eq(billingMonthlyGrant.userId, userId), isNull(billingMonthlyGrant.activatedAt)));
  return { count: row.count, until: row.until ? new Date(row.until).toISOString() : null };
}

export async function advanceMonthlyPasses() {
  const db = getDatabase();
  const due = await db.execute<{ user_id: string }>(sql`
    SELECT user_id FROM (
      SELECT user_id FROM app.billing_monthly_grant WHERE activated_at IS NULL AND starts_at <= now()
      UNION SELECT user_id FROM app.billing_wallet WHERE monthly_expires_at <= now()
    ) due ORDER BY user_id LIMIT 100`);
  let failed = 0;
  for (const row of due.rows) {
    try {
      await db.transaction(tx => lockCurrentWallet(tx, row.user_id));
    } catch {
      // Keep the failed wallet untouched and retry it on the next sweep.
      failed++;
    }
  }
  if (failed) throw new Error("Monthly grant sweep incomplete");
  return due.rows.length;
}
