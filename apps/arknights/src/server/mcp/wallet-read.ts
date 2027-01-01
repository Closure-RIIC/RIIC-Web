import "@tanstack/react-start/server-only";

import { eq } from "drizzle-orm";
import { getDatabase } from "@riic/platform-server/db";
import { billingWallet } from "@riic/platform-server/db/schema";
import { sumPoints } from "../billing/points.ts";
import { getWallet, type BillingWalletView } from "../billing/service.ts";

export interface RawWalletRow {
  paidPoints: number;
  monthlyPoints: number;
  monthlyExpiresAt: Date | null;
  heldPaidPoints: number;
  heldMonthlyPoints: number;
}

export interface McpWalletReadDeps {
  selectWalletRow: (userId: string) => Promise<RawWalletRow | null>;
  fallbackTransactionalGetWallet: (userId: string) => Promise<BillingWalletView>;
  nowMs?: () => number;
}

async function defaultSelectWalletRow(userId: string): Promise<RawWalletRow | null> {
  const [row] = await getDatabase()
    .select({
      paidPoints: billingWallet.paidPoints,
      monthlyPoints: billingWallet.monthlyPoints,
      monthlyExpiresAt: billingWallet.monthlyExpiresAt,
      heldPaidPoints: billingWallet.heldPaidPoints,
      heldMonthlyPoints: billingWallet.heldMonthlyPoints,
    })
    .from(billingWallet)
    .where(eq(billingWallet.userId, userId))
    .limit(1);
  if (!row) return null;
  return {
    paidPoints: Number(row.paidPoints ?? 0),
    monthlyPoints: Number(row.monthlyPoints ?? 0),
    monthlyExpiresAt: row.monthlyExpiresAt ? new Date(row.monthlyExpiresAt) : null,
    heldPaidPoints: Number(row.heldPaidPoints ?? 0),
    heldMonthlyPoints: Number(row.heldMonthlyPoints ?? 0),
  };
}

/**
 * Lock-free read-only wallet lookup exclusively for Open API / MCP free tools & /api/v1/account.
 * Avoids acquiring a transactional SELECT ... FOR UPDATE row lock on every read-only request.
 * Automatically falls back to the standard transactional getWallet() ONLY when:
 * - the user has no wallet row yet (first-time initialization), OR
 * - an unheld monthly balance has expired and requires a ledger expiry settlement write.
 */
export async function getMcpWalletReadOnly(
  userId: string,
  deps: Partial<McpWalletReadDeps> = {},
): Promise<BillingWalletView> {
  const selectWalletRow = deps.selectWalletRow ?? defaultSelectWalletRow;
  const fallbackTransactionalGetWallet = deps.fallbackTransactionalGetWallet ?? getWallet;
  const now = (deps.nowMs ?? (() => Date.now()))();

  const row = await selectWalletRow(userId);
  if (!row) {
    return fallbackTransactionalGetWallet(userId);
  }

  const needsMonthlyExpirySettlement = Boolean(
    row.monthlyExpiresAt
    && row.monthlyExpiresAt.getTime() <= now
    && row.monthlyPoints > row.heldMonthlyPoints,
  );
  if (needsMonthlyExpirySettlement) {
    return fallbackTransactionalGetWallet(userId);
  }

  const monthlyActive = Boolean(row.monthlyExpiresAt && row.monthlyExpiresAt.getTime() > now);
  const activeMonthlyPoints = monthlyActive ? row.monthlyPoints : 0;
  return {
    paidPoints: row.paidPoints,
    monthlyPoints: activeMonthlyPoints,
    monthlyExpiresAt: monthlyActive ? row.monthlyExpiresAt!.toISOString() : null,
    totalPoints: sumPoints(
      Math.max(0, sumPoints(row.paidPoints, -row.heldPaidPoints)),
      Math.max(0, sumPoints(activeMonthlyPoints, -row.heldMonthlyPoints)),
    ),
    reservedPoints: sumPoints(row.heldPaidPoints, row.heldMonthlyPoints),
  };
}
