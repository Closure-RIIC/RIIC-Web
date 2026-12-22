import { randomUUID } from "node:crypto";
import type { OperBoxEntry } from "@riic/arknights-domain/types";
import type { ScheduleInput } from "@riic/agent-tools-arknights/schedule";
import { runPlan } from "@riic/platform-server/infra";
import { toPublicPlanData } from "@riic/platform-server/public-plan";
import { createRequestId } from "@riic/platform-server/api-contract";
import { chargeAgentTool, refundFailedAgentTool } from "@/server/billing/service";
import { SOLVE_TOOL_POINTS } from "@/server/billing/config";
import { projectPlanResult, saveAgentPlanArtifact } from "./plan-artifact.ts";
import { scheduleGoldBalance } from "../../agent-plan-production.ts";
import type { AgentScheduleContext } from "./schedule-context.ts";

const SOLVE_TIMEOUT_MS = 180_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function executeDirectSolveSchedule(
  userId: string,
  settings: ScheduleInput,
  prepared: {
    presetLabel: string;
    layout: Parameters<typeof projectPlanResult>[1];
    operbox: OperBoxEntry[];
    sourceName: string;
    boxSource: "skland" | "maa" | "sample";
    rotation: NonNullable<ScheduleInput["rotation"]>;
    fiammettaEnable: boolean;
    dataOwnerTag: string | null;
    recipes: unknown[];
    tradeOrders: unknown[];
    scenario: string;
    scenarioNote: string;
  },
  options: { gatewayBilling?: boolean; scheduleContext?: AgentScheduleContext },
) {
  const runId = randomUUID();
  const billing = options.gatewayBilling ? null : await chargeAgentTool({
    userId,
    toolName: "solve_schedule",
    points: SOLVE_TOOL_POINTS,
    idempotencyKey: `solve_schedule:${runId}`,
    runId,
  });
  try {
    const runResult = await withTimeout(
      runPlan({
        layout: prepared.layout,
        operbox: prepared.operbox,
        sourceName: prepared.sourceName,
        rotation: prepared.rotation,
        fiammettaEnable: prepared.fiammettaEnable,
        dataOwnerTag: prepared.dataOwnerTag,
      }),
      SOLVE_TIMEOUT_MS,
      `求解超时（${SOLVE_TIMEOUT_MS / 1000} 秒），请稍后重试或改用示例 Box。`,
    );
    const publicResult = toPublicPlanData(
      runResult,
      { layoutLabel: prepared.presetLabel, sourceName: prepared.sourceName, layout: prepared.layout },
      createRequestId(),
    );
    const projected = projectPlanResult(publicResult, prepared.layout);
    const workbenchSession = {
      presetLabel: prepared.presetLabel,
      layout: prepared.layout,
      operbox: prepared.operbox,
      sourceName: prepared.sourceName,
      boxSource: prepared.boxSource,
      rotationProfile: prepared.rotation,
      fiammettaEnabled: prepared.fiammettaEnable,
      result: publicResult,
      activeShift: 0,
    };
    const artifactId = await saveAgentPlanArtifact(
      userId,
      projected,
      {
        layoutPreset: prepared.presetLabel,
        boxSource: prepared.boxSource,
        factoryRecipes: prepared.recipes as Parameters<typeof saveAgentPlanArtifact>[2]["factoryRecipes"],
        tradeOrders: prepared.tradeOrders as Parameters<typeof saveAgentPlanArtifact>[2]["tradeOrders"],
        operatorCount: prepared.operbox.length,
      },
      workbenchSession,
      options.scheduleContext?.conversationId,
    );
    options.scheduleContext?.remember(artifactId);
    return {
      solved: true,
      artifactId,
      goldBalance: scheduleGoldBalance(publicResult),
      defaultsApplied: {
        layoutPreset: prepared.presetLabel,
        boxSource: prepared.boxSource,
        rotation: prepared.rotation,
        scenario: prepared.scenario,
        scenarioNote: prepared.scenarioNote,
      },
      factoryRecipes: prepared.recipes,
      tradeOrders: prepared.tradeOrders,
      boxSource: prepared.boxSource,
      operatorCount: prepared.operbox.length,
      billing: billing ? { pointsCharged: billing.charged, usageId: billing.usageId, remainingPoints: billing.wallet.totalPoints } : { pendingSettlement: true },
      workbenchSession,
      plan: projected,
    };
  } catch (error) {
    if (billing?.usageId) await refundFailedAgentTool(billing.usageId);
    throw error;
  }
}
