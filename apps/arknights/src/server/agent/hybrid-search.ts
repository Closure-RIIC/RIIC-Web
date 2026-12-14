import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { chunks, distinctPassages, passageText, terms, vectorLiteral,
  type Document, type Encoder, type Hit } from "@riic/agent-core/retrieval/hybrid";
import type { Scope } from "./cloud-store.ts";
import { knowledgeEncoder } from "./knowledge-embedding.ts";

const match = "user_id=$1 AND game_id=$2 AND server_id=$3 AND role_id=$4 AND policy_id=$5";
const fields = "ordinal,path,heading,body,parent";
const columns = `user_id,game_id,server_id,role_id,policy_id,${fields},terms,embedding,embedding_model`;
const keywordOnly = "fts:v2";

type Indexed = Hit & { terms: string; embedding: string };
export type PreparedIndex = { model: string; fingerprint: string; rows: Indexed[] };

export function knowledgeFingerprint(files: Document[]) {
  return createHash("sha256").update(JSON.stringify(files.map(({ path, content }) => [path, content]))).digest("hex");
}

async function configuredEncoder(db: Pool | PoolClient) {
  const encoder = await knowledgeEncoder();
  if (encoder) {
    const extension = await db.query("SELECT to_regtype('vector') IS NOT NULL AND to_regclass('app.agent_knowledge_semantic') IS NOT NULL AS available");
    if (!extension.rows[0].available) throw new Error("pgvector is required for semantic retrieval");
  }
  return encoder;
}

// This expensive step runs before taking the publication lock. No index row
// becomes visible before the policy and its complete snapshot commit together.
export async function prepareKnowledgeIndex(files: Document[], encoder?: Encoder): Promise<PreparedIndex> {
  const rows = chunks(files).map(hit => ({
    ...hit, terms: terms(passageText(hit)).join(" "), embedding: "",
  }));
  if (encoder) {
    for (let i = 0; i < rows.length; i += 16) {
      const batch = rows.slice(i, i + 16);
      const vectors = await encoder.encode(batch.map(passageText), "document");
      if (vectors.length !== batch.length) throw new Error("Incomplete knowledge index");
      for (const [offset, vector] of vectors.entries()) batch[offset].embedding = vectorLiteral(vector);
    }
  }
  return { model: encoder?.id ?? keywordOnly, fingerprint: knowledgeFingerprint(files), rows };
}

export async function preparePublication(pool: Pool, files: Document[]) {
  const encoder = await configuredEncoder(pool);
  const index = await prepareKnowledgeIndex(files, encoder);
  if (!index.rows.length) throw new Error("Empty knowledge index");
  if (encoder && (await configuredEncoder(pool))?.id !== encoder.id) throw new Error("Embedding model changed during indexing");
  return index;
}

export async function storeKnowledgeIndex(db: Pool | PoolClient, scope: Scope, id: string, index: PreparedIndex) {
  if (!index.rows.length) return;
  // A single statement is also atomic on the lazy bootstrap path for old
  // installations. Concurrent readers can never observe a partial batch.
  await db.query(`INSERT INTO app.agent_knowledge_chunk (${columns})
    SELECT $1,$2,$3,$4,$5,${fields},terms,embedding,$6 FROM jsonb_to_recordset($7::jsonb)
      AS x(ordinal int,path text,heading text,body text,parent text,terms text,embedding text)
    ON CONFLICT (user_id,game_id,server_id,role_id,policy_id,ordinal) DO UPDATE
      SET embedding=excluded.embedding,embedding_model=excluded.embedding_model,terms=excluded.terms,
        path=excluded.path,heading=excluded.heading,body=excluded.body,parent=excluded.parent,updated_at=now()
      WHERE agent_knowledge_chunk.embedding_model='legacy'`, [...scope, id, index.model, JSON.stringify(index.rows)]);
}

