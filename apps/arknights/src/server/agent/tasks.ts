import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { AGENT_CANCELLATION_NOTIFY_CHANNEL } from "@riic/platform-server/db/task-notifications";
import { approvalCheckpoint, readApproval, type Checkpoint, type Proposal } from "@riic/agent-core/runtime/approval";
import { reviseSchedule } from "@riic/agent-tools-arknights/schedule";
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
type Status = { state: "pending" | "running" | "completed" | "failed" | "cancelled" | "unavailable"; result?: unknown; proposal?: Proposal; replaced?: boolean };
type WithCancellation = (cancel: () => Promise<void>, jobId?: string) => Promise<void>;

export class TaskRetryError extends Error {}
export class TaskStateConflict extends Error {}

// Preparation may read external account data. Only reserve and commit change
// financial state, and both run under the same row lock as the task transition.
export interface TaskRunner<P, E, O> {
  prepare(input: Proposal): Promise<P>;
  reserve(tx: PoolClient, prepared: P, key: TaskKey): Promise<E>;
  run(execution: E, key: TaskKey, signal: AbortSignal, submitted: (jobId: string) => Promise<void>,
    withCancellation: WithCancellation, beforeSubmit: () => Promise<void>): Promise<O>;
  findJob(key: TaskKey): Promise<{ jobId: string; active: boolean } | null>;
  cancel(jobId: string, key: TaskKey): Promise<void>;
  commit(tx: PoolClient, execution: E, output: O, key: TaskKey): Promise<unknown>;
  release(tx: PoolClient, execution: E): Promise<void>;
  persist?(execution: E, key: TaskKey): unknown;
  restore?(stored: unknown, key: TaskKey): E;
}

async function lockUser(tx: PoolClient, userId: string) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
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

export async function propose(pool: Pool, scope: Scope, thread: string, input: Proposal, options: {
  expectedGeneration?: string; replaces?: string; validate?: (card: Proposal) => void;
} = {}) {
  const { expectedGeneration, replaces } = options;
  const taskId = randomUUID();
  const checkpoint = approvalCheckpoint(taskId, input);
  return transact(pool, async tx => {
    await lockUser(tx, scope[0]);
    if (expectedGeneration !== undefined) {
      const { accountConsentGeneration } = await import("@riic/platform-server/data-consent");
      if (await accountConsentGeneration(tx, scope[0]) !== expectedGeneration) {
        throw new Error("Account data authorization changed. Please start a new request.");
      }
    }
    // A revision and approval race for the same pending task. Never retire a
    // running job, touch another conversation or issue two replacement cards.
    if (replaces) {
      const retired = await tx.query(`UPDATE app.agent_task_run SET state='cancelled',updated_at=now(),
        checkpoint=checkpoint || '{"replaced":true}'::jsonb
        WHERE ${match} AND state='pending' AND created_at > ${lifetime}`, [...scope, thread, replaces]);
      if (!retired.rowCount) throw new TaskStateConflict("原排班状态已变更，请刷新对话后再调整。");
    }
    const { rows: [task] } = await tx.query(`INSERT INTO app.agent_task_run
    (user_id,game_id,server_id,role_id,thread_id,task_id,state,checkpoint)
    VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)
    RETURNING created_at + interval '7 days' AS expiry`, [...scope, thread, taskId, checkpoint]);
    const card = { taskId, confirmationRequired: true, proposal: input, expiresAt: task.expiry.toISOString(),
      ...(replaces && { replacesTaskId: replaces }) };
    // Validate the exact card before commit. A rejected revision must neither
    // invalidate the old approval nor leave an invisible pending task.
    options.validate?.(card);
    return card;
  });
}

const clear = "lease_owner=NULL,lease_expires_at=NULL,execution=NULL,updated_at=now()";
const revoked = "execution->>'revoked'='true'";
const cancellationPending = `(state IN ('cancelled','failed')
  OR (state='running' AND ${revoked})) AND execution IS NOT NULL`;
const recoveryDue = `state='running' AND execution IS NOT NULL AND (${revoked}) IS NOT TRUE AND lease_expires_at<=now()`;
const cancellationDue = `${cancellationPending} AND lease_expires_at<=now()`;

// Postgres delivers notifications only after commit. The durable row, never
// the notification payload, determines which task a worker may claim.
async function notifyCancellation(db: Pool | PoolClient) {
  await db.query("SELECT pg_notify($1, '')", [AGENT_CANCELLATION_NOTIFY_CHANNEL]);
}

