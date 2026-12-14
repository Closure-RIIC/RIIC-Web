import { createHash } from "node:crypto";
import { rollingSummary } from "@riic/agent-core/memory/history";
import { cloudMessages, taskReference } from "@riic/agent-core/memory/cloud-messages";
import type { Pool, PoolClient } from "pg";
import type { AgentConversation } from "../../agent-history.ts";
import type { UIMessage } from "ai";

export type Scope = readonly [userId: string, gameId: string, serverId: string, roleId: string];
export function scopeId(scope: Scope) {
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

const match = "user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4";
const identity = "user_id,game_id,server_id,role_id";

// The browser clock is not a concurrency token. A new client may start a
// thread only at version zero. Losing a race must not remove any messages.
export async function saveConversation(pool: Pool, scope: Scope, entry: AgentConversation, expected = 0) {
  const messages = cloudMessages(entry.messages);
  if (!messages.length || new Set(messages.map(m => m.id)).size !== messages.length) return;
  const client = await pool.connect();
  const args = [...scope, entry.id];
  try {
    await client.query("BEGIN");
    const metadata = { title: entry.title.slice(0, 160) };
    const clock = "floor(extract(epoch from clock_timestamp()) * 1000)::bigint";
    const saved = expected === 0
      ? await client.query(`INSERT INTO app.agent_thread (${identity},thread_id,revision,metadata,summary)
          VALUES ($1,$2,$3,$4,$5,${clock},$6,$7) ON CONFLICT DO NOTHING RETURNING version`,
        [...args, metadata, rollingSummary(messages)])
      : await client.query(`UPDATE app.agent_thread SET revision=greatest(revision+1,${clock}),version=version+1,
          metadata=$6,summary=$7,updated_at=now() WHERE ${match} AND thread_id=$5 AND version=$8 RETURNING version`,
        [...args, metadata, rollingSummary(messages), expected]);
    if (!saved.rowCount) {
      await client.query("ROLLBACK");
      return;
    }
    const existing = await client.query(`SELECT position FROM app.agent_message WHERE ${match} AND thread_id=$5
      AND payload->>'id'=$6 ORDER BY position LIMIT 1`, [...args, messages[0].id]);
    // A long conversation can submit a suffix. An unknown starting point on
    // an existing thread means stale or truncated client state, never a reset.
    if (expected && !existing.rowCount) {
      await client.query("ROLLBACK");
      return;
    }
    const offset = Number(existing.rows[0]?.position ?? 1) - 1;
    await client.query(`DELETE FROM app.agent_message WHERE ${match} AND thread_id=$5 AND position>$6`, [...args, offset]);
    await client.query(`INSERT INTO app.agent_message (${identity},thread_id,position,payload)
      SELECT $1,$2,$3,$4,$5,ordinality::int+$7,value FROM jsonb_array_elements($6::jsonb) WITH ORDINALITY`,
    [...args, JSON.stringify(messages), offset]);
    await client.query("COMMIT");
    return Number(saved.rows[0].version);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

type StoredTask = {
  thread_id: string; task_id: string; kind: string; state: string;
  proposal: Record<string, unknown>; result?: { artifactId?: string; option?: number };
};

function taskCard(task: StoredTask): UIMessage["parts"][number] {
  const choice = task.kind === "choice";
  return {
    type: choice ? "tool-request_plan_choice" : "tool-solve_schedule",
    toolCallId: task.task_id, state: "output-available", input: {},
    output: {
      taskId: task.task_id, confirmationRequired: true, restore: true,
      ...(choice
        ? { question: task.proposal.question, options: task.proposal.options, selected: task.result?.option }
        : { proposal: task.proposal }),
    },
  };
}

export async function recentConversations(pool: Pool, scope: Scope): Promise<AgentConversation[]> {
  const { rows } = await pool.query<AgentConversation>(`SELECT thread_id AS id,metadata->>'title' AS title,
    revision::float8 AS "updatedAt",version AS "cloudVersion",
    (SELECT jsonb_agg(payload ORDER BY position) FROM (
      SELECT payload,position FROM app.agent_message m WHERE ${match} AND m.thread_id=t.thread_id
      ORDER BY position DESC LIMIT 200
    ) recent) AS messages
    FROM app.agent_thread t WHERE ${match} ORDER BY revision DESC LIMIT 5`, [...scope]);
  if (!rows.length) return [];
  const tasks = await pool.query<StoredTask>(`SELECT thread_id,task_id,kind,state,checkpoint->'proposal' AS proposal,result
    FROM app.agent_task_run WHERE ${match} AND thread_id=ANY($5::text[])
      AND created_at > now()-interval '7 days'
      AND (state IN ('pending','running') OR (state='completed' AND (kind='choice' OR result ? 'artifactId')))
    ORDER BY created_at DESC LIMIT 100`, [...scope, rows.map(row => row.id)]);
  for (const thread of rows) {
    const remaining = new Map(tasks.rows.filter(task => task.thread_id === thread.id).map(task => [task.task_id, task]));
    thread.messages = (thread.messages ?? []).map(message => ({
      ...message, parts: message.parts.flatMap(part => {
        const id = taskReference(part);
        if (!id) return [part];
        const task = remaining.get(id);
        remaining.delete(id);
        return task ? [taskCard(task)] : [];
      }),
    })).filter(message => message.parts.length);
    // If the client vanished before syncing a tool part, the checkpoint itself
    // is sufficient to reconstruct the decision or completed card.
    for (const task of [...remaining.values()].reverse()) {
      if (task.kind === "choice" && task.state === "completed") continue;
      thread.messages.push({ id: "pending-" + task.task_id, role: "assistant", parts: [taskCard(task)] });
    }
  }
  return rows;
}

export async function memories(pool: Pool, scope: Scope) {
  return (await pool.query(`SELECT key,value,revision,deleted_at IS NOT NULL AS deleted
    FROM app.agent_user_memory WHERE ${match} ORDER BY key`, [...scope])).rows;
}

// A deleted key can only be recreated by an explicit edit against its current revision.
export async function editMemory(pool: Pool, scope: Scope, key: string, value: string | null, revision: number, modeRevision = 0) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [scopeId(scope)]);
    const { rows: [mode] } = await tx.query(`SELECT value,revision FROM app.agent_user_memory WHERE ${match} AND key='memoryMode'`, [...scope]);
    const allowed = key === "memoryMode" ||
      ((mode?.revision ?? 0) === modeRevision && (value === null || mode?.value !== "off"));
    const next = allowed ? await applyEdit(tx, scope, key, value, revision) : undefined;
    await tx.query("COMMIT");
    return next;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}

async function applyEdit(pool: PoolClient, scope: Scope, key: string, value: string | null, revision: number) {
  const result = revision === 0
    ? await pool.query(`INSERT INTO app.agent_user_memory (${identity},key,value,deleted_at)
        VALUES ($1,$2,$3,$4,$5,to_jsonb($6::text),CASE WHEN $6 IS NULL THEN now() END)
        ON CONFLICT DO NOTHING RETURNING revision`, [...scope,key,value])
    : await pool.query(`UPDATE app.agent_user_memory SET value=to_jsonb($6::text),
        deleted_at=CASE WHEN $6 IS NULL THEN now() END,updated_at=now(),revision=revision+1
        WHERE ${match} AND key=$5 AND revision=$7 RETURNING revision`, [...scope,key,value,revision]);
  return result.rows[0]?.revision as number | undefined;
}
