import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { chunks, distinctPassages, expandParentPassages, passageCount, passageText, terms, vectorLiteral,
  type Document, type Encoder, type Hit } from "@riic/agent-core/retrieval/hybrid";
import { EmbeddingServiceUnavailable, knowledgeEncoder } from "./knowledge-embedding.ts";

const match = "game_id=$1 AND policy_id=$2";
const fields = "ordinal,path,heading,body,parent";
const columns = `game_id,policy_id,${fields},terms,embedding,embedding_model`;
const keywordOnly = "fts:v2";
const semanticModel = /^bge512:v1:[a-f0-9]{64}$/;

type Indexed = Hit & { terms: string; embedding: string };
export type PreparedIndex = { model: string; fingerprint: string; rows: Indexed[] };

export function knowledgeFingerprint(files: Document[]) {
  return createHash("sha256").update(JSON.stringify(files.map(({ path, content }) => [path, content]))).digest("hex");
}

async function configuredEncoder(db: Pool | PoolClient) {
  if (process.env.AGENT_KB_VECTOR_ENABLED === "1") {
    const extension = await db.query(`SELECT to_regtype('vector') IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('app.agent_knowledge_chunk')
        AND attname='semantic' AND NOT attisdropped AND attgenerated='s'
    ) AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('app.agent_knowledge_semantic')
      AND indrelid=to_regclass('app.agent_knowledge_chunk') AND indisvalid) AS available`);
    if (!extension.rows[0].available) throw new Error("pgvector is required for semantic retrieval");
  }
  return knowledgeEncoder();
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
  if (encoder && (await knowledgeEncoder())?.id !== encoder.id) throw new Error("Embedding model changed during indexing");
  return index;
}

async function readIndexState(db: Pool | PoolClient, gameId: string, id: string, files?: Document[]) {
  const { rows } = await db.query<{ model: string; size: number; complete: boolean; embedded: boolean }>(
    `SELECT embedding_model AS model,count(*)::int AS size,
      min(ordinal)=0 AND max(ordinal)::bigint+1=count(*) AS complete,
      bool_and(embedding<>'') AS embedded
    FROM app.agent_knowledge_chunk WHERE ${match} GROUP BY embedding_model`, [gameId, id]);
  const [state] = rows;
  if (!state) return undefined;
  // The remaining ordinals can still be dense if the tail was truncated.
  if (rows.length !== 1 || !state.complete || (semanticModel.test(state.model) && !state.embedded)
      || (files?.length && state.model !== "legacy" && state.size !== passageCount(files))) {
    throw new Error("Incomplete knowledge index. Republish resources.");
  }
  return state;
}

export async function storeKnowledgeIndex(db: Pool | PoolClient, gameId: string, id: string, index: PreparedIndex) {
  if (!index.rows.length) return;
  // A single statement is also atomic on the lazy bootstrap path for old
  // installations. Concurrent readers can never observe a partial batch.
  await db.query(`INSERT INTO app.agent_knowledge_chunk (${columns})
    SELECT $1,$2,${fields},terms,embedding,$3 FROM jsonb_to_recordset($4::jsonb)
      AS x(ordinal int,path text,heading text,body text,parent text,terms text,embedding text)
    ON CONFLICT (game_id,policy_id,ordinal) DO UPDATE
      SET embedding=excluded.embedding,embedding_model=excluded.embedding_model,terms=excluded.terms,
        path=excluded.path,heading=excluded.heading,body=excluded.body,parent=excluded.parent,updated_at=now()
      WHERE agent_knowledge_chunk.embedding_model='legacy'`, [gameId, id, index.model, JSON.stringify(index.rows)]);
  const stored = await readIndexState(db, gameId, id);
  if (stored?.model !== index.model || stored.size !== index.rows.length) {
    throw new Error("Conflicting knowledge index. Republish resources.");
  }
}

async function ensureIndex(pool: Pool, gameId: string, id: string, files: Document[], model: string) {
  const existing = await readIndexState(pool, gameId, id, files);
  if (existing?.model === model) return;
  if (existing && existing.model !== "legacy") {
    throw new Error("Knowledge index model mismatch. Republish the resource version.");
  }
  if (model !== keywordOnly) throw new Error("Semantic resource index unavailable. Republish resources.");
  if (files.length) await storeKnowledgeIndex(pool, gameId, id, await prepareKnowledgeIndex(files));
}

function warnDegraded(gameId: string, policyId: string, stage: "discovery" | "query") {
  console.warn(JSON.stringify({ event: "agent_knowledge_lexical_fallback", gameId, policyId, stage }));
}

export function knowledgeIndexUnavailable(gameId: string, policyId: string | undefined) {
  console.error(JSON.stringify({ event: "agent_knowledge_index_unavailable", gameId, policyId }));
  return new Error("知识库索引暂不可用，请检查资源版本和向量服务。");
}