export async function taskStatus(db: Pool | PoolClient, key: TaskKey, recover?: () => Promise<Status | null>): Promise<Status> {
  const { rows: [task] } = await db.query<Status & { due: boolean | null }>(`SELECT state,result,
    checkpoint->'proposal' AS proposal,checkpoint->'replaced' AS replaced,(${recoveryDue}) AS due FROM app.agent_task_run
    WHERE ${match} AND (${revoked}) IS NOT TRUE AND created_at > ${lifetime}`, params(key));
  if (!task) return { state: "unavailable" };
  const { due, replaced, ...status } = task;
  if (!due || !recover) return replaced ? { ...status, replaced } : status;
  // A competing worker may already have changed the state under the lock.
  return await recover() ?? taskStatus(db, key);
}

// Bound each queue independently. The candidate list is only a hint; ownership
// is checked under the user and task locks, including across worker replicas.
export async function recoverDueTasks<P, E, O>(pool: Pool, runner: TaskRunner<P, E, O>, queue: "solve" | "cancel",
  onDeferred?: (error: unknown) => void) {
  const due = queue === "cancel" ? cancellationDue : recoveryDue;
  const { rows } = await pool.query<TaskKey>(`SELECT ARRAY[user_id,game_id,server_id,role_id] AS scope,
    thread_id AS thread, task_id AS id FROM app.agent_task_run WHERE kind='schedule' AND ${due}
    ORDER BY lease_expires_at,task_id LIMIT 4`);
  const results = await Promise.allSettled(rows.map(key => queue === "cancel"
    ? recoverTaskCancellation(pool, runner, key, onDeferred)
    : recoverTask(pool, runner, key)));
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
  return rows.length === 4;
}

// NULL means no cleanup. An empty object means the POST may have reached
// the solver before its receipt reached us. Retain no Box or billing data.
const retainReceipt = `lease_owner=NULL,updated_at=now(),
  lease_expires_at=CASE WHEN execution IS NOT NULL THEN now() END,
  execution=CASE WHEN execution IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object('jobId',execution->>'jobId')) END`;

async function execute<P, E, O>(pool: Pool, task: Claim<E>, runner: TaskRunner<P, E, O>): Promise<Status> {
  const args = [...params(task), task.owner];
  const owned = `${match} AND state='running' AND lease_owner=$7`;
  const lateReceipt = `(${cancellationPending}) AND execution->>'jobId' IS NULL`;
  const saveReceipt = (jobId: string) => pool.query<{ owned: boolean }>(`UPDATE app.agent_task_run
      SET execution=coalesce(execution,'{}'::jsonb) || jsonb_build_object('jobId',$8::text),
          lease_owner=CASE WHEN ${lateReceipt} THEN NULL ELSE lease_owner END,
          lease_expires_at=CASE WHEN ${lateReceipt} THEN now() ELSE coalesce(lease_expires_at,now()) END,updated_at=now()
      WHERE ${match} AND (state IN ('cancelled','failed') OR (state='running' AND (lease_owner=$7 OR ${revoked})))
        AND (execution->>'jobId' IS NULL OR execution->>'jobId'=$8)
      RETURNING state='running' AND lease_owner=$7 AND lease_expires_at>now() AS owned`, [...args, jobId]);
  const submitted = async (jobId: string) => {
    // Losing the DB connection after the POST need not lose the receipt.
    // Repeat only the conditional write, never the submission or claim.
    const { rows: [saved] } = await saveReceipt(jobId).catch(() => saveReceipt(jobId));
    if (!saved?.owned) {
      if (saved) await notifyCancellation(pool);
      throw new Error("Task ownership or solver job changed");
    }
  };
  // Hold the row lock through cancellation so recovery cannot adopt the same
  // solver job between the ownership check and the DELETE.
  const withCancellation: WithCancellation = (cancel, jobId) => transact(pool, async tx => {
    const { rows: [current] } = await tx.query(`SELECT state,lease_owner,lease_expires_at>now() AS live,
      execution->>'revoked' AS revoked, execution->>'jobId' AS job_id
      FROM app.agent_task_run WHERE ${match} FOR UPDATE`, params(task));
    if (current?.state === "running" && current.lease_owner === task.owner && current.live
      && (!jobId || !current.job_id || current.job_id === jobId)) {
      await cancel();
    } else if (jobId && (!current || current.state === "cancelled" || current.revoked === "true")
      && (!current?.job_id || current.job_id === jobId)) {
      await cancel();
    }
  });

  let output: O | undefined;
  const timeout = Math.min(180_000, Math.max(0, Math.floor(task.remaining)));
  if (timeout > 0) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The database is authoritative across API/worker processes. Losing the
    // lease or revoking data also cancels the solver through its AbortSignal.
    const assertOwnership = async () => {
      signal.throwIfAborted();
      const current = await pool.query(`SELECT 1 FROM app.agent_task_run WHERE ${owned}
        AND lease_expires_at>now() AND (${revoked}) IS NOT TRUE`, args);
      if (!current.rowCount) throw new Error("Task ownership ended");
      signal.throwIfAborted();
    };
    const checkOwnership = async () => {
      try { await assertOwnership(); } catch (error) { controller.abort(error); }
      if (!stopped && !signal.aborted) timer = setTimeout(() => void checkOwnership(), 500);
    };
    try {
      await checkOwnership();
      signal.throwIfAborted();
      output = await runner.run(task.execution, task, signal, submitted, withCancellation, assertOwnership);
      if (signal.aborted) output = undefined;
    } catch (error) {
      if (error instanceof TaskRetryError) throw error;
      // Missing/filtered/failed results are never billable. Commit errors below
      // are deliberately NOT caught here; a worker can reconcile the same job.
    } finally { stopped = true; clearTimeout(timer); }
  }

  return transact(pool, async tx => {
    await lockUser(tx, task.scope[0]);
    const { rows: [current] } = await tx.query(`SELECT started_at > now()-interval '10 minutes' AS live
      FROM app.agent_task_run WHERE ${owned} FOR UPDATE`, args);
    if (!current) return taskStatus(tx, task);
    if (output === undefined || !current.live) {
      await runner.release(tx, task.execution);
      // An inline DELETE is best effort. The cancellation worker verifies the
      // receipt again and will not delete an unrelated or terminal job.
      await tx.query(`UPDATE app.agent_task_run SET state='failed',${retainReceipt} WHERE ${owned}`, args);
      await notifyCancellation(tx);
      return { state: "failed" };
    }
    const result = await runner.commit(tx, task.execution, output, task);
    await tx.query(`UPDATE app.agent_task_run SET state='completed',result=$8,${clear}
      WHERE ${owned}`, [...args, JSON.stringify(result)]);
    return { state: "completed", result };
  });
}

