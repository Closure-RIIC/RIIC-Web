import { Command, entrypoint, interrupt, MemorySaver } from "@langchain/langgraph";

export type Proposal = Record<string, unknown>;
export type Checkpoint = { taskId: string; proposal: Proposal } &
  ({ version: 1; snapshot: string } | { version: 2 });

// Reader for v1 approvals, already persisted before the native saver migration.
function workflow(saver: MemorySaver) {
  return entrypoint({ name: "approve-action-v1", checkpointer: saver }, async (proposal: Proposal) => {
    const patch = interrupt<Proposal, Proposal>(proposal);
    return { ...proposal, ...patch };
  });
}

export async function pause(taskId: string, proposal: Proposal): Promise<Checkpoint> {
  // Authorization lives on the locked application task. Only multi-step plans
  // carry a separate, native LangGraph cursor.
  return { version: 2, taskId, proposal };
}

export async function resume(checkpoint: Checkpoint, patch: Proposal) {
  if (checkpoint.version === 2) return { ...checkpoint.proposal, ...patch };
  if (checkpoint.version !== 1) throw new Error("Unknown checkpoint format");
  const saver = new MemorySaver();
  [saver.storage,saver.writes] = JSON.parse(checkpoint.snapshot, (_,value) =>
    value && typeof value.binary === "string" ? Buffer.from(value.binary,"base64") : value);
  const result = await workflow(saver).invoke(new Command({ resume:patch }), {
    configurable: { thread_id:checkpoint.taskId },
  });
  if (!result || "__interrupt__" in result) throw new Error("Action did not resume");
  return result;
}
