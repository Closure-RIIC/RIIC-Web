import { vectorLiteral, type Encoder } from "@riic/agent-core/retrieval/hybrid";

// The embedding endpoint receives public documents and the user's search
// phrase. No history or credentials are forwarded. Disallow redirects.
export async function knowledgeEncoder(env = process.env): Promise<Encoder | undefined> {
  if (!env.AGENT_KB_VECTOR_ENABLED || env.AGENT_KB_VECTOR_ENABLED === "0") return;
  if (env.AGENT_KB_VECTOR_ENABLED !== "1") throw new Error("Invalid vector mode");
  const endpoint = new URL(env.AGENT_KB_EMBEDDING_URL || "http://127.0.0.1:11434");
  if (endpoint.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(endpoint.hostname)
    || endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash) {
    throw new Error("Expected local embedding service");
  }
  const model = env.AGENT_KB_EMBEDDING_MODEL?.trim();
  if (!model) throw new Error("Embedding model is required");
  const api = async (path: string, data?: unknown) => {
    const response = await fetch(new URL("/api/" + path, endpoint), {
      redirect: "error", signal: AbortSignal.timeout(data ? 60_000 : 4000),
      ...(data ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) } : {}),
    });
    if (!response.ok) throw new Error("Embedding service failed");
    return response.json();
  };
  const { models } = await api("tags");
  const digest = models.find((m: { name: string }) => m.name === model || m.name === model + ":latest")?.digest;
  if (!/^[a-f0-9]{64}$/.test(digest ?? "")) throw new Error("Missing embedding model digest");
  return {
    id: "bge512:v1:" + digest,
    async encode(texts, type) {
      const input = type === "query" ? texts.map(q => "为这个句子生成表示以用于检索相关文章：" + q.slice(0, 400)) : texts;
      const { embeddings } = await api("embed", { model, input, truncate: true, keep_alive: "10m" });
      if (!Array.isArray(embeddings) || embeddings.length !== input.length) throw new Error("Incomplete embeddings");
      for (const values of embeddings) vectorLiteral(values);
      return embeddings;
    },
  };
}
