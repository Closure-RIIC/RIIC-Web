import process from "node:process";
import { URL } from "node:url";
import { agentPlanReferences } from "../../agent-plan-reference.ts";
import { hybridSearch } from "./hybrid-search.ts";
import { execFileSync } from "node:child_process";
import { decide } from "./tasks.ts";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { PRIVACY_VERSION, TERMS_VERSION } from "@riic/arknights-domain/legal-policy";
import { register, registerHooks } from "node:module";
register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(id, ctx, next) {
  return id === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(id, ctx);
} });
Object.assign(process.env, { ACCOUNT_CLOUD_SYNC_ENABLED: "1", BETA_BUSINESS_DB_ENABLED: "1" });
const { saveConversation, recentConversations, memories, editMemory, lockConsent, recordMemory, importConversation,
  listThreads, readThread, listL1Memory, mutateL1Memory, withCloudConsent } = await import("./cloud-store.ts");

test("four-dimensional isolation, stale writes and memory tombstones", async () => {
  const connectionString = process.env.AUTH_INTEGRATION_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw Error("isolated database required");
  const pool = new Pool({connectionString});
  const user = randomUUID(), another = randomUUID();
  const scope = [user,"arknights","official","100"];
  try {
    for (const id of [user,another]) await pool.query('INSERT INTO public."user" (id,name,email) VALUES ($1,$1,$2)',[id,id+"@example.test"]);
    await pool.query("INSERT INTO app.policy_consent (id,user_id,terms_version,privacy_version,accepted_at) VALUES ($1,$2,$3,$4,now())",
      [randomUUID(), user, TERMS_VERSION, PRIVACY_VERSION]);
    const policyId = randomUUID();
    try {
      await pool.query("INSERT INTO app.agent_policy_version(id,kind,version,payload) VALUES ($1,'resources',-101,'{}')",[policyId]);
      const docs = [{path:"docs/game.md",content:"# 设施\n仅限常驻干员\n## 贸易站\n赤金订单收益增加"}, {path:"docs/other.md",content:"# 宿舍\n心情恢复"}];
      const hits = await hybridSearch(pool,scope[1],policyId,docs,"赤金订单");
      assert.equal(hits[0].heading,"设施 / 贸易站");
      assert.equal(hits[0].parent,"仅限常驻干员");
      assert.deepEqual(await hybridSearch(pool,scope[1],policyId,[],"赤金订单"),hits);
      assert.deepEqual(await hybridSearch(pool,"endfield",policyId,[],"赤金订单"),[]);
      assert.deepEqual(await hybridSearch(pool,scope[1],"unpublished",[],"赤金订单"),[]);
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
    const [deleted] = await memories(pool,scope);
    assert.deepEqual({ key: deleted.key, value: deleted.value, revision: deleted.revision, deleted: deleted.deleted },
      {key:"layout",value:null,revision:2,deleted:true});
    const record = async (changes, source) => {
      const tx = await pool.connect();
      try {
        await tx.query("BEGIN");
        assert.equal(await lockConsent(tx, scope[0]), true);
        await recordMemory(tx, scope, changes, source, "test");
        await tx.query("COMMIT");
      } catch (error) {
        await tx.query("ROLLBACK");
        throw error;
      } finally { tx.release(); }
    };
    await record([{key:"layout",value:"252"}, {key:"schedule_focus",value:"convenience"}], "inferred");
    assert.deepEqual((await memories(pool,scope)).find(row => row.key === "layout"), deleted);
    const inferred = (await memories(pool,scope)).find(row => row.key === "schedule_focus");
    assert.equal(inferred.source, "inferred");
    assert.equal(inferred.confidence, 0.75);
    assert.equal(inferred.scope, "role");
    assert.equal(await editMemory(pool,scope,"schedule_focus","production",inferred.revision),2);
    await record([{key:"schedule_focus",value:"convenience"}], "inferred");
    assert.equal((await memories(pool,scope)).find(row => row.key === "schedule_focus").value,"production");
    assert.equal(await editMemory(pool,scope,"memoryMode","off",0),1);
    assert.equal(await editMemory(pool,scope,"verbosity","concise",0,1),undefined);
    assert.equal(await editMemory(pool,scope,"memoryMode","on",1),2);
    assert.equal(await editMemory(pool,scope,"verbosity","concise",0,0),undefined);
    assert.equal(await editMemory(pool,scope,"verbosity","concise",0,2),1);
    assert.deepEqual((await memories(pool,scope.with(3,"200"))).map(row => [row.key,row.scope]),
      [["memoryMode","user"],["verbosity","user"]]);
    await pool.query("UPDATE app.policy_consent SET revoked_at=now() WHERE user_id=$1", [user]);
    await assert.rejects(editMemory(pool,scope,"layout","252",2,2));
    await assert.rejects(saveConversation(pool,scope,{ ...entry,id:"revoked" }));
    assert.equal((await memories(pool,scope)).find(row => row.key === "layout").deleted,true);
  } finally {
    await pool.query('DELETE FROM public."user" WHERE id IN ($1,$2)', [user,another]);
    await pool.end();
  }
});

test("thread pagination, explicit local import and versioned L1 management", async () => {
  const connectionString = process.env.AUTH_INTEGRATION_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw Error("isolated database required");
  const pool = new Pool({ connectionString });
  const user = randomUUID();
  const scope = [user, "arknights", "official", "100"];
  const asUser = operation => withCloudConsent(pool, user, operation);
  const message = (id, text) => ({ role: "user", id, parts: [{ type: "text", text }] });
  const taskId = randomUUID();
  const runId = randomUUID();
  const entry = { id: "a", title: "Imported", selectedModel: "glm", updatedAt: 1, messages: [message("q", "hello"),
    { role: "assistant", id: "a", parts: [
      { type: "reasoning", text: "private reasoning" },
      { type: "tool-calculate_training", toolCallId: "tool1", state: "output-available", input: { secret: true }, output: { secret: true } },
      { type: "tool-solve_schedule", toolCallId: taskId, state: "output-available", input: {}, output: { taskId, artifactId: randomUUID() } },
    ] },
  ] };
  try {
    await pool.query('INSERT INTO public."user" (id,name,email) VALUES ($1,$1,$2)', [user, `${user}@example.test`]);
    await pool.query("INSERT INTO app.policy_consent (id,user_id,terms_version,privacy_version,accepted_at) VALUES ($1,$2,$3,$4,now())",
      [randomUUID(), user, TERMS_VERSION, PRIVACY_VERSION]);
    assert.deepEqual(await Promise.all([importConversation(pool, scope, entry), importConversation(pool, scope, entry)]),
      [{ id: "a", version: 1 }, { id: "a", version: 1 }]);
    await assert.rejects(importConversation(pool, scope, { ...entry, title: "changed" }), { status: 409 });
    const imported = await asUser(tx => readThread(tx, scope, "a"));
    assert.equal(imported.modelId, "glm");
    assert.deepEqual(imported.messages[1].parts, [{ type: "tool-calculate_training", toolCallId: "tool1",
      state: "output-available", input: {}, output: {} }]);
    assert.deepEqual(imported.suspendedTasks, []);
    assert.equal(await asUser(tx => readThread(tx, scope.with(3, "200"), "a")), undefined);
    await saveConversation(pool, scope, { ...entry, id: "b", messages: Array.from({ length: 201 }, (_, i) => message(`m${i}`, `turn ${i}`)) });
    await pool.query("UPDATE app.agent_thread SET updated_at='2026-12-01T00:00:00.123456Z' WHERE user_id=$1", [user]);
    const first = await asUser(tx => listThreads(tx, scope, 1));
    assert.deepEqual(first.threads.map(thread => thread.id), ["b"]);
    assert.equal(first.nextCursor.time, "2026-12-01T00:00:00.123456Z");
    const second = await asUser(tx => listThreads(tx, scope, 1, first.nextCursor));
    assert.deepEqual(second.threads.map(thread => thread.id), ["a"]);
    assert.equal(second.nextCursor, undefined);
    assert.equal((await asUser(tx => readThread(tx, scope, "b"))).messages.length, 201);
    assert.equal((await recentConversations(pool, scope)).find(thread => thread.id === "b").messages.length, 200);

    const artifactId = randomUUID();
    const pendingId = randomUUID(), expiredId = randomUUID(), choiceId = randomUUID();
    await pool.query(`INSERT INTO app.agent_plan_artifact (id,user_id,plan,meta,expires_at)
      VALUES ($1,$2,'{}','{}',now()+interval '1 day')`, [artifactId, user]);
    await pool.query(`INSERT INTO app.agent_run (id,user_id,conversation_id,idempotency_key,request_hash,state,settlement,policy,rate_version,filter_version)
      VALUES ($1,$2,'a',$1,'test','failed','settled','{}','test','test')`, [runId, user]);
    const task = (id, kind, state, proposal, result = null, expired = false) => pool.query(
      `INSERT INTO app.agent_task_run (user_id,game_id,server_id,role_id,thread_id,task_id,kind,state,checkpoint,result,created_at)
      VALUES ($1,$2,$3,$4,'a',$5,$6,$7,$8,$9,now()-CASE WHEN $10 THEN interval '8 days' ELSE interval '0 days' END)`,
      [...scope, id, kind, state, { proposal }, result, expired]);
    await task(taskId, "schedule", "completed", { layoutPreset: "243" }, { artifactId });
    await task(pendingId, "schedule", "pending", { layoutPreset: "243" });
    await task(expiredId, "schedule", "pending", { layoutPreset: "243" }, null, true);
    await task(choiceId, "choice", "completed", { question: "目标？", options: ["赤金", "经验"], basis: "上下文不足" }, { option: 1, runId });
    await saveConversation(pool, scope, { ...entry, messages: [...entry.messages,
      { role: "assistant", id: "expired", parts: [{ type: "tool-solve_schedule", toolCallId: expiredId, state: "output-available", output: { taskId: expiredId } }] },
    ] }, 1);
    const withTasks = await asUser(tx => readThread(tx, scope, "a"));
    const cards = new Map(withTasks.messages.flatMap(item => item.parts).flatMap(part => part.output?.taskId ? [[part.output.taskId, part.output]] : []));
    assert.deepEqual(agentPlanReferences(withTasks.messages), [artifactId], "completed cloud cards carry a reference before status polling");
    assert.equal(cards.get(taskId).artifactId, artifactId);
    assert.equal(cards.get(taskId).taskState, "completed");
    assert.equal(cards.get(pendingId).taskState, "pending");
    assert.equal(cards.get(expiredId).taskState, "unavailable");
    assert.deepEqual([cards.get(choiceId).basis, cards.get(choiceId).selected, cards.get(choiceId).retryable], ["上下文不足", 1, true]);
    assert.deepEqual(new Set(withTasks.suspendedTasks.map(item => item.id)), new Set([pendingId, choiceId]));
    assert.equal((await asUser(tx => listThreads(tx, scope, 2))).threads.find(thread => thread.id === "a").hasSuspendedTask, true);
    assert.deepEqual(await importConversation(pool, scope, entry), { id: "a", version: 2 });

    await assert.rejects(mutateL1Memory(pool, scope, { key: "inventory", value: "123", expectedVersion: 0 }), { status: 400 });
    const layout = await mutateL1Memory(pool, scope, { key: "layout", value: "243", expectedVersion: 0 });
    const verbosity = await mutateL1Memory(pool, scope, { key: "verbosity", value: "concise", expectedVersion: 0 });
    const otherRole = scope.with(3, "200");
    assert.equal((await asUser(tx => listL1Memory(tx, otherRole))).user.style_preference[0].id, verbosity.id);
    await assert.rejects(mutateL1Memory(pool, otherRole, { id: layout.id, value: "252", expectedVersion: 1 }), { status: 404 });
    await assert.rejects(mutateL1Memory(pool, scope, { id: layout.id, value: "252", expectedVersion: 0 }), { status: 409 });
    const changed = await mutateL1Memory(pool, scope, { id: layout.id, value: "252", expectedVersion: 1 });
    assert.deepEqual([changed.version, changed.source, changed.confidence], [2, "explicit", 1]);
    const deleted = await mutateL1Memory(pool, scope, { id: layout.id, value: null, expectedVersion: 2 });
    assert.deepEqual([deleted.version, deleted.deleted], [3, true]);
    await asUser(tx => recordMemory(tx, scope, [{ key: "layout", value: "243" }], "inferred", "a"));
    assert.deepEqual((await asUser(tx => listL1Memory(tx, scope))).role, {});
    const restored = await mutateL1Memory(pool, scope, { key: "layout", value: "243", expectedVersion: 3 });
    assert.equal(restored.version, 4);
    await pool.query("UPDATE app.policy_consent SET revoked_at=now() WHERE user_id=$1", [user]);
    await assert.rejects(asUser(tx => listThreads(tx, scope, 1)), { status: 403 });
    await assert.rejects(importConversation(pool, scope, { ...entry, id: "revoked" }), { status: 403 });
    await assert.rejects(mutateL1Memory(pool, scope, { id: layout.id, value: null }), { status: 403 });
  } finally {
    await pool.query("DELETE FROM app.agent_run WHERE id=$1 AND user_id=$2", [runId, user]);
    await pool.query('DELETE FROM public."user" WHERE id=$1', [user]);
    await pool.end();
  }
});
