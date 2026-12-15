import "@tanstack/react-start/server-only";
import { getDatabasePool } from "@riic/platform-server/db";
import { PublicApiError } from "@riic/platform-server/api-contract";
import type { AgentResumeRequest, AgentSuspendedPayload } from "@riic/contracts/agent";
import type { PoolClient } from "pg";
import type { AgentModelId } from "../../agent-models.ts";
import { AgentAccountingError, billingTransaction, resumeAgentBilling, suspendAgentBilling } from "../billing/agent-accounting.ts";
import { getAgentCheckpointer } from "./checkpointer.ts";
import { getAgentPlanArtifact } from "./plan-artifact.ts";

export type TaskOwner = {
  userId: string;
  conversationId: string;
  modelId: AgentModelId;
  planArtifactIds: string[];
  gateway: boolean;
};

type Task = TaskOwner & { actionId: string; status: string; expired: boolean };

function closed() {
  return new PublicApiError("AIC-PLAN-3005", { message: "确认操作已提交或已过期，请勿重复提交。" });
}

export async function readPendingTask(id: string, userId: string, gateway: boolean) {
  const { rows: [task] } = await getDatabasePool().query<Task>(
    `SELECT user_id AS "userId",conversation_id AS "conversationId",model_id AS "modelId",gateway,
       plan_artifact_ids AS "planArtifactIds", action_id AS "actionId",status,expires_at<=clock_timestamp() AS expired
       FROM app.agent_task_run WHERE id=$1 AND user_id=$2 AND gateway=$3`, [id, userId, gateway]);
  if (!task) throw new PublicApiError("AIC-DATA-8004", { message: "未找到对应的待确认任务。" });
  if (task.status !== "suspended" || task.expired) throw closed();
  return task;
}

export async function suspendTask(owner: TaskOwner, payload: AgentSuspendedPayload) {
  await billingTransaction(async client => {
    if (owner.gateway) await suspendAgentBilling(client, payload.taskRunId);
    const saved = await client.query(
      `INSERT INTO app.agent_task_run AS t
       (id,user_id,conversation_id,gateway,model_id,plan_artifact_ids,action_id,status,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'suspended',$8)
       ON CONFLICT(id) DO UPDATE SET action_id=excluded.action_id,status='suspended',expires_at=excluded.expires_at,
         plan_artifact_ids=excluded.plan_artifact_ids,updated_at=now()
       WHERE t.status='running' AND t.user_id=excluded.user_id AND t.gateway=excluded.gateway
         AND NOT t.decisions @> jsonb_build_array(jsonb_build_object('actionId',excluded.action_id))`,
      [payload.taskRunId, owner.userId, owner.conversationId, owner.gateway, owner.modelId,
        JSON.stringify(owner.planArtifactIds), payload.toolCallId, payload.expiresAt]);
    if (!saved.rowCount) throw closed();
  });
}

/** A failed claim rolls back the tool reservation and leaves the checkpoint untouched. */
export async function claimTask(id: string, task: Task, resume: AgentResumeRequest, payload: AgentSuspendedPayload) {
  if (payload.taskRunId !== id || payload.toolCallId !== task.actionId || (resume.toolCallId && resume.toolCallId !== task.actionId)) throw closed();
  try {
    await billingTransaction(async client => {
      if (task.gateway) await resumeAgentBilling(client, id, task.userId,
        resume.decision !== "cancel" && payload.toolName === "solve_schedule" ? task.actionId : undefined);
      const result = await client.query(
        `UPDATE app.agent_task_run SET status='running',updated_at=now(),
           decisions=decisions || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
             'key',$4::text,'actionId',$3::text,'decision',$5::text,'patch',$7::jsonb)))
         WHERE id=$1 AND user_id=$2 AND status='suspended' AND action_id=$3 AND expires_at>clock_timestamp()
           AND (jsonb_array_length(decisions)=0 OR $6::boolean)
           AND NOT decisions @> jsonb_build_array(jsonb_build_object('key',$4::text))`,
        [id, task.userId, task.actionId, resume.idempotencyKey, resume.decision, Boolean(resume.toolCallId),
          resume.decision === "modify" ? JSON.stringify(resume.patch) : null]);
      if (!result.rowCount) throw closed();
    });
  } catch (error) {
    if (error instanceof AgentAccountingError) {
      if (error.code === "insufficient_points") throw new PublicApiError("AIC-BILLING-4101", { message: error.message });
      if (error.code === "run_closed") throw closed();
      if (error.code === "concurrency") throw new PublicApiError("AIC-PLAN-3005", { message: error.message });
    }
    throw error;
  }
}

export async function finishDirectTask(id: string, status: "completed" | "failed" | "cancelled") {
  await getDatabasePool().query("UPDATE app.agent_task_run SET status=$2,updated_at=now() WHERE id=$1 AND status='running'", [id, status]);
}

type Decision = {
  actionId: string;
  decision: AgentResumeRequest["decision"];
  patch?: AgentResumeRequest["patch"];
  output?: Record<string, unknown> & { artifactId: string };
};

/** Store only delivery metadata. Box and plan stay in the original, expiring, user-owned artifact. */
export async function recordTaskOutput(client: PoolClient, runId: string, actionId: string, output: unknown) {
  if (!output || typeof output !== "object" || !("artifactId" in output) || typeof output.artifactId !== "string") return;
  const summary = { ...output } as Record<string, unknown>;
  delete summary.plan;
  delete summary.workbenchSession;
  await client.query(
    `UPDATE app.agent_task_run SET decisions=jsonb_set(decisions,'{-1,output}',$3::jsonb),updated_at=now()
       WHERE id=$1 AND status='running' AND action_id=$2 AND decisions->-1->>'actionId'=$2`,
    [runId, actionId, JSON.stringify(summary)]);
}

export async function readTaskStatus(runId: string, userId: string) {
  const { rows: [task] } = await getDatabasePool().query<{
    status: string; actionId: string; conversationId: string; decisions: Decision[];
  }>(`SELECT CASE WHEN status='suspended' AND expires_at<=clock_timestamp() THEN 'expired' ELSE status END AS status,
      action_id AS "actionId",conversation_id AS "conversationId",decisions
      FROM app.agent_task_run WHERE id=$1 AND user_id=$2`, [runId, userId]);
  if (!task) throw new PublicApiError("AIC-DATA-8004", { message: "未找到对应的待确认任务。" });
  const outputs = [];
  for (const { actionId, output } of task.decisions) {
    if (!output) continue;
    const artifact = await getAgentPlanArtifact(output.artifactId, userId);
    if (artifact?.session && artifact.conversationId === task.conversationId) {
      outputs.push({ toolCallId: actionId, output: { ...output, plan: artifact.plan, workbenchSession: artifact.session } });
    }
  }
  let suspended: AgentSuspendedPayload | undefined;
  if (task.status === "suspended") {
    const saver = await getAgentCheckpointer();
    const checkpoint = await saver.get({ configurable: { thread_id: runId } });
    const pending = checkpoint?.channel_values.pending as { payload?: AgentSuspendedPayload } | undefined;
    if (pending?.payload?.taskRunId === runId && pending.payload.toolCallId === task.actionId) suspended = pending.payload;
  }
  return {
    status: task.status, actionId: task.actionId, outputs,
    decisions: task.decisions.map(({ actionId, decision, patch }) => ({ actionId, decision, ...(patch ? { patch } : {}) })),
    ...(suspended ? { suspended } : {}),
  };
}
