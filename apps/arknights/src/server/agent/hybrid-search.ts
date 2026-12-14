import type { Pool } from "pg";
import { chunks, embed, fuse, terms, type Document, type Hit } from "@riic/agent-core/retrieval/hybrid";
import type { Scope } from "./cloud-store.ts";

const match = "user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4 AND policy_id=$5";
const fields = "ordinal,path,heading,body,parent";

export async function hybridSearch(pool: Pool, scope: Scope, policyId: string, files: Document[], query: string) {
  const tokens = [...new Set(terms(query))].slice(0,64);
  if (!tokens.length) return [];
  const values = [...scope,policyId];
  const existing = await pool.query(`SELECT 1 FROM app.agent_knowledge_chunk WHERE ${match} LIMIT 1`,values);
  if (!existing.rowCount) {
    const rows = chunks(files).map(chunk => {
      const words = terms(chunk.heading+" "+chunk.body);
      return {...chunk,terms:words.join(" "),embedding:embed(words)};
    });
    if (!rows.length) return [];
    // One statement publishes all chunks for the pinned resource snapshot or none.
    await pool.query(`INSERT INTO app.agent_knowledge_chunk
      (user_id,game_id,server_id,role_id,policy_id,${fields},terms,embedding)
      SELECT $1,$2,$3,$4,$5,${fields},terms,embedding FROM jsonb_to_recordset($6::jsonb)
      AS x(ordinal int,path text,heading text,body text,parent text,terms text,embedding text)
      ON CONFLICT DO NOTHING`, [...values,JSON.stringify(rows)]);
  }
  const lex = await pool.query<Hit>(`SELECT ${fields} FROM app.agent_knowledge_chunk,
    to_tsquery('simple',$6) q WHERE ${match} AND to_tsvector('simple',terms) @@ q
    ORDER BY ts_rank_cd(to_tsvector('simple',terms),q) DESC, ordinal LIMIT 20`,[...values,tokens.join(" | ")]);
  const vector = await pool.query("SELECT to_regtype('vector') IS NOT NULL AS available");
  if (!vector.rows[0].available) return lex.rows.slice(0,4);
  const sem = await pool.query<Hit>(`SELECT ${fields} FROM app.agent_knowledge_chunk WHERE ${match}
    AND (embedding::vector <=> $6::vector) < 0.92 ORDER BY embedding::vector <=> $6::vector,ordinal LIMIT 20`,
  [...values,embed(tokens)]);
  return fuse(lex.rows,sem.rows).slice(0,4);
}
