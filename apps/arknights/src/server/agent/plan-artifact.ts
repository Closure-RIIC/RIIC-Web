import "@tanstack/react-start/server-only";

import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { scopeId, type Scope } from "./cloud-store.ts";
import { and, eq } from "drizzle-orm";
import { openSchedulePayload, sealSchedulePayload } from "./schedule-payload.ts";

import { classifyStoredSavedPlanResult, toPublicPlanData } from "@riic/platform-server/public-plan";
import { getDatabase } from "@riic/platform-server/db";
import { agentPlanArtifact } from "@riic/platform-server/db/schema";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import { createAgentDailyProduction, type AgentDailyProduction } from "../../agent-plan-production.ts";

export interface AgentPlanShiftRoom {
  room: string;
  operators: string[];
}

export interface AgentPlanShift {
  shift: number;
  name: string;
  rooms: AgentPlanShiftRoom[];
}

export interface AgentPlanProjection {
  diagnosticId: string;
  durationMs: number;
  layoutLabel: string;
  operboxLabel: string;
  summary: Record<string, unknown>;
  dailyProduction: AgentDailyProduction | Record<string, unknown>;
  /** Efficiencies are diagnostic values, not daily product amounts. */
  efficiencies?: Record<string, unknown>;
  plans: AgentPlanShift[];
  trainingAdvice: {
    context: Record<string, unknown>;
    recommendations: unknown[];
    combinations: unknown[];
  } | null;
}

export interface AgentPlanMeta {
  layoutPreset: string;
  boxSource: string;
  factoryRecipes: string[];
  /** v2 起记录贸易站订单（gold=龙门商法 / originium=开采协力换合成玉）。 */
  tradeOrders?: string[];
  operatorCount: number;
}

export interface AgentPlanArtifactRecord {
  id: string;
  plan: AgentPlanProjection;
  /** v2 起附带完整工作台会话（求解结果 + 布局 + box），供工作台一键注入复用全部现有功能。 */
  session: AgentPlanSession | null;
  meta: AgentPlanMeta;
  createdAt: Date;
  conversationId: string | null;
}

/** 与前端 PersistedSessionV5 等价的注入载荷。 */
export interface AgentPlanSession {
  presetLabel: string;
  layout: unknown;
  operbox: unknown;
  sourceName: string | null;
  boxSource: string;
  rotationProfile: string;
  fiammettaEnabled: boolean;
  result: unknown;
  legacyResultRejected?: boolean;
  activeShift: number;
}

interface StoredArtifactV1 {
  projection: AgentPlanProjection;
  meta: AgentPlanMeta;
}

interface StoredArtifactV2 extends StoredArtifactV1 {
  version: 2;
  session: AgentPlanSession;
}

interface StoredArtifactV3 extends StoredArtifactV1 {
  version: 3;
  scope?: string;
  session: AgentPlanSession;
  conversationId: string;
}

const ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 求解器输出 → 使用计算器展示口径的排班与日均产出投影。 */
export function projectPlanResult(publicResult: ReturnType<typeof toPublicPlanData>, layout: BaseBlueprint): AgentPlanProjection {
  const { profile, schedule, trainingAdvice, durationMs, diagnosticId } = publicResult;
  const plans: AgentPlanShift[] = schedule.shifts.map((shift, shiftIndex) => ({
    shift: shiftIndex + 1,
    name: shift.name?.trim() || `班次 ${shiftIndex + 1}`,
    rooms: shift.rooms.map((room) => ({
      room: room.room_id,
      operators: room.slots
        .map((slot) => slot.operator)
        .filter((name): name is string => typeof name === "string" && name.trim().length > 0),
    })),
  }));
  return {
    diagnosticId,
    durationMs,
    layoutLabel: profile.layout_label,
    operboxLabel: profile.operbox_label,
    summary: profile.summary as unknown as Record<string, unknown>,
    dailyProduction: createAgentDailyProduction({ layout, schedule }),
    efficiencies: profile.rotation as unknown as Record<string, unknown>,
    plans,
    trainingAdvice: trainingAdvice
      ? {
          context: trainingAdvice.context as unknown as Record<string, unknown>,
          recommendations: trainingAdvice.recommendations.slice(0, 8),
          combinations: trainingAdvice.combinations.slice(0, 8),
        }
      : null,
  };
}

export async function saveAgentPlanArtifact(
  tx: PoolClient,
  scope: Scope,
  plan: AgentPlanProjection,
  meta: AgentPlanMeta,
  session: AgentPlanSession,
  conversationId: string,
): Promise<string> {
  const id = randomUUID();
  const artifact: StoredArtifactV3 = {
    version: 3, projection: plan, session, meta, conversationId, scope: scopeId(scope),
  };
  await tx.query(
    "INSERT INTO app.agent_plan_artifact(id,user_id,plan,meta,expires_at) VALUES ($1,$2,$3,$4,$5)",
    [id, scope[0], JSON.stringify(sealSchedulePayload(scope[0], id, artifact)), JSON.stringify(meta), new Date(Date.now() + ARTIFACT_TTL_MS)],
  );
  return id;
}

export async function getAgentPlanArtifact(id: string, userId: string): Promise<AgentPlanArtifactRecord | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const db = getDatabase();
  const rows = await db
    .select()
    .from(agentPlanArtifact)
    .where(and(eq(agentPlanArtifact.id, id), eq(agentPlanArtifact.userId, userId)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  if (row.expiresAt.getTime() <= Date.now()) {
    await db.delete(agentPlanArtifact).where(eq(agentPlanArtifact.id, id)).catch(() => undefined);
    return null;
  }
  const stored = openSchedulePayload<unknown>(userId, id, row.plan);
  let projection: AgentPlanProjection;
  let session: AgentPlanSession | null = null;
  let conversationId: string | null = null;
  if (stored && typeof stored === "object" && "projection" in stored) {
    const typed = stored as StoredArtifactV2 | StoredArtifactV3;
    projection = typed.projection;
    session = typed.session ?? null;
    if (typed.version === 3) {
      if (typed.scope) {
        const { agentScope } = await import("./cloud.ts");
        if (scopeId(await agentScope(userId)) !== typed.scope) return null;
      }
      conversationId = typed.conversationId;
    }
    if (session && session.result !== null && session.result !== undefined) {
      const classified = classifyStoredSavedPlanResult(session.result, session.rotationProfile);
      if (classified.kind === "valid") {
        session = { ...session, result: classified.result };
      } else if (classified.kind === "legacy_retired") {
        session = {
          ...session,
          result: null,
          legacyResultRejected: true,
          activeShift: 0,
        };
      } else {
        session = {
          ...session,
          result: null,
          activeShift: 0,
        };
      }
    }
  } else {
    projection = stored as AgentPlanProjection;
  }
  return {
    id: row.id,
    plan: projection,
    session,
    meta: row.meta as AgentPlanMeta,
    createdAt: row.createdAt,
    conversationId,
  };
}
