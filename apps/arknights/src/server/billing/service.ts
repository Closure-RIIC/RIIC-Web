import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import { and, desc, eq, sql } from "drizzle-orm";
import { lockCurrentWallet as lockWallet, type LockedWallet } from "./monthly.ts";

import { getDatabase } from "@riic/platform-server/db";
import { agentUsage, billingCdk, billingLedger, billingWallet } from "@riic/platform-server/db/schema";
import { POINT_VALUE_RMB } from "./config";
import { BillingError } from "./billing-error.ts";
export { BillingError } from "./billing-error.ts";
export { createBillingOrder, getOrder, listOrders, listBillingProducts, hidePendingOrder, hideAllPendingOrders } from "./orders.ts";
export { fulfillBillingOrder } from "./payments.ts";
import { cdkAvailability, hashCdk, randomCdk, validCdk } from "./cdk";
import { roundPoints, sumPoints } from "./points.ts";

export type BillingWalletView = {
  paidPoints: number;
  monthlyPoints: number;
  monthlyExpiresAt: string | null;
  totalPoints: number;
  reservedPoints: number;
};

type BillingTransaction = Parameters<Parameters<ReturnType<typeof getDatabase>["transaction"]>[0]>[0];

function viewWallet(wallet: Omit<LockedWallet, "dbNow">): BillingWalletView {
  // Both readers have already applied the database clock and removed expired periods.
  const monthlyActive = Boolean(wallet.monthlyExpiresAt);
  const monthlyPoints = monthlyActive ? wallet.monthlyPoints : 0;
  return {
    paidPoints: wallet.paidPoints,
    monthlyPoints,
    monthlyExpiresAt: monthlyActive ? wallet.monthlyExpiresAt!.toISOString() : null,
    totalPoints: sumPoints(Math.max(0, sumPoints(wallet.paidPoints, -(wallet.heldPaidPoints ?? 0))), Math.max(0, sumPoints(monthlyPoints, -(wallet.heldMonthlyPoints ?? 0)))),
    reservedPoints: sumPoints(wallet.heldPaidPoints ?? 0, wallet.heldMonthlyPoints ?? 0),
  };
}

async function ensureWallet(tx: BillingTransaction, userId: string): Promise<void> {
  await tx.insert(billingWallet).values({ userId }).onConflictDoNothing({ target: billingWallet.userId });
}

export async function getWallet(userId: string): Promise<BillingWalletView> {
  const db = getDatabase();
  // A normal read needs neither an INSERT nor a row lock. Recheck under lock at a boundary.
  const [current] = await db.select().from(billingWallet).where(and(eq(billingWallet.userId, userId),
    sql`(monthly_expires_at IS NULL OR monthly_expires_at > statement_timestamp())
      AND NOT EXISTS (SELECT 1 FROM app.billing_monthly_grant WHERE user_id=${userId}
        AND activated_at IS NULL AND starts_at <= statement_timestamp())`));
  if (current) return viewWallet(current);
  return db.transaction(async (tx) => {
    await ensureWallet(tx, userId);
    const wallet = await lockWallet(tx, userId);
    return viewWallet(wallet);
  });
}

