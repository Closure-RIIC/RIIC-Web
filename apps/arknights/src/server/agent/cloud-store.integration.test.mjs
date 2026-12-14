import process from "node:process";
import { URL } from "node:url";
import { hybridSearch } from "./hybrid-search.ts";
import { execFileSync } from "node:child_process";
import { decide } from "./tasks.ts";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { saveConversation, recentConversations, memories, editMemory } from "./cloud-store.ts";

test("four-dimensional isolation, stale writes and memory tombstones", async () => {
  const connectionString = process.env.AUTH_INTEGRATION_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw Error("isolated database required");
  const pool = new Pool({connectionString});
  const user = randomUUID(), another = randomUUID();
  const scope = [user,"arknights","official","100"];
  try {
    for (const id of [user,another]) await pool.query('INSERT INTO public."user" (id,name,email) VALUES ($1,$1,$2)',[id,id+"@example.test"]);
    const policyId = randomUUID();
    try {
      await pool.query("INSERT INTO app.agent_policy_version(id,kind,version,payload) VALUES ($1,'resources',-101,'{}')",[policyId]);
      const docs = [{path:"docs/game.md",content:"# 设施\n仅限常驻干员\n## 贸易站\n赤金订单收益增加"}, {path:"docs/other.md",content:"# 宿舍\n心情恢复"}];
      const hits = await hybridSearch(pool,scope,policyId,docs,"赤金订单");
      assert.equal(hits[0].heading,"设施 / 贸易站");
      assert.equal(hits[0].parent,"仅限常驻干员");
      assert.deepEqual(await hybridSearch(pool,scope.with(2,"other"),policyId,[],"赤金订单"),[]);
      assert.deepEqual(await hybridSearch(pool,scope,"unpublished",[],"赤金订单"),[]);
    } finally {
      await pool.query("DELETE FROM app.agent_policy_version WHERE id=$1",[policyId]);
    }
    const child = `
      import { Pool } from "pg";
      import { propose } from "./tasks.ts";
      const pool = new Pool({connectionString:process.env.AUTH_INTEGRATION_DATABASE_URL});
      const pending = await propose(pool, JSON.parse(process.argv[1]), "test", {rotation:"single_24", layoutPreset:"243"});
      console.log(pending.taskId);
      await pool.end();
    `;
    const taskId = execFileSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",child,JSON.stringify(scope)],
      {cwd:new URL(".",import.meta.url),encoding:"utf8"}).trim();
    await saveConversation(pool,scope,{id:"test",title:"initial",updatedAt:1,messages:[
      {role:"user",id:"q",parts:[{type:"text",text:"schedule"}]},
    ]});
    const [pending] = await recentConversations(pool,scope);
    assert.equal(pending.messages.at(-1).parts[0].output.taskId,taskId);
    let charged = 0;
    const execute = {
      prepare: async input => input, reserve: async (_, input) => input,
      run: async input => { charged++; return input; },
      commit: async (_, input) => input, release: async () => {},
    };
    const task = { scope, thread: "test", id: taskId };
    assert.equal((await decide(pool,{...task,scope:scope.with(3,"foreign")},{},execute)).state,"unavailable");
    const approve = () => decide(pool,task,{rotation:"abc_12_12_12"},execute);
    await Promise.all([approve(),approve()]);
    const replay = await approve();
    assert.equal(charged,1);
    assert.deepEqual(replay.result,{layoutPreset:"243",rotation:"abc_12_12_12"});
    const entry = {id:"test",title:"first",updatedAt:100,messages:[
      {role:"user",id:"q",parts:[{type:"text",text:"hello"},{type:"file",url:"private"}]},
      {role:"assistant",id:"a",parts:[{type:"reasoning",text:"private"},{type:"text",text:"answer"}]},
    ]};
    assert.equal(await saveConversation(pool,scope,entry,1),2);
    assert.equal(await saveConversation(pool,scope,{...entry,updatedAt:99,title:"stale"},1),undefined);
    const [loaded] = await recentConversations(pool,scope);
    assert.equal(loaded.title,"first");
    assert.equal(loaded.cloudVersion, 2);
    const writes = await Promise.all(["deviceA", "deviceB"].map(title =>
      saveConversation(pool, scope, { ...entry, title, updatedAt: Number.MAX_SAFE_INTEGER }, 2)));
    assert.deepEqual(writes.filter(Boolean), [3]);
    const [current] = await recentConversations(pool, scope);
    assert.notEqual(current.updatedAt, Number.MAX_SAFE_INTEGER);
    assert.equal(current.cloudVersion, 3);
    assert.equal(await saveConversation(pool, scope, { ...entry, messages: [
      {id:"orphan", role:"user", parts:[{type:"text", text:"orphan"}]},
    ] }, 3), undefined);
    assert.deepEqual(await recentConversations(pool, scope), [current]);
    assert.equal(loaded.messages.length,2);
    assert.ok(!JSON.stringify(loaded).includes("private"));
    assert.equal(await editMemory(pool,scope,"layout","243",0),1);
    for (const [i,change] of [another,"endfield","other","200"].entries()) {
      const isolated = scope.with(i,change);
      assert.deepEqual(await memories(pool,isolated),[]);
      assert.deepEqual(await recentConversations(pool,isolated),[]);
    }
    assert.equal(await editMemory(pool,scope,"layout",null,1),2);
    for (const revision of [0,1]) assert.equal(await editMemory(pool,scope,"layout","252",revision),undefined);
    assert.deepEqual(await memories(pool,scope),[{key:"layout",value:null,revision:2,deleted:true}]);
    assert.equal(await editMemory(pool,scope,"memoryMode","off",0),1);
    assert.equal(await editMemory(pool,scope,"verbosity","concise",0,1),undefined);
    assert.equal(await editMemory(pool,scope,"memoryMode","on",1),2);
    assert.equal(await editMemory(pool,scope,"verbosity","concise",0,0),undefined);
    assert.equal(await editMemory(pool,scope,"verbosity","concise",0,2),1);
  } finally {
    await pool.query('DELETE FROM public."user" WHERE id IN ($1,$2)', [user,another]);
    await pool.end();
  }
});