export async function decide<P, E, O>(pool: Pool, key: TaskKey, patch: Proposal | null,
  runner: TaskRunner<P, E, O>, resumeKey?: string): Promise<Status> {
  const args = params(key);
  const pending = `${match} AND state='pending' AND created_at > ${lifetime}`;
  function stale(db: Pool | PoolClient) {
    if (resumeKey) throw new TaskStateConflict();
    return taskStatus(db, key);
  }
  if (patch === null) {
    return transact(pool, async tx => {
      await lockUser(tx, key.scope[0]);
      const { rows: [task] } = await tx.query(`SELECT execution FROM app.agent_task_run
        WHERE ${resumeKey ? pending : match + " AND state IN ('pending','running')"} AND (${revoked}) IS NOT TRUE FOR UPDATE`, args);
      if (!task) return stale(tx);
      if (task.execution) await runner.release(tx, task.execution);
      await tx.query(`UPDATE app.agent_task_run SET state='cancelled',${retainReceipt},
        checkpoint=checkpoint || $7::jsonb WHERE ${match}`, [...args, JSON.stringify({ resumeKey })]);
      if (task.execution) await notifyCancellation(tx);
      return { state: "cancelled" };
    });
  }

  const { rows: [row] } = await pool.query<{ checkpoint: Checkpoint }>(
    `SELECT checkpoint FROM app.agent_task_run WHERE ${pending}`, args);
  if (!row) return stale(pool);
  const approved = reviseSchedule(readApproval(row.checkpoint, key.id), patch);
  const prepared = await runner.prepare(approved);
  const owner = randomUUID();
  const claimed = await transact(pool, async tx => {
    await lockUser(tx, key.scope[0]);
    const locked = await tx.query(`SELECT 1 FROM app.agent_task_run WHERE ${pending} FOR UPDATE`, args);
    if (!locked.rowCount) return null;
    const execution = await runner.reserve(tx, prepared, key);
    await tx.query(`UPDATE app.agent_task_run SET state='running',execution=$7,started_at=now(),
      checkpoint=jsonb_set(checkpoint,'{proposal}',$9::jsonb) || $10::jsonb,
      lease_owner=$8,lease_expires_at=${lease},updated_at=now() WHERE ${match}`, [...args,
      JSON.stringify(runner.persist ? runner.persist(execution, key) : execution), owner, JSON.stringify(approved), JSON.stringify({ resumeKey })]);
    return { ...key, owner, execution, remaining: 600_000 };
  });
  return claimed ? execute(pool, claimed, runner) : stale(pool);
}