export async function listLedger(userId: string, limit = 40) {
  const rows = await getDatabase()
    .select({
      id: billingLedger.id,
      kind: billingLedger.kind,
      pointsDelta: billingLedger.pointsDelta,
      referenceType: billingLedger.referenceType,
      referenceId: billingLedger.referenceId,
      metadata: billingLedger.metadata,
      createdAt: billingLedger.createdAt,
    })
    .from(billingLedger)
    .where(eq(billingLedger.userId, userId))
    .orderBy(desc(billingLedger.createdAt))
    .limit(Math.max(1, Math.min(limit, 100)));
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

export async function chargeAgentTool(input: { userId: string; toolName: string; points: number; idempotencyKey: string; runId?: string }) {
  const { userId, toolName, points, idempotencyKey, runId } = input;
  if (points <= 0) return { charged: 0, wallet: await getWallet(userId), usageId: null };
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(billingLedger).where(eq(billingLedger.idempotencyKey, idempotencyKey)).limit(1);
    if (existing) {
      await ensureWallet(tx, userId);
      const current = await lockWallet(tx, userId);
      return { charged: Math.abs(existing.pointsDelta), wallet: viewWallet(current), usageId: existing.referenceId };
    }
    await ensureWallet(tx, userId);
    const wallet = await lockWallet(tx, userId);
    const [committed] = await tx.select().from(billingLedger).where(eq(billingLedger.idempotencyKey, idempotencyKey)).limit(1);
    if (committed) return { charged: Math.abs(committed.pointsDelta), wallet: viewWallet(wallet), usageId: committed.referenceId };
    if (viewWallet(wallet).totalPoints < points) throw new BillingError("insufficient_points", `积分不足，本次${toolName}需要 ${points} 积分。`);
    const monthlyUsed = Math.min(Math.max(0, sumPoints(viewWallet(wallet).monthlyPoints, -(wallet.heldMonthlyPoints ?? 0))), points);
    const next = { ...wallet, monthlyPoints: sumPoints(wallet.monthlyPoints, -monthlyUsed), paidPoints: sumPoints(wallet.paidPoints, -points, monthlyUsed) };
    await tx.update(billingWallet).set({ paidPoints: next.paidPoints, monthlyPoints: next.monthlyPoints, updatedAt: new Date() }).where(eq(billingWallet.userId, userId));
    const usageId = randomUUID();
    await tx.insert(billingLedger).values({
      id: randomUUID(), userId, kind: "tool_charge", pointsDelta: -points,
      paidPointsAfter: next.paidPoints, monthlyPointsAfter: next.monthlyPoints,
      referenceType: "agent_usage", referenceId: usageId, idempotencyKey,
      metadata: { toolName, runId: runId ?? null, paidPoints: sumPoints(points, -monthlyUsed), monthlyPoints: monthlyUsed, monthlyExpiresAt: wallet.monthlyExpiresAt },
    });
    await tx.insert(agentUsage).values({
      id: usageId, userId, runId: runId ?? null, toolName, status: "reserved", points,
      idempotencyKey,
      chargedCostRmbFen: Math.ceil(points * 10),
      metadata: {
        billingVersion: 2,
        reservation: { monthlyPoints: monthlyUsed, paidPoints: sumPoints(points, -monthlyUsed), monthlyExpiresAt: wallet.monthlyExpiresAt },
      },
    });
    return { charged: points, wallet: viewWallet(next), usageId };
  });
}

/** Legacy direct-provider tools reserve by debiting; restore their original buckets on failure. */
export async function refundFailedAgentTool(usageId: string) {
  return getDatabase().transaction(async tx => {
    const [usage] = await tx.select().from(agentUsage).where(eq(agentUsage.id, usageId)).for("update").limit(1);
    if (!usage || usage.status !== "reserved") return;
    const metadata = usage.metadata as { reservation?: { paidPoints?: number; monthlyPoints?: number; monthlyExpiresAt?: string | null } } | null;
    const reservation = metadata?.reservation;
    if (!reservation || reservation.paidPoints == null || reservation.monthlyPoints == null) throw new Error("工具扣费缺少原分桶依据。");
    const wallet = await lockWallet(tx, usage.userId);
    const expiry = reservation.monthlyExpiresAt ? new Date(reservation.monthlyExpiresAt) : null;
    const monthly = expiry && +expiry > +(wallet.dbNow ?? Date.now()) ? reservation.monthlyPoints : 0;
    if (monthly && wallet.monthlyPoints > 0 && wallet.monthlyExpiresAt?.getTime() !== expiry!.getTime()) throw new Error("月卡有效期已变化，工具退款需要对账。");
    const paidPoints = sumPoints(wallet.paidPoints, reservation.paidPoints);
    const monthlyPoints = sumPoints(wallet.monthlyPoints, monthly);
    await tx.update(billingWallet).set({ paidPoints, monthlyPoints, monthlyExpiresAt: monthly ? expiry : wallet.monthlyExpiresAt, updatedAt: new Date() }).where(eq(billingWallet.userId, usage.userId));
    await tx.insert(billingLedger).values({
      id: randomUUID(), userId: usage.userId, kind: "tool_refund", pointsDelta: sumPoints(reservation.paidPoints, monthly),
      paidPointsAfter: paidPoints, monthlyPointsAfter: monthlyPoints, referenceType: "agent_usage", referenceId: usage.id,
      idempotencyKey: `agent_tool:failed:${usage.id}`, metadata: { paidPoints: reservation.paidPoints, monthlyPoints: monthly, expiredPoints: sumPoints(reservation.monthlyPoints, -monthly) },
    });
    await tx.update(agentUsage).set({ status: "failed", points: 0, chargedCostRmbFen: 0, finalizedAt: new Date(),
      metadata: { ...metadata, settlement: { toolPoints: 0, tokenPoints: 0, settledTokenPoints: 0 } } }).where(eq(agentUsage.id, usage.id));
  });
}

/** Creates a usage record for a pure conversation. It has no fixed tool fee;
 * the finalizer adds only the measured token charge after the model returns. */
