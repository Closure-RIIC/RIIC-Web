import { Client } from "pg";

if (!process.env.DATABASE_MIGRATION_URL) throw new Error("DATABASE_MIGRATION_URL is required");
const client = new Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("CREATE EXTENSION IF NOT EXISTS vector");
  // Both conversions happen once per insertion, never once per search.
  // Legacy and keyword-only embeddings are not numeric vectors.
  await client.query(`ALTER TABLE app.agent_knowledge_chunk ADD COLUMN IF NOT EXISTS semantic vector(512)
    GENERATED ALWAYS AS (CASE WHEN embedding_model LIKE 'bge512:v1:%' THEN embedding::vector(512) END) STORED`);
  await client.query(`CREATE INDEX IF NOT EXISTS agent_knowledge_semantic
    ON app.agent_knowledge_chunk USING hnsw (semantic vector_cosine_ops)
    WHERE semantic IS NOT NULL`);
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
