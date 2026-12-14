import { MemorySaver, type BaseCheckpointSaver } from "@langchain/langgraph";

export type AgentCheckpointerOptions =
  | { kind: "memory" }
  | {
    kind: "postgres";
    /** Either a connection string or an existing `pg.Pool` (shared with the host). */
    connectionString?: string;
    pool?: unknown;
    /** Dedicated schema for LangGraph's own checkpoint tables (default `agent_langgraph`). */
    schema?: string;
    /** Run LangGraph's idempotent table setup (default true; disable when provisioned at deploy). */
    setup?: boolean;
  };

export const AGENT_CHECKPOINT_SCHEMA = "agent_langgraph";

/**
 * Native LangGraph checkpointers only: `MemorySaver` (tests / single process) or
 * `PostgresSaver` (durable interrupt → restart → resume). No custom serializer.
 */
export async function createAgentCheckpointer(options: AgentCheckpointerOptions = { kind: "memory" }): Promise<BaseCheckpointSaver> {
  if (options.kind === "memory") return new MemorySaver();
  const { PostgresSaver } = await import("@langchain/langgraph-checkpoint-postgres");
  const schema = options.schema ?? AGENT_CHECKPOINT_SCHEMA;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error("Invalid checkpoint schema name");
  let saver: InstanceType<typeof PostgresSaver>;
  if (options.pool) saver = new PostgresSaver(options.pool as ConstructorParameters<typeof PostgresSaver>[0], undefined, { schema });
  else if (options.connectionString) saver = PostgresSaver.fromConnString(options.connectionString, { schema });
  else throw new Error("PostgresSaver requires a pool or connection string");
  if (options.setup !== false) await saver.setup();
  return saver;
}
