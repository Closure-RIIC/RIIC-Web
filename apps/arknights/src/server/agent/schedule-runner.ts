import "@tanstack/react-start/server-only";
import { createHash } from "node:crypto";
import { createRequestId, PublicApiError } from "@riic/platform-server/api-contract";
import { getDatabasePool } from "@riic/platform-server/db";
import { runPlan } from "@riic/platform-server/infra";
import { toPublicPlanData } from "@riic/platform-server/public-plan";
import { createSolverHttpClient, SolverHttpError } from "@riic/platform-server/solver-http-client";
import { activeAgentPolicies, beginAgentRun, beginToolCharge, finishToolCharge, recordFilterEvent, settleAgentRun } from "../billing/agent-accounting.ts";
import { AgentFilterError, compileFilterPolicy, type FilterPolicy } from "./filter-policy.ts";
import { openSchedulePayload, sealSchedulePayload } from "./schedule-payload.ts";
import { projectPlanResult, saveAgentPlanArtifact } from "./plan-artifact.ts";
import { scheduleGoldBalance } from "./schedule-context.ts";
import { recoverTask, recoverTaskCancellation, TaskRetryError, type TaskRunner } from "./tasks.ts";
import type { prepareSchedule } from "./tools.ts";

type Prepared = { input: Awaited<ReturnType<typeof prepareSchedule>>; points: number };
type Execution = Prepared & { runId: string; chargeId: string; filter: FilterPolicy; filterVersion?: string; jobId?: string };
type Output = ReturnType<typeof toPublicPlanData>;
type Runner = TaskRunner<Prepared, Execution, Output>;

function scheduleJobIdentity(taskId: string) {
  const attempt = 1;
  return { taskId, attempt, clientJobKey: `task:${taskId}:attempt:${attempt}` };
}

export function scheduleRunner(prepare: Runner["prepare"]): Runner {
  return {
    prepare,
    persist(execution, { scope, id }) {
      return { ...execution, input: sealSchedulePayload(scope[0], id, execution.input) };
    },
    restore(stored, { scope, id }) {
      const execution = stored as Execution;
      return { ...execution, input: openSchedulePayload<Prepared["input"]>(scope[0], id, execution.input) };
    },
    async reserve(tx, { input, points }, { scope, thread, id }) {
      const { rates, filter } = await activeAgentPolicies(tx);
      if (rates.policy.toolPoints !== points) {
        throw new PublicApiError("AIC-REQ-1001", { message: "求解费率已变化，请重新生成确认卡。" });
      }
      const runId = await beginAgentRun({
        userId: scope[0], conversationId: thread, idempotencyKey: "schedule:" + id,
        requestHash: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
        rates, filterVersion: filter.id,
      }, tx);
      const chargeId = await beginToolCharge(runId, id, "solve_schedule", tx);
      return { runId, chargeId, input, points, filter: filter.policy, filterVersion: filter.id };
    },
    async run({ input, filter, filterVersion, runId, jobId }, { id, scope }, signal, onJobSubmitted, withCancellation) {
      const { layout, operbox, sourceName, rotation, fiammettaEnable, dataOwnerTag } = input;
      const result = await runPlan({ layout, operbox, sourceName, rotation, fiammettaEnable, dataOwnerTag }, {
        runId: id, ...scheduleJobIdentity(id), resumeJobId: jobId, signal, onJobSubmitted, withCancellation,
      });
      const output = toPublicPlanData(result, { layoutLabel: input.presetLabel, sourceName, layout }, createRequestId());
      try {
        compileFilterPolicy(filter).assert(JSON.stringify(output));
      } catch (error) {
        if (error instanceof AgentFilterError) {
          try {
            const version = filterVersion ?? (await getDatabasePool().query(
              "SELECT filter_version FROM app.agent_run WHERE id=$1", [runId])).rows[0]?.filter_version;
            if (!version) throw new Error("Missing schedule filter policy version", { cause: error });
            await recordFilterEvent({ requestId: runId, userId: scope[0], version,
              stage: "tool_output", ruleIds: error.ruleIds });
          } catch (cause) { throw new TaskRetryError("Schedule filter audit is unavailable", { cause }); }
        }
        throw error;
      }
      return output;
    },
    async cancel(jobId, { id }) {
      const solver = createSolverHttpClient({ defaultTimeoutMs: 5_000 });
      try {
        const job = await solver.cancelJob(jobId, { expectedIdentity: scheduleJobIdentity(id) });
        if (job?.status === "queued" || job?.status === "running") {
          throw new TaskRetryError("Solver cancellation is pending");
        }
      } catch (error) {
        if (!(error instanceof SolverHttpError && error.code === "JOB_IDENTITY_MISMATCH")) throw error;
      }
    },
    async commit(tx, { input, runId, chargeId, points }, output, { scope, thread }) {
      const { presetLabel, layout, operbox, sourceName, rotation, fiammettaEnable, boxSource,
        boxSourceNote, scenario, scenarioNote, recipes, tradeOrders } = input;
      const plan = projectPlanResult(output, layout);
      const session = {
        presetLabel, layout, operbox, sourceName, boxSource,
        rotationProfile: rotation, fiammettaEnabled: fiammettaEnable, result: output, activeShift: 0,
      };
      const meta = { layoutPreset: presetLabel, boxSource, factoryRecipes: recipes, tradeOrders, operatorCount: operbox.length };
      if (!await finishToolCharge(chargeId, true, tx)) throw new Error("Reservation already closed");
      const artifactId = await saveAgentPlanArtifact(tx, scope, plan, meta, session, thread);
      await settleAgentRun(runId, "completed", tx);
      return {
        solved: true, artifactId, ...meta, goldBalance: scheduleGoldBalance(output),
        defaultsApplied: { layoutPreset: presetLabel, boxSource, boxSourceNote, rotation, scenario, scenarioNote },
        billing: { pointsCharged: points, usageId: runId },
      };
    },
    async release(tx, { runId }) {
      await settleAgentRun(runId, "failed", tx);
    },
  };
}

export async function recoverScheduleTasks() {
  const pool = getDatabasePool();
  const runner = scheduleRunner(async () => { throw new Error("Recovery cannot create a new approval"); });
  // Pre-migration in-flight operations have no immutable input. Never resubmit them.
  await pool.query(`UPDATE app.agent_task_run SET state='failed',updated_at=now()
    WHERE kind='schedule' AND state='running' AND execution IS NULL AND updated_at < now()-interval '15 minutes'`);
  await pool.query("DELETE FROM app.agent_plan_artifact WHERE expires_at <= now()");
  await pool.query(`DELETE FROM app.agent_task_run WHERE kind IN ('schedule','choice')
    AND state<>'running' AND execution IS NULL AND created_at < now()-interval '7 days'`);
  const [cancelled, recovered] = await Promise.allSettled([
    recoverTaskCancellation(pool, runner),
    recoverTask(pool, runner),
  ]);
  if (cancelled.status === "rejected") throw cancelled.reason;
  if (recovered.status === "rejected") throw recovered.reason;
  return recovered.value;
}
