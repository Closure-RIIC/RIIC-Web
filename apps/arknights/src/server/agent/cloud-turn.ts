import type { UIMessage } from "ai";
import type { PoolClient } from "pg";
import { cloudMessages } from "@riic/agent-core/memory/cloud-messages";
import { rollingSummary } from "@riic/agent-core/memory/history";
import type { Scope } from "./cloud-store.ts";

export function questionText(question: UIMessage) {
  return question.parts.every(part => part.type === "text")
    ? question.parts.map(part => part.text).join(" ").trim() : "";
}

const match = "user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4 AND thread_id=$5";
const identity = "user_id,game_id,server_id,role_id,thread_id";
const clock = "floor(extract(epoch from clock_timestamp()) * 1000)::bigint";
const historyWindow = 64;
export type Turn = {
  scope: Scope;
  thread: string;
  version: number;
  revision?: string;
  question: UIMessage;
  modelId?: string;
  retry: boolean;
  preferenceEvidence?: boolean;
};

/** Called in the same transaction as model admission. Only the latest raw
 * user text can enter storage. Decoded attachments and compacted model history
 * are never part of the write. The version identifies one accepted turn. */
export async function beginTurn(tx: PoolClient, turn: Turn) {
  const { thread, scope, question, version, retry, modelId } = turn;
  const args = [...scope, thread];
  if (question?.role !== "user" || typeof question.id !== "string" || !question.id || question.id.length > 200) return false;
  const [plain] = cloudMessages([question]);
  const text = plain?.parts.flatMap(p => p.type === "text" ? [p.text] : []).join(" ").trim();
  const message = plain ?? { id: question.id, role: "user", parts: [{ type: "text", text: "📎" }] };
  const metadata = { serverTurns: true, ...(modelId && { modelId }) };
  const saved = version === 0
    ? await tx.query(`INSERT INTO app.agent_thread (${identity},revision,metadata)
        VALUES ($1,$2,$3,$4,$5,${clock},$6) ON CONFLICT DO NOTHING RETURNING version`,
      [...args, { ...metadata, title: [...(text || "📎").replace(/\s+/g, " ")].slice(0, 40).join("") }])
    : await tx.query(`UPDATE app.agent_thread SET version=version+1,
        updated_at=now(),revision=greatest(revision+1,${clock}),metadata=metadata || $7::jsonb
        WHERE ${match} AND version=$6 AND revision=$8 RETURNING version`, [...args, version, metadata, turn.revision]);
  if (!saved.rowCount) return false;
  const { rows: [last] } = await tx.query(`SELECT position,payload->>'id' AS id FROM app.agent_message
    WHERE ${match} AND payload->>'role'='user' ORDER BY position DESC LIMIT 1`, args);
  if (last?.id === question.id) {
    // A retry may replace only the final answer, never rewrite a question.
    return retry && !!(await tx.query(`SELECT 1 FROM app.agent_message WHERE ${match} AND position=$6
      AND payload-'preferenceEvidence'=$7::jsonb`, [...args, last.position, message])).rowCount;
  }
  if ((retry && last) || (await tx.query(`SELECT 1 FROM app.agent_message WHERE ${match}
      AND payload->>'id'=$6 LIMIT 1`, [...args, question.id])).rowCount) return false;
  await tx.query(`INSERT INTO app.agent_message (${identity},position,payload)
    SELECT $1,$2,$3,$4,$5,coalesce(max(position),0)+1,$6 FROM app.agent_message WHERE ${match}`,
  [...args, { ...message, ...(turn.preferenceEvidence ? { preferenceEvidence: true } : {}) }]);
  return true;
}

/** The server drains the filtered SDK stream, including after a disconnect.
 * Never overwrite a newer turn or replace a delivered reply with an empty retry. */
export async function finishTurn(tx: PoolClient, turn: Turn, reply: UIMessage) {
  const args = [...turn.scope, turn.thread];
  const [message] = cloudMessages([reply]);
  if (!message || message.role !== "assistant") return false;
  const owner = await tx.query(`SELECT 1 FROM app.agent_thread WHERE ${match} AND version=$6 FOR UPDATE`,
    [...args, turn.version + 1]);
  if (!owner.rowCount) return false;
  const { rows: [last] } = await tx.query(`SELECT position,payload->>'id' AS id FROM app.agent_message
    WHERE ${match} AND payload->>'role'='user' ORDER BY position DESC LIMIT 1`, args);
  if (last?.id !== turn.question.id) return false;
  // Record an early interruption even before any safe text was emitted.
  // A retry with no visible parts must leave the previously delivered answer intact.
  const saved = await tx.query(`INSERT INTO app.agent_message (${identity},position,payload)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (${identity},position) DO UPDATE
    SET payload=excluded.payload,updated_at=now()
    WHERE jsonb_array_length(excluded.payload->'parts')>0`, [...args, last.position + 1, message]);
  if (!saved.rowCount) return false;
  // Bounded work even after years of chat. Keep the opening goal as well as
  // recent milestones. The full log stays in agent_message.
  const { rows } = await tx.query<{ payload: UIMessage }>(`SELECT payload FROM app.agent_message
    WHERE ${match} AND (position<=8 OR position>$6) ORDER BY position`, [...args, last.position - historyWindow]);
  const summary = rollingSummary(rows.map(r => r.payload));
  await tx.query(`UPDATE app.agent_thread SET summary=$6,revision=greatest(revision+1,${clock}),
    updated_at=now() WHERE ${match}`, [...args, summary]);
  return true;
}

export async function previousPreferenceEvidence(tx: PoolClient, scope: Scope, thread: string) {
  const { rows } = await tx.query<{ payload: UIMessage }>(`SELECT payload FROM app.agent_message
    WHERE user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4 AND thread_id<>$5
      AND payload @> '{"role":"user","preferenceEvidence":true}' ORDER BY updated_at DESC LIMIT 30`, [...scope, thread]);
  return rows.map(row => questionText(row.payload)).filter(Boolean);
}

// The version is assigned at admission. A device can see that version before
// the answer arrives, so also compare the revision when admitting a follow-up.
export async function storedTurnHistory(db: PoolClient, scope: Scope, thread: string, version: number) {
  const { rows: [row] } = await db.query<{ revision: string; summary: string; messages: UIMessage[] }>(
    `SELECT revision::text, summary, (SELECT coalesce(jsonb_agg(payload ORDER BY position), '[]'::jsonb) FROM (
       SELECT position, payload-'preferenceEvidence' AS payload FROM app.agent_message
       WHERE ${match} ORDER BY position DESC LIMIT ${historyWindow}
     ) recent) AS messages FROM app.agent_thread WHERE ${match} AND version=$6`,
    [...scope, thread, version]);
  if (row) return { revision: row.revision, messages: row.messages,
    summary: row.messages.length === historyWindow ? row.summary : undefined };
}
