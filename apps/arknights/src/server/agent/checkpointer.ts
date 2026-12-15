import "@tanstack/react-start/server-only";

import { getDatabasePool } from "@riic/platform-server/db";
import { AGENT_CHECKPOINT_SCHEMA, createAgentCheckpointer } from "@riic/agent-core/runtime";
import type { BaseCheckpointSaver } from "@langchain/langgraph";

let checkpointerPromise: Promise<BaseCheckpointSaver> | undefined;

/**
 * Shared LangGraph checkpointer for the Web host: durable `PostgresSaver` in schema
 * `agent_langgraph` whenever PostgreSQL is configured, or `MemorySaver` in DB-less dev/tests.
 */
export function getAgentCheckpointer(): Promise<BaseCheckpointSaver> {
  if (checkpointerPromise) return checkpointerPromise;
  const hasDatabase = Boolean(process.env.DATABASE_URL?.trim());
  const pending = hasDatabase
    ? createAgentCheckpointer({ kind: "postgres", pool: getDatabasePool(), schema: AGENT_CHECKPOINT_SCHEMA, setup: false })
    : createAgentCheckpointer({ kind: "memory" });
  checkpointerPromise = pending.catch(error => {
    // Allow subsequent requests to retry if the initial DB connection failed.
    checkpointerPromise = undefined;
    throw error;
  });
  return checkpointerPromise;
}

export function resetAgentCheckpointerForTest(saver?: BaseCheckpointSaver) {
  checkpointerPromise = saver ? Promise.resolve(saver) : undefined;
}