// No new billing reservation, no changed Box and no new solver key on restart.
export async function recoverTask<P, E, O>(pool: Pool, runner: TaskRunner<P, E, O>, taskKey: TaskKey) {
  const owner = randomUUID();
  const claimed = await transact(pool, async tx => {
    await lockUser(tx, taskKey.scope[0]);
    const { rows: [row] } = await tx.query(`SELECT execution,
      extract(epoch FROM started_at + interval '10 minutes' - now())*1000 AS remaining
      FROM app.agent_task_run WHERE ${match} AND ${recoveryDue} FOR UPDATE`, params(taskKey));
    if (!row) return null;
    const remaining = Number(row.remaining);
    if (!(remaining > 0)) {
      // Billing identifiers are outside the sealed input. Expiration must
      // always release the hold, even if the old decryption key is missing.
      await runner.release(tx, row.execution);
      await tx.query(`UPDATE app.agent_task_run SET state='failed',${retainReceipt} WHERE ${match}`, params(taskKey));
      await notifyCancellation(tx);
      return { expired: true };
    }
    let execution: E;
    try {
      execution = runner.restore ? runner.restore(row.execution, taskKey) : row.execution;
    } catch (error) {
      // A rollback here would leave this row first in every worker poll.
      // Commit the retry delay before reporting the error to the caller.
      await tx.query(`UPDATE app.agent_task_run SET lease_owner=NULL,
        lease_expires_at=least(now()+interval '1 minute',started_at+interval '10 minutes'),updated_at=now()
        WHERE ${match}`, params(taskKey));
      return { error };
    }
    await tx.query(`UPDATE app.agent_task_run SET lease_owner=$7,lease_expires_at=${lease},updated_at=now()
      WHERE ${match}`, [...params(taskKey), owner]);
    return { task: { ...taskKey, execution, owner, remaining } };
  });
  if (!claimed) return null;
  if ("error" in claimed) throw claimed.error;
  if ("expired" in claimed) return { state: "failed" } as const;
  return execute(pool, claimed.task, runner);
}

export async function recoverTaskCancellation<P, E, O>(pool: Pool, runner: TaskRunner<P, E, O>, task: TaskKey,
  onDeferred?: (error: unknown) => void) {
  const owner = randomUUID();
  const args = params(task);
  const claimed = await transact(pool, async tx => {
    await lockUser(tx, task.scope[0]);
    const { rows: [row] } = await tx.query<{ execution: E & { runId?: string; jobId?: string }; revoked: boolean; recent: boolean }>(`
      SELECT execution, (${revoked}) IS TRUE AS revoked, updated_at>now()-interval '20 seconds' AS recent
      FROM app.agent_task_run
      WHERE ${match} AND ${cancellationDue} FOR UPDATE`, args);
    if (!row) return null;
    if (row.execution.runId) await runner.release(tx, row.execution);
    // Release billing once and defer failed network cleanup so other tasks can proceed.
    await tx.query(`UPDATE app.agent_task_run SET state=CASE WHEN state='running' THEN 'cancelled' ELSE state END,
      execution=execution-'runId',lease_owner=$7,
      lease_expires_at=now()+interval '1 minute',updated_at=now() WHERE ${match}`, [...args, owner]);
    return { jobId: row.execution.jobId, revoked: row.revoked, recent: row.recent };
  });
  if (!claimed) return;
  // Only a committed lease guarantees the next scan will skip this failure.
  // Claim or billing errors above must stop the drain to avoid a tight loop.
  try {
    const owned = `${match} AND lease_owner=$7 AND ${cancellationPending}`;
    const receipt = claimed.jobId ? { jobId: claimed.jobId, active: true } : await runner.findJob(task);
    // An in-flight POST may not have registered the key yet. Delay only a miss,
    // never a live job or a terminal receipt. A late callback supersedes this lease.
    if (!receipt && claimed.recent) {
      await pool.query(`UPDATE app.agent_task_run SET lease_owner=NULL,lease_expires_at=updated_at+interval '20 seconds'
        WHERE ${owned} AND execution->>'jobId' IS NULL`, [...args, owner]);
      return;
    }
    const jobId = receipt?.active ? receipt.jobId : null;
    if (jobId && !claimed.jobId) {
      const saved = await pool.query(`UPDATE app.agent_task_run SET execution=execution || jsonb_build_object('jobId',$8::text)
        WHERE ${owned} AND execution->>'jobId' IS NULL`, [...args, owner, jobId]);
      if (!saved.rowCount) return;
    }
    if (jobId) await runner.cancel(jobId, task);
    // A delayed callback may have attached a receipt while lookup was in flight.
    const done = `${owned} AND (execution->>'jobId') IS NOT DISTINCT FROM $8::text`;
    await pool.query(claimed.revoked
      ? `DELETE FROM app.agent_task_run WHERE ${done}`
      : `UPDATE app.agent_task_run SET ${clear} WHERE ${done}`, [...args, owner, jobId]);
  } catch (error) {
    if (!onDeferred) throw error;
    onDeferred(error);
  }
}