async function ensureIndex(pool: Pool, scope: Scope, id: string, files: Document[], encoder?: Encoder) {
  const values = [...scope, id];
  const model = encoder?.id ?? keywordOnly;
  const existing = await pool.query(`SELECT embedding_model FROM app.agent_knowledge_chunk
    WHERE ${match} AND ordinal=0`, values);
  if (existing.rows[0]?.embedding_model === model) return;
  if (existing.rowCount && existing.rows[0].embedding_model !== "legacy") {
    throw new Error("Knowledge index model mismatch. Republish the resource version.");
  }
  // Only immutable public articles from the pinned publisher snapshot can be
  // copied. The actual search below always binds all four user dimensions.
  const copied = await pool.query(`INSERT INTO app.agent_knowledge_chunk (${columns})
    SELECT $1,$2,$3,$4,$5,c.ordinal,c.path,c.heading,c.body,c.parent,c.terms,c.embedding,c.embedding_model
    FROM app.agent_knowledge_chunk c JOIN app.agent_policy_version p ON p.id=c.policy_id
    WHERE c.policy_id=$5 AND p.kind='resources' AND p.status IN ('active','retired') AND c.user_id=p.author_id
      AND c.game_id=$2 AND c.server_id='published' AND c.role_id=$5 AND c.embedding_model=$6
    ON CONFLICT DO NOTHING`, [...values, model]);
  if (copied.rowCount) return;
  if (encoder) {
    // Do not run a many-minute re-embedding job in a user's request.
    const ready = await pool.query(`SELECT 1 FROM app.agent_knowledge_chunk WHERE ${match}
      AND ordinal=0 AND embedding_model=$6`, [...values, model]);
    if (!ready.rowCount) throw new Error("Semantic resource index unavailable. Republish resources.");
    return;
  }
  if (!files.length) return;
  await storeKnowledgeIndex(pool, scope, id, await prepareKnowledgeIndex(files));
}

export async function retrieveKnowledge(pool: Pool, scope: Scope, policyId: string,
  query: string, encoder?: Encoder, exactPaths: string[] = []) {
  const tokens = [...new Set(terms(query))].slice(0, 64);
  if (!tokens.length) return [];
  const values = [...scope, policyId, encoder?.id ?? keywordOnly];
  const target = `${match} AND embedding_model=$6`;
  const lexical = pool.query<Hit>(`SELECT ${fields} FROM app.agent_knowledge_chunk,
    to_tsquery('simple',$7) q WHERE ${target} AND lexemes @@ q
    ORDER BY ts_rank_cd(lexemes,q,32) DESC,ordinal LIMIT 40`, [...values, tokens.join(" | ")]);
  const semantic = async () => {
    if (!encoder) return [];
    const [vector] = await encoder.encode([query], "query");
    return (await pool.query<Hit>(`SELECT ${fields} FROM app.agent_knowledge_chunk
      WHERE ${target} AND semantic IS NOT NULL
      ORDER BY semantic <=> $7::vector(512) LIMIT 40`, [...values, vectorLiteral(vector)])).rows;
  };
  const [lex, sem] = await Promise.all([lexical, semantic()]);
  const ranked = distinctPassages([lex.rows, sem], 10);
  const explicit = new Set(exactPaths);
  return ranked.sort((a, b) => Number(explicit.has(b.path)) - Number(explicit.has(a.path))).slice(0, 5);
}

export async function hybridSearch(pool: Pool, scope: Scope, policyId: string, files: Document[], query: string, exactPaths?: string[]) {
  try {
    const encoder = await configuredEncoder(pool);
    await ensureIndex(pool, scope, policyId, files, encoder);
    return await retrieveKnowledge(pool, scope, policyId, query, encoder, exactPaths);
  } catch {
    console.error(JSON.stringify({ event: "agent_knowledge_index_unavailable", policyId }));
    throw new Error("知识库索引暂不可用，请检查资源版本和向量服务。");
  }
}
