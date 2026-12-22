import test from "node:test";
import assert from "node:assert/strict";
import { adaptiveSteps,compactHistory,planningMessages } from "./steps.ts";
import type { UIMessage } from "ai";
import { approvalCheckpoint, readApproval, type Checkpoint } from "./approval.ts";

test("old and current approvals use the same task-bound proposal without rebuilding a second graph", () => {
  const proposal = { layoutPreset: "333", points: 1 };
  const current = approvalCheckpoint("task", proposal);
  const legacy = { version: 1, taskId: "task", proposal, snapshot: "legacy encrypted state" } as const;
  assert.deepEqual(readApproval(legacy, "task"), readApproval(current, "task"));
  assert.throws(() => readApproval(legacy, "other"));
  assert.throws(() => readApproval({ ...current, version: 3 } as unknown as Checkpoint, "task"));
  assert.throws(() => readApproval({ ...current, proposal: null } as unknown as Checkpoint, "task"));
});

test("planning removes drafts, retaining original tool calls",()=>{
  const tool = {type:"tool-call" as const,toolCallId:"c",toolName:"test",input:{}};
  assert.deepEqual(planningMessages([], [{role:"assistant",content:[{type:"text",text:"draft"},tool]}]),
    [{role:"assistant",content:[tool]}]);
});

test("long conversations preserve recent messages and remain unprivileged",()=>{
  const items = Array.from({length:50},(_,i):UIMessage=>({role:"user",id:String(i),parts:[{type:"text",text:"q"+i}]}));
  const result=compactHistory(items);
  assert.equal(result.length,25);
  assert.equal(result[0].role,"user");
  assert.deepEqual(result.slice(1),items.slice(-24));
});

test("pending approvals and consecutive tool errors disable further calls",async()=>{
  const flags: boolean[] = [];
  const prepare=adaptiveSteps(({ allowTools }) => {
    flags.push(allowTools);
    return { activeTools: allowTools ? ["test"] : [] };
  });
  const run=(outputs:object[])=>prepare({stepNumber:outputs.length,initialMessages:[],responseMessages:[],
    steps:outputs.map(output=>({content:[],toolCalls:[{}],toolResults:[{output}]}))} as unknown as Parameters<typeof prepare>[0]);
  assert.deepEqual((await run([]))?.activeTools,["test"]);
  assert.deepEqual((await run([{error:"1"}]))?.activeTools,["test"]);
  assert.deepEqual((await run([{error:"1"},{error:"2"}]))?.activeTools,[]);
  assert.deepEqual((await run([{confirmationRequired:true}]))?.activeTools,[]);
  assert.deepEqual(flags,[true,true,false,false]);
});