export async function createAgentUsage(input: { userId: string; toolName: string; idempotencyKey: string; runId?: string }) {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const [existing] = await tx.select({ id: agentUsage.id })
      .from(agentUsage)
      .where(eq(agentUsage.idempotencyKey, input.idempotencyKey))
      .limit(1);
    if (existing) return existing.id;
    const id = randomUUID();
    await tx.insert(agentUsage).values({
      id,
      userId: input.userId,
      runId: input.runId ?? null,
      toolName: input.toolName,
      status: "reserved",
      points: 0,
      idempotencyKey: input.idempotencyKey,
      chargedCostRmbFen: 0,
      metadata: { billingVersion: 3, reservation: { toolPoints: 0 } },
    });
    return id;
  });
}

export async function listUsage(userId: string, limit = 40) {
  const rows = await getDatabase().select({
    id: agentUsage.id, toolName: agentUsage.toolName, status: agentUsage.status, points: agentUsage.points,
    inputTokens: agentUsage.inputTokens, outputTokens: agentUsage.outputTokens, cachedInputTokens: agentUsage.cachedInputTokens,
    upstreamCostRmbFen: agentUsage.upstreamCostRmbFen, chargedCostRmbFen: agentUsage.chargedCostRmbFen,
    metadata: agentUsage.metadata, createdAt: agentUsage.createdAt,
  }).from(agentUsage).where(eq(agentUsage.userId, userId)).orderBy(desc(agentUsage.createdAt)).limit(Math.max(1, Math.min(limit, 100)));
  return rows.map((row) => {
    const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata as Record<string, unknown> : {};
    const settlement = metadata.settlement && typeof metadata.settlement === "object" ? metadata.settlement as Record<string, unknown> : {};
    return {
      ...row,
      toolFeePoints: Number.isFinite(Number(settlement.toolPoints)) ? Number(settlement.toolPoints) : (row.toolName === "solve_schedule" ? 1 : 0),
      tokenPoints: Number.isFinite(Number(settlement.tokenPoints)) ? Number(settlement.tokenPoints) : null,
      createdAt: row.createdAt.toISOString(),
      upstreamCostRmb: row.upstreamCostRmbFen == null ? null : row.upstreamCostRmbFen / 100,
      chargedCostRmb: row.chargedCostRmbFen == null ? null : row.chargedCostRmbFen / 100,
    };
  });
}

export async function finalizeAgentUsage(input: {
  usageId: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  upstreamCostRmbFen?: number | null;
  chargedCostRmbFen?: number | null;
  chargedPoints?: number;
  metadata?: Record<string, unknown>;
}) {
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const [usage] = await tx.select().from(agentUsage)
      .where(eq(agentUsage.id, input.usageId))
      .for("update")
      .limit(1);
    if (!usage) return null;
    if (usage.status === "completed" || usage.status === "completed_unsettled" || usage.status === "failed") return usage.id;

    await ensureWallet(tx, usage.userId);
    const wallet = await lockWallet(tx, usage.userId);

    // Tool usage already contains its fixed fee (solve_schedule: 1 point).
    // Token points are additional and are never used to refund that tool fee.
    const toolPoints = Math.max(0, usage.points);
    const tokenPoints = Math.max(0, roundPoints(input.chargedPoints ?? 0));
    const available = viewWallet(wallet).totalPoints;
    const settledTokenPoints = Math.min(tokenPoints, available);
    const unsettledPoints = sumPoints(tokenPoints, -settledTokenPoints);
    let next = { ...wallet };

    const monthlyUsed = Math.min(Math.max(0, sumPoints(viewWallet(next).monthlyPoints, -(next.heldMonthlyPoints ?? 0))), settledTokenPoints);
    next = { ...next, monthlyPoints: sumPoints(next.monthlyPoints, -monthlyUsed), paidPoints: sumPoints(next.paidPoints, -settledTokenPoints, monthlyUsed) };

    if (settledTokenPoints > 0) {
      await tx.update(billingWallet).set({
        paidPoints: next.paidPoints,
        monthlyPoints: next.monthlyPoints,
        updatedAt: new Date(),
      }).where(eq(billingWallet.userId, usage.userId));
      await tx.insert(billingLedger).values({
        id: randomUUID(),
        userId: usage.userId,
        kind: "token_settlement",
        pointsDelta: -settledTokenPoints,
        paidPointsAfter: next.paidPoints,
        monthlyPointsAfter: next.monthlyPoints,
        referenceType: "agent_usage",
        referenceId: usage.id,
        idempotencyKey: `agent_usage:settlement:${usage.id}`,
        metadata: { toolPoints, tokenPoints, settledTokenPoints, unsettledPoints,
          paidPoints: sumPoints(settledTokenPoints, -monthlyUsed), monthlyPoints: monthlyUsed, monthlyExpiresAt: wallet.monthlyExpiresAt },
      }).onConflictDoNothing({ target: billingLedger.idempotencyKey });
    }

    const metadata: Record<string, unknown> = {
      ...input.metadata,
      settlement: {
        toolPoints,
        tokenPoints,
        settledTokenPoints,
        settledPoints: sumPoints(toolPoints, settledTokenPoints),
        unsettledPoints,
        chargedCostRmbFen: input.chargedCostRmbFen ?? null,
      },
    };
    const [row] = await tx.update(agentUsage).set({
      status: unsettledPoints > 0 ? "completed_unsettled" : "completed",
      points: sumPoints(toolPoints, settledTokenPoints),
      inputTokens: input.inputTokens ?? null,
      outputTokens: input.outputTokens ?? null,
      cachedInputTokens: input.cachedInputTokens ?? null,
      upstreamCostRmbFen: input.upstreamCostRmbFen ?? null,
      chargedCostRmbFen: new Decimal(sumPoints(toolPoints, settledTokenPoints)).mul(POINT_VALUE_RMB).mul(100).toNumber(),
      metadata,
      finalizedAt: new Date(),
    }).where(eq(agentUsage.id, usage.id)).returning({ id: agentUsage.id });
    return row?.id ?? null;
  });
}

