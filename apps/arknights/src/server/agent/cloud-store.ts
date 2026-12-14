import { rollingSummary } from "@riic/agent-core/runtime/steps";
import type { Pool } from "pg";
import type { AgentConversation } from "../../agent-history.ts";
import type { UIMessage } from "ai";

export type Scope = readonly [userId: string, gameId: string, serverId: string, roleId: string];
const match = "user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4";
const identity = "user_id,game_id,server_id,role_id";

export function textMessages(messages: UIMessage[]): UIMessage[] {
  return messages.flatMap(({ id, role, parts }) => {
    if (role !== "user" && role !== "assistant") return [];
    const text = parts.flatMap(p => p.type === "text" && p.text.trim() ? [{ type: "text" as const, text: p.text }] : []);
    return text.length ? [{ id, role, parts: text }] : [];
  });
}

export async function saveConversation(pool: Pool, scope: Scope, entry: AgentConversation) {
  const messages = textMessages(entry.messages);
  if (!messages.length) return false;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const saved = await client.query(`INSERT INTO app.agent_thread (${identity},thread_id,revision,metadata,summary)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (${identity},thread_id) DO UPDATE SET revision=excluded.revision,
        metadata=excluded.metadata,summary=excluded.summary,updated_at=now()
      WHERE agent_thread.revision < excluded.revision RETURNING revision`,
    [...scope, entry.id, entry.updatedAt, { title: entry.title.slice(0,160) },
      rollingSummary(messages)]);
    if (saved.rowCount) {
      await client.query(`DELETE FROM app.agent_message WHERE ${match} AND thread_id=$5`, [...scope, entry.id]);
      await client.query(`INSERT INTO app.agent_message (${identity},thread_id,position,payload)
        SELECT $1,$2,$3,$4,$5,ordinality::int,value FROM jsonb_array_elements($6::jsonb) WITH ORDINALITY`,
      [...scope,entry.id,JSON.stringify(messages)]);
    }
    await client.query("COMMIT");
    return Boolean(saved.rowCount);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function recentConversations(pool: Pool, scope: Scope): Promise<AgentConversation[]> {
  const { rows } = await pool.query(`SELECT thread_id AS id,metadata->>'title' AS title,revision::float8 AS "updatedAt",
    (SELECT jsonb_agg(payload ORDER BY position) FROM app.agent_message m
      WHERE ${match} AND m.thread_id=t.thread_id) AS messages
    FROM app.agent_thread t WHERE ${match} ORDER BY revision DESC LIMIT 5`, [...scope]);
  if (!rows.length) return [];
  const tasks = await pool.query(`SELECT thread_id,task_id,checkpoint->'proposal' AS proposal
    FROM app.agent_task_run WHERE ${match} AND thread_id=ANY($5::text[]) AND state='pending'
    ORDER BY updated_at DESC LIMIT 20`,[...scope,rows.map(row => row.id)]);
  for (const task of tasks.rows.reverse()) {
    const thread = rows.find(row => row.id === task.thread_id);
    if (!thread) continue;
    thread.messages.push({id:"pending-"+task.task_id,role:"assistant",parts:[{
      type:"tool-solve_schedule",toolCallId:task.task_id,state:"output-available",input:{},
      output:{taskId:task.task_id,confirmationRequired:true,proposal:task.proposal},
    }]});
  }
  return rows;
}

export async function memories(pool: Pool, scope: Scope) {
  return (await pool.query(`SELECT key,value,revision,deleted_at IS NOT NULL AS deleted
    FROM app.agent_user_memory WHERE ${match} ORDER BY key`, [...scope])).rows;
}

// A deleted key can only be recreated by an explicit edit against its current revision.
export async function editMemory(pool: Pool, scope: Scope, key: string, value: string | null, revision: number) {
  const result = revision === 0
    ? await pool.query(`INSERT INTO app.agent_user_memory (${identity},key,value,deleted_at)
        VALUES ($1,$2,$3,$4,$5,to_jsonb($6::text),CASE WHEN $6 IS NULL THEN now() END)
        ON CONFLICT DO NOTHING RETURNING revision`, [...scope,key,value])
    : await pool.query(`UPDATE app.agent_user_memory SET value=to_jsonb($6::text),
        deleted_at=CASE WHEN $6 IS NULL THEN now() END,updated_at=now(),revision=revision+1
        WHERE ${match} AND key=$5 AND revision=$7 RETURNING revision`, [...scope,key,value,revision]);
  return result.rows[0]?.revision as number | undefined;
}
