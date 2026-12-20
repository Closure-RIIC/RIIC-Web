import { vectorLiteral, type Encoder } from "@riic/agent-core/retrieval/hybrid";

export class EmbeddingServiceUnavailable extends Error {}

const transientStatus = new Set([408, 429, 500, 502, 503, 504]);
const transientConnection = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);

function isTemporaryConnectionFailure(error: unknown) {
  if (error instanceof DOMException && error.name === "TimeoutError") return true;
  if (!(error instanceof TypeError) || !error.cause || typeof error.cause !== "object") return false;
  return "code" in error.cause && typeof error.cause.code === "string" && transientConnection.has(error.cause.code);
}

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
  const api = async (path: string, timeoutMs: number, data?: unknown) => {
    try {
      const response = await fetch(new URL("/api/" + path, endpoint), {
        redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        ...(data ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) } : {}),
      });
      if (transientStatus.has(response.status)) throw new EmbeddingServiceUnavailable("Embedding service temporarily unavailable");
      if (!response.ok) throw new Error("Embedding service failed");
      return await response.json();
    } catch (error) {
      if (isTemporaryConnectionFailure(error)) throw new EmbeddingServiceUnavailable("Embedding service temporarily unreachable");
      throw error;
    }
  };
  const { models } = await api("tags", 4000);
  const digest = models.find((m: { name: string }) => m.name === model || m.name === model + ":latest")?.digest;
  if (!/^[a-f0-9]{64}$/.test(digest ?? "")) throw new Error("Missing embedding model digest");
  return {
    id: "bge512:v1:" + digest,
    async encode(texts, type) {
      const input = type === "query" ? texts.map(q => "为这个句子生成表示以用于检索相关文章：" + q.slice(0, 400)) : texts;
      const { embeddings } = await api("embed", type === "query" ? 4000 : 60_000,
        { model, input, truncate: true, keep_alive: "10m" });
      if (!Array.isArray(embeddings) || embeddings.length !== input.length) throw new Error("Incomplete embeddings");
      for (const values of embeddings) vectorLiteral(values);
      return embeddings;
    },
  };
}
