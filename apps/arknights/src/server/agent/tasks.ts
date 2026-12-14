import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { pause, resume, type Checkpoint, type Proposal } from "@riic/agent-core/runtime/approval";
import type { Scope } from "./cloud-store.ts";

const match = "user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4 AND thread_id=$5 AND task_id=$6";

export async function propose(pool: Pool, scope: Scope, thread: string, input: Proposal) {
  const taskId = randomUUID();
  const checkpoint = await pause(taskId,input);
  await pool.query(`INSERT INTO app.agent_task_run
    (user_id,game_id,server_id,role_id,thread_id,task_id,state,checkpoint)
    VALUES ($1,$2,$3,$4,$5,$6,'pending',$7)`,[...scope,thread,taskId,checkpoint]);
  return { taskId, confirmationRequired:true, proposal:input };
}

export async function decide(pool: Pool, scope: Scope, thread: string, id: string,
  patch: Proposal | null, execute: (input: Proposal) => Promise<unknown>) {
  const params = [...scope,thread,id];
  const {rows:[task]} = await pool.query(`UPDATE app.agent_task_run SET state=$7,updated_at=now()
    WHERE ${match} AND state='pending' RETURNING checkpoint`,[...params,patch ? "running" : "cancelled"]);
  if (!task) {
    const {rows:[existing]} = await pool.query(`SELECT state,result FROM app.agent_task_run WHERE ${match}`,params);
    return existing ?? {state:"unavailable"};
  }
  if (!patch) return {state:"cancelled"};
  let result: unknown;
  try {
    const checkpoint: Checkpoint = task.checkpoint;
    if (checkpoint.taskId !== id) throw Error("Invalid checkpoint");
    result = await execute(await resume(checkpoint,patch));
  } catch (error) {
    await pool.query(`UPDATE app.agent_task_run SET state='failed',updated_at=now() WHERE ${match} AND state='running'`,params);
    throw error;
  }
  await pool.query(`UPDATE app.agent_task_run SET state='completed',result=$7,updated_at=now()
    WHERE ${match} AND state='running'`,[...params,JSON.stringify(result)]);
  return {state:"completed", result};
}