export async function issueGiftCdk(userId: string, points: number) {
  if (points !== 50 && points !== 110) throw new BillingError("invalid_cdk", "目前只可生成 50 或 110 积分赠送码。");
  const code = randomCdk();
  const cdkId = randomUUID();
  const db = getDatabase();
  const wallet = await db.transaction(async (tx) => {
    await ensureWallet(tx, userId);
    const current = await lockWallet(tx, userId);
    if (sumPoints(current.paidPoints, -(current.heldPaidPoints ?? 0)) < points) throw new BillingError("insufficient_points", "赠送码只能使用可用永久积分生成，当前永久积分不足。");
    const paidPoints = sumPoints(current.paidPoints, -points);
    await tx.update(billingWallet).set({ paidPoints, updatedAt: new Date() }).where(eq(billingWallet.userId, userId));
    await tx.insert(billingCdk).values({ id: cdkId, codeHash: hashCdk(code), issuerUserId: userId, points });
    await tx.insert(billingLedger).values({
      id: randomUUID(), userId, kind: "cdk_issue", pointsDelta: -points,
      paidPointsAfter: paidPoints, monthlyPointsAfter: current.monthlyPoints,
      referenceType: "billing_cdk", referenceId: cdkId, idempotencyKey: `cdk:issue:${cdkId}`,
    });
    return viewWallet({ ...current, paidPoints });
  });
  return { code, points, wallet, note: "兑换码只显示这一次，请自行保存并交给接收者。" };
}

export async function redeemGiftCdk(userId: string, code: string) {
  if (!validCdk(code)) throw new BillingError("invalid_cdk", "兑换码格式无效。");
  const db = getDatabase();
  return db.transaction(async (tx) => {
    const [cdk] = await tx.select().from(billingCdk).where(eq(billingCdk.codeHash, hashCdk(code))).for("update").limit(1);
    if (!cdk) throw new BillingError("invalid_cdk", "兑换码不存在，请检查后重试。");
    // Use the database clock after acquiring the row lock, so delayed requests
    // and application-host clock skew cannot redeem an expired code.
    const clock = await tx.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
    const now = new Date(clock.rows[0].now);
    const availability = cdkAvailability(cdk, now);
    if (availability === "revoked") throw new BillingError("invalid_cdk", "兑换码已作废，请联系发放方。");
    if (availability === "redeemed") throw new BillingError("invalid_cdk", "兑换码已被使用，不能重复兑换。");
    if (availability === "expired") throw new BillingError("invalid_cdk", "兑换码已过期，请联系发放方。");
    if (availability === "scheduled") throw new BillingError("invalid_cdk", "兑换码尚未到启用时间，请稍后再试。");
    if (availability !== "issued") throw new BillingError("invalid_cdk", "兑换码当前不可用。");
    await ensureWallet(tx, userId);
    const current = await lockWallet(tx, userId);
    const paidPoints = sumPoints(current.paidPoints, cdk.points);
    await tx.update(billingWallet).set({ paidPoints, updatedAt: new Date() }).where(eq(billingWallet.userId, userId));
    await tx.update(billingCdk).set({ status: "redeemed", redeemerUserId: userId, redeemedAt: new Date() }).where(eq(billingCdk.id, cdk.id));
    await tx.insert(billingLedger).values({
      id: randomUUID(), userId, kind: "cdk_redeem", pointsDelta: cdk.points,
      paidPointsAfter: paidPoints, monthlyPointsAfter: current.monthlyPoints,
      referenceType: "billing_cdk", referenceId: cdk.id, idempotencyKey: `cdk:redeem:${cdk.id}`,
    });
    return { points: cdk.points, wallet: viewWallet({ ...current, paidPoints }) };
  });
}
