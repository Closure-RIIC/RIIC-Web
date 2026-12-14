import "@tanstack/react-start/server-only";

import { createRequestId } from "@riic/platform-server/api-contract";
import { getSampleOperbox, runPlan } from "@riic/platform-server/infra";
import { toPublicPlanData } from "@riic/platform-server/public-plan";
import { loadInventorySnapshot, loadStatusSnapshot } from "@riic/platform-server/skland/adapter";
import { activeSklandAccount, readSklandAccountStore } from "@riic/platform-server/skland/http";
import { sklandDataOwnerTag } from "@riic/platform-server/skland/session";
import { getMaaOperboxSnapshot, listSavedPlans } from "@riic/platform-server/workspace";
import { registerMessages } from "@riic/arknights-domain/i18n/localize";
import englishNames from "@riic/arknights-domain/generated/operator-english-names.json" with { type: "json" };
import pinyinNames from "@riic/arknights-domain/generated/arkntools/operator-pinyin.json" with { type: "json" };
import type { ArknightsToolDependencies } from "@riic/agent-tools-arknights";

import healthAdviceMessages from "../../../messages/zh-CN/AK_account_health_advice.json" with { type: "json" };
import trainingPlannerDataJson from "../../generated/training-planner-data.json" with { type: "json" };
import { buildHealthAdvice, holdsDurinGroup } from "../../account-health-advice.ts";
import { extractAccountHealthInput } from "../../account-health-input.ts";
import { operatorMatchesQuery } from "../../building-rooms.ts";
import { loadMessages } from "../../i18n/messages.ts";
import { calculateMastery, formatMasteryTime, isSupportedMasteryTarget, MASTERY_ENVIRONMENTS, normalizeMasteryBox } from "../../mastery.ts";
import { masteryInstructions } from "../../mastery-presentation.ts";
import { BUILDING_SKILL_CATALOG, OPERATOR_CATALOG, operatorBuildingSkillList } from "../../operatorPortraits.ts";
import { calculateRecruitment, RECRUITMENT_SOURCE, RECRUITMENT_TAGS } from "../../recruitment.ts";
import { calculateTrainingPlan, defaultTrainingGoal, type TrainingPlannerData } from "../../training-planner.ts";
import { SOLVE_TOOL_POINTS } from "../billing/config.ts";
import { chargeAgentTool, refundFailedAgentTool } from "../billing/service.ts";
import { latestGameReport } from "../game-report-store.ts";
import { observeMasteryEnvironment } from "./mastery-environment.ts";
import { projectPlanResult, saveAgentPlanArtifact, getAgentPlanArtifact } from "./plan-artifact.ts";
import { agentKnowledgePort } from "./knowledge-source.ts";
import type { AgentResourcePolicy } from "./resource-policy.ts";

registerMessages("zh-CN", { AK_account_health_advice: healthAdviceMessages });

async function activeAccount(userId: string) {
  return activeSklandAccount(await readSklandAccountStore(userId));
}

/**
 * Host composition root for `@riic/agent-tools-arknights`: every capability the toolsets need
 * (Skland, MAA workspace, solver, artifact store, knowledge corpus, game report) is injected here
 * and nowhere else. Token billing is settled by the gateway run, so there is no per-call solve charge.
 */
export function createArknightsDependencies(options: { resources?: AgentResourcePolicy }): ArknightsToolDependencies {
  return {
    domain: {
      mastery: {
        environments: MASTERY_ENVIRONMENTS,
        isSupportedTarget: isSupportedMasteryTarget,
        normalizeBox: normalizeMasteryBox,
        calculate: input => calculateMastery(input) as never,
        async present(plan) {
          // Agent tool output uses canonical Chinese independently of page requests.
          await loadMessages("zh-CN", ["mastery_presentation"]);
          return { totalTime: formatMasteryTime(plan.totalSeconds), instructions: masteryInstructions(plan as never, "zh-CN") };
        },
        observeEnvironment: observeMasteryEnvironment,
      },
      recruitment: {
        tags: RECRUITMENT_TAGS.map(tag => ({ id: String(tag.id), zh: tag.zh })),
        source: RECRUITMENT_SOURCE,
        calculate: (tagIds, minutes, personalPool) =>
          calculateRecruitment(tagIds.map(Number), minutes, personalPool).map(result => ({
            ...result,
            missingCount: result.missingCount ?? undefined,
            tags: result.tags.map(String),
          })),
      },
      training: {
        data: trainingPlannerDataJson as unknown as TrainingPlannerData as never,
        defaultGoal: defaultTrainingGoal as never,
        calculate: calculateTrainingPlan as never,
      },
      catalog: {
        operators: OPERATOR_CATALOG,
        buildingSkillCatalog: BUILDING_SKILL_CATALOG,
        operatorBuildingSkillList,
        operatorMatchesQuery: (name, skillIds, needle, skillById, english, pinyin) =>
          operatorMatchesQuery(name, skillIds, needle, skillById as never, english, pinyin),
      },
      health: {
        extractInput: extractAccountHealthInput as never,
        buildAdvice: (health, holdsDurin) => buildHealthAdvice(health as never, holdsDurin, "zh-CN") as never,
        holdsDurinGroup: holdsDurinGroup as never,
      },
    },
    skland: {
      async loadStatus(userId) {
        const account = await activeAccount(userId);
        if (!account) return null;
        const { snapshot } = await loadStatusSnapshot(account.session);
        return { snapshot, dataOwnerTag: sklandDataOwnerTag(account.session.userId) };
      },
      async loadInventory(userId) {
        const account = await activeAccount(userId);
        if (!account) return null;
        const { inventory } = await loadInventorySnapshot(account.session);
        return { items: inventory.items, fetchedAt: inventory.fetchedAt };
      },
    },
    workspace: {
      getMaaOperbox: getMaaOperboxSnapshot,
      getSampleOperbox: async () => {
        const sample = await getSampleOperbox();
        return { operbox: sample.operbox, sourceName: sample.sourceName } as never;
      },
      listSavedPlans: async userId => ({ plans: (await listSavedPlans(userId)).plans as never }),
      latestGameReport: async userId => {
        const record = await latestGameReport(userId);
        return record ? { days: record.days, createdAt: record.createdAt } : null;
      },
    },
    solver: {
      runPlan: input => runPlan(input as never),
      toPublicPlan: (runResult, meta) => toPublicPlanData(runResult as never, meta, createRequestId()),
      projectPlan: (publicResult, layout) => projectPlanResult(publicResult as never, layout) as never,
    },
    artifacts: {
      save: (userId, plan, meta, session, conversationId) =>
        saveAgentPlanArtifact(userId, plan as never, meta, session as never, conversationId),
      load: (id, userId) => getAgentPlanArtifact(id, userId) as never,
    },
    knowledge: agentKnowledgePort(options.resources),
    billing: {
      async charge({ userId, runId }) {
        const result = await chargeAgentTool({
          userId,
          toolName: "solve_schedule",
          points: SOLVE_TOOL_POINTS,
          idempotencyKey: `solve_schedule:${runId}`,
          runId,
        });
        return { charged: result.charged, usageId: result.usageId, remainingPoints: result.wallet.totalPoints };
      },
      refund: usageId => refundFailedAgentTool(usageId),
    },
    solvePoints: SOLVE_TOOL_POINTS,
    // Expire suspended confirmation cards before `recoverAgentRuns` (15m) sweeps reserved runs.
    confirmationTtlMs: 10 * 60_000,
  };
}

export { englishNames, pinyinNames };
