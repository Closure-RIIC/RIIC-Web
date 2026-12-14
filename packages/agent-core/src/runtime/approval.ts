import { Command, entrypoint, interrupt, MemorySaver } from "@langchain/langgraph";

export type Proposal = Record<string, unknown>;
export type Checkpoint = { version: 1; taskId: string; proposal: Proposal; snapshot: string };

// The graph contains no billing or solver effects. Only the database claim owner
// can consume its decision. Keep the serialized graph server-side.
function workflow(saver: MemorySaver) {
  return entrypoint({ name: "approve-action-v1", checkpointer: saver }, async (proposal: Proposal) => {
    const patch = interrupt<Proposal, Proposal>(proposal);
    return { ...proposal, ...patch };
  });
}

export async function pause(taskId: string, proposal: Proposal): Promise<Checkpoint> {
  const saver = new MemorySaver();
  const result = await workflow(saver).invoke(proposal, { configurable: { thread_id: taskId } });
  if (!result || !("__interrupt__" in result)) throw new Error("Action was not suspended");
  const snapshot = JSON.stringify([saver.storage,saver.writes], function (key,value) {
    const original = this[key];
    return original instanceof Uint8Array ? { binary: Buffer.from(original).toString("base64") } : value;
  });
  return { version:1, taskId, proposal, snapshot };
}

export async function resume(checkpoint: Checkpoint, patch: Proposal) {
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
