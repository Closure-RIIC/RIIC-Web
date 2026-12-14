import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { pause, resume, type Checkpoint, type Proposal } from "@riic/agent-core/runtime/approval";
import type { Scope } from "./cloud-store.ts";

const match = "user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4 AND thread_id=$5 AND task_id=$6 AND kind='schedule'";
const lease = "now() + interval '200 seconds'";
const lifetime = "now()-interval '7 days'";

export interface TaskKey {
  scope: Scope;
  thread: string;
  id: string;
}
type Claim<E> = TaskKey & { owner: string; execution: E; remaining: number };
type Status = { state: "pending" | "running" | "completed" | "failed" | "cancelled" | "unavailable"; result?: unknown };

// Preparation may read external account data. Only reserve and commit change
// financial state, and both run under the same row lock as the task transition.
export interface TaskRunner<P, E, O> {
  prepare(input: Proposal): Promise<P>;
  reserve(tx: PoolClient, prepared: P, key: TaskKey): Promise<E>;
  run(execution: E, key: TaskKey, signal: AbortSignal, submitted: (jobId: string) => Promise<void>): Promise<O>;
  commit(tx: PoolClient, execution: E, output: O, key: TaskKey): Promise<unknown>;
  release(tx: PoolClient, execution: E): Promise<void>;
}

function params({ scope, thread, id }: TaskKey) {
  return [...scope, thread, id];
}

async function transact<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    const value = await fn(tx);
    await tx.query("COMMIT");
    return value;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}

export async function propose(pool: Pool, scope: Scope, thread: string, input: Proposal) {
  const taskId = randomUUID();
  const checkpoint = await pause(taskId, input);
  await pool.query(`INSERT INTO app.agent_task_run
    (user_id,game_id,server_id,role_id,thread_id,task_id,state,checkpoint)
    VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)`, [...scope, thread, taskId, checkpoint]);
  return { taskId, confirmationRequired: true, proposal: input };
}

export async function taskStatus(db: Pool | PoolClient, key: TaskKey): Promise<Status> {
  const { rows: [task] } = await db.query<Status>(`SELECT state,result FROM app.agent_task_run
    WHERE ${match} AND created_at > ${lifetime}`, params(key));
  return task ?? { state: "unavailable" };
}

const clear = "lease_owner=NULL,lease_expires_at=NULL,execution=NULL,updated_at=now()";

async function execute<P, E, O>(pool: Pool, task: Claim<E>, runner: TaskRunner<P, E, O>): Promise<Status> {
  const args = [...params(task), task.owner];
  const owned = `${match} AND state='running' AND lease_owner=$7`;
  const submitted = async (jobId: string) => {
    const saved = await pool.query(`UPDATE app.agent_task_run
      SET execution=jsonb_set(execution,'{jobId}',to_jsonb($8::text)),updated_at=now()
      WHERE ${owned} AND (execution->>'jobId' IS NULL OR execution->>'jobId'=$8)`, [...args, jobId]);
    if (!saved.rowCount) throw new Error("Task ownership or solver job changed");
  };

  let output: O | undefined;
  const timeout = Math.min(180_000, Math.max(0, Math.floor(task.remaining)));
  if (timeout > 0) {
    const signal = AbortSignal.timeout(timeout);
    try {
      output = await runner.run(task.execution, task, signal, submitted);
      if (signal.aborted) output = undefined;
    } catch {
      // Missing/filtered/failed results are never billable. Commit errors below
      // are deliberately NOT caught here; a worker can reconcile the same job.
    }
  }

  return transact(pool, async tx => {
    const { rows: [current] } = await tx.query(`SELECT started_at > now()-interval '10 minutes' AS live
      FROM app.agent_task_run WHERE ${owned} FOR UPDATE`, args);
    if (!current) return taskStatus(tx, task);
    if (output === undefined || !current.live) {
      await runner.release(tx, task.execution);
      await tx.query(`UPDATE app.agent_task_run SET state='failed',${clear} WHERE ${owned}`, args);
      return { state: "failed" };
    }
    const result = await runner.commit(tx, task.execution, output, task);
    await tx.query(`UPDATE app.agent_task_run SET state='completed',result=$8,${clear}
      WHERE ${owned}`, [...args, JSON.stringify(result)]);
    return { state: "completed", result };
  });
}

export async function decide<P, E, O>(pool: Pool, key: TaskKey, patch: Proposal | null,
  runner: TaskRunner<P, E, O>): Promise<Status> {
  const args = params(key);
  if (patch === null) {
    return transact(pool, async tx => {
      const { rows: [task] } = await tx.query(`SELECT execution FROM app.agent_task_run
        WHERE ${match} AND state IN ('pending','running') FOR UPDATE`, args);
      if (!task) return taskStatus(tx, key);
      if (task.execution) await runner.release(tx, task.execution);
      await tx.query(`UPDATE app.agent_task_run SET state='cancelled',${clear} WHERE ${match}`, args);
      return { state: "cancelled" };
    });
  }

  const pending = `${match} AND state='pending' AND created_at > ${lifetime}`;
  const { rows: [row] } = await pool.query<{ checkpoint: Checkpoint }>(
    `SELECT checkpoint FROM app.agent_task_run WHERE ${pending}`, args);
  if (!row) return taskStatus(pool, key);
  if (row.checkpoint.taskId !== key.id) throw new Error("Invalid checkpoint");
  const prepared = await runner.prepare(await resume(row.checkpoint, patch));
  const owner = randomUUID();
  const claimed = await transact(pool, async tx => {
    const locked = await tx.query(`SELECT 1 FROM app.agent_task_run WHERE ${pending} FOR UPDATE`, args);
    if (!locked.rowCount) return null;
    const execution = await runner.reserve(tx, prepared, key);
    await tx.query(`UPDATE app.agent_task_run SET state='running',execution=$7,started_at=now(),
      lease_owner=$8,lease_expires_at=${lease},updated_at=now() WHERE ${match}`, [...args, JSON.stringify(execution), owner]);
    return { ...key, owner, execution, remaining: 600_000 };
  });
  return claimed ? execute(pool, claimed, runner) : taskStatus(pool, key);
}

// No new billing reservation, no changed Box and no new solver key on restart.
export async function recoverTask<P, E, O>(pool: Pool, runner: TaskRunner<P, E, O>, key?: TaskKey) {
  const owner = randomUUID();
  const { rows: [row] } = await pool.query(`WITH stale AS (
    SELECT ctid FROM app.agent_task_run WHERE kind='schedule' AND state='running'
      AND execution IS NOT NULL AND lease_expires_at<=now() ${key ? "AND " + match : ""}
    ORDER BY lease_expires_at LIMIT 1 FOR UPDATE SKIP LOCKED
  ) UPDATE app.agent_task_run SET lease_owner=$${key ? 7 : 1},lease_expires_at=${lease},updated_at=now()
    WHERE ctid IN (SELECT ctid FROM stale) RETURNING user_id,game_id,server_id,role_id,thread_id,task_id,
    execution,extract(epoch FROM started_at + interval '10 minutes' - now())*1000 AS remaining`,
    [...(key ? params(key) : []), owner]);
  if (!row) return null;
  return execute(pool, {
    scope: [row.user_id, row.game_id, row.server_id, row.role_id],
    id: row.task_id, thread: row.thread_id, execution: row.execution, owner, remaining: Number(row.remaining),
  }, runner);
}
