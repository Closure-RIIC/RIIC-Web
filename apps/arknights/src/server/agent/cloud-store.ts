import { createHash } from "node:crypto";
import { rollingSummary } from "@riic/agent-core/memory/history";
import { cloudMessages, hasIncompleteAgentAnswer, taskReference } from "@riic/agent-core/memory/cloud-messages";
import type { Pool, PoolClient } from "pg";
import type { AgentConversation } from "../../agent-history.ts";
import type { UIMessage } from "ai";
import { accountDataConsentInTransaction } from "@riic/platform-server/data-consent";
import { allowedPreference, isUserPreference, preferenceCategory, preferenceKeys, type Preference, type PreferenceChange } from "@riic/agent-core/memory/preferences";
import { PublicApiError } from "@riic/platform-server/api-contract";
import { taskExpiry, taskUnexpired } from "./task-expiry.ts";

export type Scope = readonly [userId: string, gameId: string, serverId: string, roleId: string];
export function scopeId(scope: Scope) {
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

const match = "user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4";
const identity = "user_id,game_id,server_id,role_id";
const userScope = (scope: Scope): Scope => [scope[0], scope[1], "", ""];

export async function lockConsent(tx: PoolClient, userId: string) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
  return accountDataConsentInTransaction(tx, userId);
}

export async function withCloudConsent<T>(pool: Pool, userId: string, operation: (tx: PoolClient) => Promise<T>) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    if (!await lockConsent(tx, userId)) throw new PublicApiError("AIC-DATA-8001");
    const result = await operation(tx);
    await tx.query("COMMIT");
    return result;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}

function conversationMetadata(entry: AgentConversation) {
  return { title: entry.title.slice(0, 160), ...(entry.selectedModel ? { modelId: entry.selectedModel } : {}) };
}

async function insertMessages(tx: PoolClient, args: string[], messages: UIMessage[], offset: number) {
  await tx.query(`INSERT INTO app.agent_message (${identity},thread_id,position,payload)
    SELECT $1,$2,$3,$4,$5,ordinality::int+$7,value FROM jsonb_array_elements($6::jsonb) WITH ORDINALITY`,
  [...args, JSON.stringify(messages), offset]);
}

const clock = "floor(extract(epoch from clock_timestamp()) * 1000)::bigint";