async function searchIndex(pool: Pool, gameId: string, policyId: string, query: string,
  model: string, encoder: Encoder | undefined, exactPaths: string[], onEmbeddingUnavailable?: () => void) {
  const tokens = [...new Set(terms(query))].slice(0, 64);
  if (!tokens.length && !exactPaths.length) return [];
  const values = [gameId, policyId, model];
  const target = `${match} AND embedding_model=$3`;
  // Keep the common predicate indexable. An OR against an empty path list
  // prevents PostgreSQL from combining the version and GIN bitmap scans.
  const matches = exactPaths.length ? "(lexemes @@ q OR path=ANY($5::text[]))" : "lexemes @@ q";
  const lexical = pool.query<Hit>(`WITH parsed AS MATERIALIZED (
    SELECT to_tsquery('simple',$4) AS q
  ), best_passage AS (
    SELECT DISTINCT ON (path) ${fields},path=ANY($5::text[]) AS exact,ts_rank(lexemes,q,32) AS score
    FROM app.agent_knowledge_chunk CROSS JOIN parsed
    WHERE ${target} AND ${matches}
    ORDER BY path,score DESC NULLS LAST,ordinal
  ) SELECT ${fields} FROM best_passage ORDER BY exact DESC,score DESC NULLS LAST,ordinal LIMIT 64`,
    [...values, tokens.join(" | ") || null, exactPaths]);
  const semantic = async () => {
    if (!encoder || !tokens.length) return [];
    let literal: string;
    try {
      const [vector] = await encoder.encode([query], "query");
      literal = vectorLiteral(vector);
    } catch (error) {
      if (!(error instanceof EmbeddingServiceUnavailable) || !onEmbeddingUnavailable) throw error;
      onEmbeddingUnavailable();
      return [];
    }
    // Restrict candidates before ranking so retained versions cannot exhaust
    // the approximate index's search beam. This corpus is a few thousand rows.
    return (await pool.query<Hit>(`WITH candidates AS MATERIALIZED (
      SELECT ordinal,semantic FROM app.agent_knowledge_chunk WHERE ${target} AND semantic IS NOT NULL
    ), top_hits AS (
      SELECT ordinal,semantic <=> $4::vector(512) AS distance FROM candidates ORDER BY distance,ordinal LIMIT 40
    ) SELECT ${fields} FROM top_hits JOIN app.agent_knowledge_chunk USING (ordinal)
      WHERE ${target} ORDER BY distance,ordinal`, [...values, literal])).rows;
  };
  const [lex, sem] = await Promise.all([lexical, semantic()]);
  return distinctPassages([lex.rows, sem], 5, exactPaths, query);
}

export async function retrieveKnowledge(pool: Pool, gameId: string, policyId: string,
  query: string, encoder?: Encoder, exactPaths: string[] = []) {
  return searchIndex(pool, gameId, policyId, query, encoder?.id ?? keywordOnly, encoder, exactPaths);
}

export async function hybridSearch(pool: Pool, gameId: string, policyId: string, files: Document[],
  query: string, exactPaths: string[] = [], options: { requireSemantic?: boolean } = {}) {
  try {
    let encoder: Encoder | undefined;
    let model: string;
    try {
      encoder = await configuredEncoder(pool);
      if (options.requireSemantic && !encoder) throw new Error("Semantic retrieval is required");
      model = encoder?.id ?? keywordOnly;
      await ensureIndex(pool, gameId, policyId, files, model);
    } catch (error) {
      if (options.requireSemantic || !(error instanceof EmbeddingServiceUnavailable)) throw error;
      const existing = await readIndexState(pool, gameId, policyId, files);
      if (!existing || !semanticModel.test(existing.model)) {
        throw new Error("Semantic resource index unavailable", { cause: error });
      }
      model = existing.model;
      warnDegraded(gameId, policyId, "discovery");
    }
    const hits = await searchIndex(pool, gameId, policyId, query, model, encoder, exactPaths,
      options.requireSemantic ? undefined : () => warnDegraded(gameId, policyId, "query"));
    return files.length ? expandParentPassages(files, hits) : hits;
  } catch {
    throw knowledgeIndexUnavailable(gameId, policyId);
  }
}

export async function pruneKnowledgeIndexes(pool: Pool) {
  // The successor's publication records when the old snapshot was retired.
  // Its immutable payload remains available for rebuilding on rollback.
  return pool.query(`DELETE FROM app.agent_knowledge_chunk c USING app.agent_policy_version p
    WHERE c.policy_id=p.id AND p.kind='resources' AND p.status='retired'
      AND EXISTS (SELECT 1 FROM app.agent_policy_version successor
        WHERE successor.kind='resources' AND successor.published_at > p.published_at
          AND successor.published_at < now()-interval '7 days')`);
}