// The browser clock is not a concurrency token. A new client may start a
// thread only at version zero. Losing a race must not remove any messages.
export async function saveConversation(pool: Pool, scope: Scope, entry: AgentConversation, expected = 0) {
  const messages = cloudMessages(entry.messages);
  if (!messages.length || new Set(messages.map(m => m.id)).size !== messages.length) return;
  const client = await pool.connect();
  const args = [...scope, entry.id];
  try {
    await client.query("BEGIN");
    if (!await lockConsent(client, scope[0])) throw new PublicApiError("AIC-DATA-8001");
    const metadata = conversationMetadata(entry);
    const saved = expected === 0
      ? await client.query(`INSERT INTO app.agent_thread (${identity},thread_id,revision,metadata,summary)
          VALUES ($1,$2,$3,$4,$5,${clock},$6,$7) ON CONFLICT DO NOTHING RETURNING version`,
        [...args, metadata, rollingSummary(messages)])
      : await client.query(`UPDATE app.agent_thread SET revision=greatest(revision+1,${clock}),version=version+1,
          metadata=metadata || $6::jsonb,summary=$7,updated_at=now() WHERE ${match} AND thread_id=$5 AND version=$8
          AND NOT EXISTS (SELECT 1 FROM app.agent_run WHERE user_id=$1 AND conversation_id=$5 AND settlement='reserved')
          RETURNING version,metadata ? 'serverTurns' AS managed`,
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
    if (saved.rows[0].managed) {
      // Legacy clients can append to a server-owned thread, but must include
      // its exact suffix. Never delete a late answer or its preference flags.
      const { rows: [tail] } = await client.query(`SELECT count(*)::int AS kept,
        bool_and((payload-'preferenceEvidence') IS NOT DISTINCT FROM ($7::jsonb -> (position-$6::int-1))) AS matches
        FROM app.agent_message WHERE ${match} AND thread_id=$5 AND position>$6`, [...args, offset, JSON.stringify(messages)]);
      if (!tail.matches) {
        await client.query("ROLLBACK");
        return;
      }
      await insertMessages(client, args, messages.slice(tail.kept), offset + tail.kept);
    } else {
      await client.query(`DELETE FROM app.agent_message WHERE ${match} AND thread_id=$5 AND position>$6`, [...args, offset]);
      await insertMessages(client, args, messages, offset);
    }
    await client.query("COMMIT");
    return Number(saved.rows[0].version);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function importConversation(pool: Pool, scope: Scope, entry: AgentConversation) {
  // Imported cards cannot claim an existing task, even when IDs are copied from another conversation.
  const messages = cloudMessages(entry.messages.map(message => ({
    ...message, parts: message.parts.filter(part => !taskReference(part)),
  })));
  if (!messages.length || new Set(messages.map(message => message.id)).size !== messages.length) {
    throw new PublicApiError("AIC-REQ-1001");
  }
  const metadata = conversationMetadata(entry);
  const importHash = createHash("sha256").update(JSON.stringify({ metadata, messages })).digest("hex");
  const args = [...scope, entry.id];
  return withCloudConsent(pool, scope[0], async tx => {
    const { rows: [saved] } = await tx.query<{ version: number }>(`INSERT INTO app.agent_thread
      (${identity},thread_id,revision,metadata,summary) VALUES ($1,$2,$3,$4,$5,${clock},$6,$7)
      ON CONFLICT DO NOTHING RETURNING version`, [...args, { ...metadata, importHash }, rollingSummary(messages)]);
    if (saved) {
      await insertMessages(tx, args, messages, 0);
      return { id: entry.id, version: saved.version };
    }
    const { rows: [existing] } = await tx.query<{ version: number }>(`SELECT version FROM app.agent_thread
      WHERE ${match} AND thread_id=$5 AND metadata->>'importHash'=$6`, [...args, importHash]);
    if (!existing) throw new PublicApiError("AIC-DATA-8005", { message: "该对话已存在且与导入内容不同。" });
    return { id: entry.id, version: existing.version };
  });
}

type StoredTask = {
  thread_id: string; task_id: string; kind: string; state: string;
  expires_at: Date | null;
  proposal: Record<string, unknown>; artifact_id: string | null; selected: number | null; retryable: boolean; replaced: boolean | null;
};

const retryableChoice = `r.kind='choice' AND r.state='completed' AND EXISTS (
  SELECT 1 FROM app.agent_run a WHERE a.id=r.result->>'runId' AND a.user_id=r.user_id
  AND NOT a.delivered AND a.settlement='settled' AND a.state IN ('failed','cancelled'))`;

function taskCard(task: StoredTask): UIMessage["parts"][number] {
  const choice = task.kind === "choice";
  return {
    type: choice ? "tool-request_plan_choice" : "tool-solve_schedule",
    toolCallId: task.task_id, state: "output-available", input: {},
    output: {
      taskId: task.task_id, taskState: task.state, confirmationRequired: true, restore: true,
      ...(task.replaced && { replaced: true }),
      ...(choice
        ? { question: task.proposal.question, options: task.proposal.options, basis: task.proposal.basis,
          selected: task.selected ?? undefined, retryable: task.retryable, expiresAt: task.expires_at?.toISOString() }
        : { proposal: task.proposal, ...(task.artifact_id ? { solved: true, artifactId: task.artifact_id } : {}) }),
    },
  };
}

type CloudQuery = Pick<Pool, "query">;

async function restoreThreadTasks(db: CloudQuery, scope: Scope, threads: Pick<AgentConversation, "id" | "messages">[]) {
  if (!threads.length) return [];
  const references = new Set(threads.flatMap(thread => (thread.messages ?? []).flatMap(message =>
    message.parts.map(taskReference).filter(id => id !== undefined))));
  const { rows } = await db.query<StoredTask>(`WITH scoped AS MATERIALIZED (
      SELECT r.user_id,r.thread_id,r.task_id,r.kind,r.state,r.checkpoint,r.result,r.created_at,
        ${taskExpiry} AS expires_at FROM app.agent_task_run r
      WHERE (r.user_id,r.game_id,r.server_id,r.role_id)=($1,$2,$3,$4) AND r.thread_id=ANY($5::text[])
        AND r.checkpoint->'proposal' IS NOT NULL AND (r.created_at>now()-interval '7 days' OR r.task_id=ANY($6::text[]))
    )
    SELECT r.thread_id,r.task_id,r.kind,r.expires_at,
    CASE WHEN r.expires_at>now() AND NOT (r.kind='schedule' AND r.state='completed'
      AND a.id IS NULL AND (r.result ? 'artifactId') IS TRUE) THEN r.state ELSE 'unavailable' END AS state,
    r.checkpoint->'proposal' AS proposal,r.checkpoint->'replaced' AS replaced,CASE WHEN r.expires_at>now() THEN a.id END AS artifact_id,
    CASE WHEN r.kind='choice' THEN (r.result->>'option')::int END AS selected,
    (coalesce(r.expires_at>now(),false) AND (${retryableChoice})) AS retryable
    FROM scoped r LEFT JOIN app.agent_plan_artifact a
      ON r.kind='schedule' AND r.state='completed' AND a.id=r.result->>'artifactId' AND a.user_id=r.user_id AND a.expires_at>now()
    WHERE r.expires_at>now() OR r.task_id=ANY($6::text[])
    ORDER BY r.created_at ASC,r.task_id ASC`, [...scope, threads.map(thread => thread.id), [...references]]);
  for (const thread of threads) {
    const remaining = new Map(rows.filter(task => task.thread_id === thread.id).map(task => [task.task_id, task]));
    thread.messages = (thread.messages ?? []).map(message => ({
      ...message, parts: message.parts.flatMap(part => {
        const id = taskReference(part);
        if (!id) return [part];
        const task = remaining.get(id);
        remaining.delete(id);
        return task ? [taskCard(task)] : [];
      }),
    })).filter(message => message.parts.length || hasIncompleteAgentAnswer(message));
    // The server may have committed the checkpoint before the client received a tool part.
    for (const task of remaining.values()) {
      if (task.state !== "pending" && task.state !== "running" && !task.retryable && !task.artifact_id) continue;
      thread.messages.push({ id: "pending-" + task.task_id, role: "assistant", parts: [taskCard(task)] });
    }
  }
  return rows;
}

export async function recentConversations(pool: CloudQuery, scope: Scope): Promise<AgentConversation[]> {
  const { rows } = await pool.query<AgentConversation>(`SELECT thread_id AS id,metadata->>'title' AS title,
    revision::float8 AS "updatedAt",version AS "cloudVersion",metadata->>'modelId' AS "selectedModel",
    (SELECT jsonb_agg(payload ORDER BY position) FROM (
      SELECT payload-'preferenceEvidence' AS payload,position FROM app.agent_message m WHERE ${match} AND m.thread_id=t.thread_id
      ORDER BY position DESC LIMIT 200
    ) recent) AS messages
    FROM app.agent_thread t WHERE ${match} ORDER BY revision DESC LIMIT 5`, [...scope]);
  await restoreThreadTasks(pool, scope, rows);
  return rows;
}

const threadFields = `t.thread_id AS id,t.metadata->>'title' AS title,t.metadata->>'modelId' AS "modelId",
  floor(extract(epoch FROM t.updated_at)*1000)::float8 AS "updatedAt"`;
type ThreadSummary = { id: string; title: string; modelId: string | null; updatedAt: number; hasSuspendedTask: boolean };
export type ThreadCursor = { time: string; id: string };

export async function listThreads(db: CloudQuery, scope: Scope, limit: number, cursor?: ThreadCursor) {
  const { rows } = await db.query<ThreadSummary & { cursor: string }>(`SELECT ${threadFields},
    to_char(t.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor,
    EXISTS (SELECT 1 FROM app.agent_task_run r
      WHERE (r.user_id,r.game_id,r.server_id,r.role_id,r.thread_id)=(t.user_id,t.game_id,t.server_id,t.role_id,t.thread_id)
      AND ${taskUnexpired} AND (r.state='pending' OR (${retryableChoice}))) AS "hasSuspendedTask"
    FROM app.agent_thread t WHERE ${match} AND ($5::timestamptz IS NULL OR (t.updated_at,t.thread_id)<($5,$6))
    ORDER BY t.updated_at DESC,t.thread_id DESC LIMIT $7`, [...scope, cursor?.time ?? null, cursor?.id ?? null, limit + 1]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    threads: page.map(({ id, title, modelId, updatedAt, hasSuspendedTask }) => ({ id, title, modelId, updatedAt, hasSuspendedTask })),
    nextCursor: rows.length > limit && last ? { time: last.cursor, id: last.id } : undefined,
  };
}

export async function readThread(db: CloudQuery, scope: Scope, thread: string) {
  const { rows: [row] } = await db.query<Omit<ThreadSummary, "hasSuspendedTask"> & { messages: UIMessage[]; cloudVersion: number }>(
    `SELECT ${threadFields}, t.version AS "cloudVersion",(SELECT jsonb_agg(payload-'preferenceEvidence' ORDER BY position)
      FROM app.agent_message WHERE ${match} AND thread_id=$5) AS messages
    FROM app.agent_thread t WHERE ${match} AND t.thread_id=$5`, [...scope, thread]);
  if (!row) return undefined;
  const tasks = await restoreThreadTasks(db, scope, [row]);
  const suspendedTasks = tasks.filter(task => task.state === "pending" || task.state === "running" || task.retryable)
    .map(task => ({ id: task.task_id, kind: task.kind, state: task.state, retryable: task.retryable }));
  return { ...row, hasSuspendedTask: suspendedTasks.some(task => task.state === "pending" || task.retryable), suspendedTasks };
}

export async function memories(pool: Pick<Pool, "query">, scope: Scope): Promise<Preference[]> {
  const { rows } = await pool.query<Preference>(`SELECT key,value,revision,deleted_at IS NOT NULL AS deleted,
    CASE WHEN role_id='' THEN 'user' ELSE 'role' END AS scope,source,confidence::float8,
    updated_at AS "updatedAt"
    FROM app.agent_user_memory WHERE user_id=$1 AND game_id=$2 AND
    ((server_id=$3 AND role_id=$4) OR (server_id='' AND role_id=''))
    ORDER BY key,role_id=''`, [...scope]);
  return [...new Map(rows.map(row => [row.key, { ...row, category: preferenceCategory(row.key) }])).values()];
}

function memoryId(scope: Scope, key: string) {
  return `${scopeId(isUserPreference(key) ? userScope(scope) : scope)}:${key}`;
}

function publicMemory(scope: Scope, { key, value, revision, source, confidence, updatedAt }: Preference) {
  return { id: memoryId(scope, key), key, value, version: revision, source, confidence, updatedAt,
    scope: isUserPreference(key) ? "user" as const : "role" as const, category: preferenceCategory(key) };
}

export async function listL1Memory(db: CloudQuery, scope: Scope) {
  const groups: Record<"user" | "role", Record<string, ReturnType<typeof publicMemory>[]>> = { user: {}, role: {} };
  for (const row of await memories(db, scope)) {
    if (row.deleted || !allowedPreference(row.key, row.value)) continue;
    const entry = publicMemory(scope, row);
    (groups[entry.scope][entry.category] ??= []).push(entry);
  }
  return groups;
}

type MemoryMutation = { key: string; value: string; expectedVersion: number } |
  { id: string; value: string | null; expectedVersion?: number };

export async function mutateL1Memory(pool: Pool, scope: Scope, input: MemoryMutation) {
  const lookup = "key" in input ? input.key : preferenceKeys.find(key => memoryId(scope, key) === input.id);
  if (!lookup) throw new PublicApiError("AIC-DATA-8004");
  const { value, expectedVersion } = input;
  if (value !== null && !allowedPreference(lookup, value)) throw new PublicApiError("AIC-REQ-1001");
  return withCloudConsent(pool, scope[0], async tx => {
    const entries = await memories(tx, scope);
    const prior = entries.find(entry => entry.key === lookup);
    if ("id" in input && (!prior || (prior.deleted && value === null))) throw new PublicApiError("AIC-DATA-8004");
    if (expectedVersion !== undefined && expectedVersion !== (prior?.revision ?? 0)) {
      throw new PublicApiError("AIC-DATA-8005", { message: "该偏好已更新，请刷新后重试。" });
    }
    if ("key" in input && prior && !prior.deleted) throw new PublicApiError("AIC-DATA-8005", { message: "该偏好已存在。" });
    if (value !== null && entries.some(entry => entry.key === "memoryMode" && entry.value === "off")) {
      throw new PublicApiError("AIC-DATA-8005", { message: "长期偏好记忆已关闭。" });
    }
    const saved = await writeMemory(tx, scope, { key: lookup, value }, prior, "explicit");
    return { ...publicMemory(scope, { ...saved, key: lookup, value }), ...(value === null ? { deleted: true } : {}) };
  });
}

// A deleted key can only be recreated by an explicit edit against its current revision.
export async function editMemory(pool: Pool, scope: Scope, key: string, value: string | null, revision: number, modeRevision = 0) {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    if (!await lockConsent(tx, scope[0])) throw new PublicApiError("AIC-DATA-8001");
    const entries = await memories(tx, scope);
    const mode = entries.find(entry => entry.key === "memoryMode");
    const prior = entries.find(entry => entry.key === key);
    const allowed = key === "memoryMode" ||
      ((mode?.revision ?? 0) === modeRevision && (value === null || mode?.value !== "off"));
    const next = allowed && revision === (prior?.revision ?? 0)
      ? (await writeMemory(tx, scope, { key, value }, prior, "explicit")).revision : undefined;
    await tx.query("COMMIT");
    return next;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}

export async function recordMemory(tx: PoolClient, scope: Scope, changes: PreferenceChange[],
  source: "explicit" | "inferred", thread: string, options: { current?: Preference[]; restore?: boolean } = {}) {
  if (!changes.length) return;
  const entries = options.current ?? await memories(tx, scope);
  const disabled = entries.some(entry => entry.key === "memoryMode" && entry.value === "off");
  for (const change of changes) {
    const prior = entries.find(entry => entry.key === change.key);
    // Forgetting is still allowed while capture is off. A habitual statement
    // cannot resurrect a tombstone without a new instruction to remember it.
    if (disabled && (change.value !== null || !prior || source !== "explicit")) continue;
    if (source === "inferred" && prior) continue;
    if (prior?.deleted && (change.value === null || !options.restore)) continue;
    await writeMemory(tx, scope, change, prior, source, thread);
  }
}

async function writeMemory(tx: PoolClient, scope: Scope, { key, value }: { key: string; value: string | null },
  prior: Preference | undefined, source: "explicit" | "inferred", thread?: string) {
  const target = isUserPreference(key) ? userScope(scope) : scope;
  const { rows } = await tx.query<Pick<Preference, "revision" | "source" | "confidence" | "updatedAt">>(`INSERT INTO app.agent_user_memory
    (${identity},key,value,deleted_at,revision,source,confidence,source_thread_id)
    VALUES ($1,$2,$3,$4,$5,to_jsonb($6::text),CASE WHEN $6 IS NULL THEN now() END,$7,$8,$9,$10)
    ON CONFLICT (${identity},key) DO UPDATE SET value=excluded.value,deleted_at=excluded.deleted_at,
      revision=excluded.revision,source=excluded.source,confidence=excluded.confidence,
      source_thread_id=excluded.source_thread_id,updated_at=now()
    RETURNING revision,source,confidence::float8,updated_at AS "updatedAt"`,
  [...target,key,value,(prior?.revision ?? 0)+1,source,source === "explicit" ? 1 : 0.75,thread ?? null]);
  return rows[0];
}
