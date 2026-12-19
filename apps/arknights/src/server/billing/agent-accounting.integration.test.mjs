import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { register, registerHooks } from "node:module";
import test from "node:test";
import process from "node:process";
import { URL, URLSearchParams } from "node:url";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(specifier, context, next) { return specifier === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(specifier, context); } });
const url = process.env.AUTH_INTEGRATION_DATABASE_URL;
if (!url || !new URL(url).pathname.endsWith("_test")) throw new Error("Isolated *_test database required");
process.env.DATABASE_URL = url;
process.env.WORKSPACE_ACTIVE_KEY_VERSION = "integration";
process.env.WORKSPACE_MASTER_KEYS = JSON.stringify({ integration: randomUUID().replaceAll("-", "") });
const { getDatabasePool } = await import("@riic/platform-server/db");
const accounting = await import("./agent-accounting.ts");
const admin = await import("./admin.ts");
const { defaultRatePolicy } = await import("./rate-policy.ts");
const { getWallet, listUsage, listLedger } = await import("./service.ts");

test("durable reservations, settlement, refunds and policy concurrency", async t => {
  const originalEnv = { ...process.env };
  process.env.AGENT_GATEWAY_MODELS = "deepseek,glm";
  process.env.AGENT_LLM_DEEPSEEK_MODEL = "deepseek-v4.1-flash";
  process.env.AGENT_LLM_GLM_MODEL = "glm-5.3-flash";
  process.env.AGENT_LLM_DEEPSEEK_OFFICIAL_MODEL = "deepseek-flash";
  process.env.AGENT_GATEWAY_OFFICIAL_FALLBACK_ENABLED = "0";
  const pool = getDatabasePool(); const userId = `agent-test-${randomUUID()}`; const actor = `agent-admin-${randomUUID()}`;
  try {
    for (const id of [userId,actor]) await pool.query('INSERT INTO public."user" (id,name,email,role) VALUES ($1,$1,$2,$3)',[id,`${id}@example.test`,id===actor?"admin":"user"]);
    await pool.query("INSERT INTO app.billing_wallet (user_id,paid_points) VALUES ($1,50)",[userId]);
    const originalRates = (await pool.query("SELECT * FROM app.agent_policy_version WHERE kind='rates' ORDER BY version")).rows;
    const initial = await admin.getAgentPolicies();
    assert.equal(initial.initialRates.markup, "");
    assert.deepEqual((await pool.query("SELECT * FROM app.agent_policy_version WHERE kind='rates' ORDER BY version")).rows, originalRates, "opening the editor never creates or changes a rate version");
    const previousActive = originalRates.find(row => row.status === "active");
    if (!previousActive) await assert.rejects(accounting.activeAgentPolicies(), error => error instanceof accounting.AgentAccountingError && error.code === "policy_unavailable");
    await assert.rejects(admin.changeAgentPolicy(actor, { kind: "rates", action: "draft", payload: initial.initialRates, expectedActive: previousActive?.id ?? null, reason: "missing multiplier" }));
    const bootstrap = await admin.changeAgentPolicy(actor, { kind: "rates", action: "draft", payload: defaultRatePolicy("1.2"), expectedActive: previousActive?.id ?? null, reason: "explicit test rates" });
    if (!previousActive) await assert.rejects(accounting.activeAgentPolicies(), error => error instanceof accounting.AgentAccountingError && error.code === "policy_unavailable");
    await admin.changeAgentPolicy(actor, { kind: "rates", action: "publish", id: bootstrap.id, expectedActive: previousActive?.id ?? null, reason: "publish explicit test rates" });
    const policies = await accounting.activeAgentPolicies();
    assert.equal(policies.rates.id, bootstrap.id);
    const publishedPayload = (await pool.query("SELECT payload FROM app.agent_policy_version WHERE id=$1", [bootstrap.id])).rows[0].payload;
    await admin.getAgentPolicies(); await accounting.activeAgentPolicies();
    assert.deepEqual((await pool.query("SELECT payload FROM app.agent_policy_version WHERE id=$1", [bootstrap.id])).rows[0].payload, publishedPayload, "runtime and editor reads preserve published rates");
    // Keep the fixture deterministic across wall-clock peak/off-peak boundaries.
    delete policies.rates.policy.models[0].peak;
    delete policies.rates.policy.models[2].peak;
    const begin = (key=randomUUID()) => accounting.beginAgentRun({userId,conversationId:`test-${key}`,idempotencyKey:key,requestHash:"test-hash",rates:policies.rates,filterVersion:policies.filter.id});
    const settleDelivered = async id => { await accounting.markRunDelivered(id); await accounting.settleAgentRun(id,"completed"); };
    const key=randomUUID(); const duplicates=await Promise.allSettled([begin(key),begin(key),begin(key)]);
    assert.equal(duplicates.filter(r=>r.status==="fulfilled").length,1);
    const run=duplicates.find(r=>r.status==="fulfilled").value;
    const call=await accounting.beginModelCall(run,0,2000,2048);
    assert.ok((await getWallet(userId)).reservedPoints > 0 && (await getWallet(userId)).reservedPoints < 1);
    // Calls already running during rollout may still have nullable legacy details.
    await pool.query("UPDATE app.agent_model_call SET details=NULL WHERE id=$1",[call.id]);
    const callUsage={id:call.id,provider:"riic-deepseek",model:"deepseek-v4.1-flash",usage:{inputTokens:1000,cachedInputTokens:100,outputTokens:100}};
    await Promise.all([accounting.finishModelCall(callUsage),accounting.finishModelCall(callUsage)]);
    assert.deepEqual((await pool.query("SELECT details FROM app.agent_model_call WHERE id=$1",[call.id])).rows[0].details,{reason:null});
    const firstTool=await accounting.beginToolCharge(run,"tool-id","solve_schedule");
    await assert.rejects(accounting.beginToolCharge(run,"tool-id","solve_schedule"));
    await accounting.finishToolCharge(firstTool,true);await accounting.finishToolCharge(firstTool,true);
    await Promise.all([accounting.settleAgentRun(run,"completed"),accounting.settleAgentRun(run,"completed")]);
    assert.equal((await getWallet(userId)).paidPoints,48.9844);
    assert.equal((await getWallet(userId)).reservedPoints,0);
    const ledger=(await pool.query("SELECT * FROM app.billing_ledger WHERE reference_id=$1 AND kind='agent_settlement'",[run])).rows;
    assert.equal(ledger.length,1);assert.equal(Number(ledger[0].points_delta),-1.0156);
    assert.equal(ledger[0].metadata.tokenPoints,0.0156);
    assert.equal(ledger[0].metadata.toolPoints,1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.agent_usage WHERE id=$1",[run])).rows[0].n,1);
    const supplementalRun = await begin();
    const supplementalCall = await accounting.beginModelCall(supplementalRun, 0, 2000, 2048);
    await accounting.finishModelCall({ id: supplementalCall.id, provider: "riic-deepseek-official", model: "deepseek-flash",
      usage: { inputTokens: 1000, cachedInputTokens: 100, outputTokens: 100 } });
    await settleDelivered(supplementalRun);
    const supplementalDetail = await admin.billingRunDetail(supplementalRun);
    assert.equal(supplementalDetail.calls[0].status, "measured");
    assert.equal(supplementalDetail.calls[0].provider, "riic-deepseek-official");
    assert.equal(Number(supplementalDetail.calls[0].upstream_rmb), 0.001302);
    assert.equal(Number(supplementalDetail.calls[0].charged_rmb), 0.0015624);
    assert.equal(supplementalDetail.run.charged_points, 0.0156);
    assert.equal((await getWallet(userId)).reservedPoints, 0);
    const refund={userId,action:"refund",referenceId:ledger[0].id,points:0.0156,reason:"integration refund",idempotencyKey:randomUUID()};
    await Promise.all([admin.adjustBilling(actor,refund),admin.adjustBilling(actor,refund)]);
    assert.equal((await getWallet(userId)).paidPoints,48.9844);
    await admin.adjustBilling(actor,{...refund,idempotencyKey:randomUUID(),points:1});
    assert.equal((await getWallet(userId)).paidPoints,49.9844);
    await assert.rejects(admin.adjustBilling(actor,{...refund,idempotencyKey:randomUUID(),points:0.0001}));
    await assert.rejects(admin.adjustBilling(actor,{...refund,idempotencyKey:randomUUID(),points:0.00001}));
    await assert.rejects(admin.adjustBilling(actor,{...refund,points:1}));

    // Two simultaneous calls compete for a fractional balance; only one can reserve it.
    await pool.query("UPDATE app.billing_wallet SET paid_points=0.2 WHERE user_id=$1",[userId]);
    const r1=await begin();const r2=await begin();
    const competing=await Promise.allSettled([accounting.beginModelCall(r1,0,0,100),accounting.beginModelCall(r2,0,0,100)]);
    assert.equal(competing.filter(r=>r.status==="fulfilled").length,1);
    await Promise.all([accounting.settleAgentRun(r1,"failed"),accounting.settleAgentRun(r2,"failed")]);
    assert.equal((await getWallet(userId)).paidPoints,0.2); assert.equal((await getWallet(userId)).reservedPoints,0);
    assert.ok((await pool.query("SELECT id FROM app.billing_review WHERE run_id=any($1::text[])",[[r1,r2]])).rowCount>0);

    // Failed tools cost nothing. Unknown usage never becomes a fabricated zero-token record.
    await pool.query("UPDATE app.billing_wallet SET paid_points=1 WHERE user_id=$1",[userId]);
    const failed=await begin(); const failedTool=await accounting.beginToolCharge(failed,"failed-tool","solve_schedule");
    await accounting.finishToolCharge(failedTool,false); await accounting.settleAgentRun(failed,"completed");
    assert.equal((await getWallet(userId)).paidPoints,1);

    // A solver finishing after cancellation must not mutate the settled run or charge its owner.
    const cancelled=await begin(); const lateTool=await accounting.beginToolCharge(cancelled,"late-solve","solve_schedule");
    await accounting.settleAgentRun(cancelled,"cancelled"); await accounting.finishToolCharge(lateTool,true);
    const late=(await pool.query("SELECT r.delivered,r.tool_points,r.charged_points,t.status FROM app.agent_run r JOIN app.agent_tool_charge t ON t.run_id=r.id WHERE t.id=$1",[lateTool])).rows[0];
    assert.equal(late.delivered,false); assert.equal(Number(late.tool_points),0); assert.equal(Number(late.charged_points),0); assert.equal(late.status,"failed");
    assert.equal((await getWallet(userId)).reservedPoints,0);

    // A monthly reservation expiring during a run is released as expired, not spendable.
    const expiry=new Date(Date.now()+60_000);
    await pool.query("UPDATE app.billing_wallet SET paid_points=20,monthly_points=10,monthly_expires_at=$2 WHERE user_id=$1",[userId,expiry]);
    const monthly=await begin(); const monthlyCall=await accounting.beginModelCall(monthly,0,120_000,2048);
    const reserved=(await getWallet(userId)).reservedPoints;assert.ok(reserved>1);
    await pool.query("UPDATE app.billing_wallet SET monthly_expires_at=now()-interval '1 second' WHERE user_id=$1",[userId]);
    await pool.query("UPDATE app.agent_run SET monthly_expires_at=now()-interval '1 second' WHERE id=$1",[monthly]);
    await getWallet(userId);
    assert.equal(Number((await pool.query("SELECT monthly_points FROM app.billing_wallet WHERE user_id=$1",[userId])).rows[0].monthly_points),reserved);
    await accounting.finishModelCall({...callUsage,id:monthlyCall.id});
    await settleDelivered(monthly);
    assert.equal((await getWallet(userId)).monthlyPoints,0); assert.equal((await getWallet(userId)).paidPoints,20);
    assert.equal(Number((await pool.query("SELECT monthly_points FROM app.billing_wallet WHERE user_id=$1",[userId])).rows[0].monthly_points),0);
    const monthlyLedger=(await pool.query("SELECT id FROM app.billing_ledger WHERE reference_id=$1 AND kind='agent_settlement'",[monthly])).rows[0];
    const expired=await admin.adjustBilling(actor,{...refund,referenceId:monthlyLedger.id,points:0.0156,idempotencyKey:randomUUID()});
    assert.equal(expired.expiredPoints,0.0156);assert.equal((await getWallet(userId)).paidPoints,20);

    const stale=await begin();await accounting.beginModelCall(stale,0,0,100);
    await pool.query("UPDATE app.agent_run SET created_at=now()-interval '20 minutes' WHERE id=$1",[stale]);
    assert.ok(await accounting.recoverAgentRuns());assert.equal((await getWallet(userId)).reservedPoints,0);

    const frozenRun = await begin();
    const draft=await admin.changeAgentPolicy(actor,{kind:"rates",action:"draft",payload:{...policies.rates.policy,markup:"1.75"},expectedActive:policies.rates.id,reason:"test draft"});
    const publications=await Promise.allSettled([1,2].map(()=>admin.changeAgentPolicy(actor,{kind:"rates",action:"publish",id:draft.id,expectedActive:policies.rates.id,reason:"test publish"})));
    assert.equal(publications.filter(r=>r.status==="fulfilled").length,1);
    const supplementalEnabled = process.env.AGENT_GATEWAY_OFFICIAL_FALLBACK_ENABLED;
    try {
      process.env.AGENT_GATEWAY_OFFICIAL_FALLBACK_ENABLED = "1";
      const legacyPolicy = { ...policies.rates.policy, models: policies.rates.policy.models.slice(0, 2) };
      const activeId = publications.find(result => result.status === "fulfilled").value.id;
      const legacyDraft = await admin.changeAgentPolicy(actor, { kind: "rates", action: "draft", payload: legacyPolicy, expectedActive: activeId, reason: "legacy fixture" });
      await assert.rejects(admin.changeAgentPolicy(actor, { kind: "rates", action: "publish", id: legacyDraft.id, expectedActive: activeId, reason: "must retain supplemental model" }), /未完整配置/);
      await assert.rejects(admin.changeAgentPolicy(actor, { kind: "rates", action: "rollback", id: legacyDraft.id, expectedActive: activeId, reason: "must retain supplemental model" }), /未完整配置/);
      assert.equal((await accounting.activeAgentPolicies()).rates.id, activeId);
    } finally {
      if (supplementalEnabled === undefined) delete process.env.AGENT_GATEWAY_OFFICIAL_FALLBACK_ENABLED;
      else process.env.AGENT_GATEWAY_OFFICIAL_FALLBACK_ENABLED = supplementalEnabled;
    }
    const frozenCall = await accounting.beginModelCall(frozenRun, 0, 2000, 2048);
    await accounting.finishModelCall({ ...callUsage, id: frozenCall.id });
    await settleDelivered(frozenRun);
    assert.equal((await admin.billingRunDetail(frozenRun)).run.charged_points, 0.0156);
    const updatedRates = (await accounting.activeAgentPolicies()).rates;
    assert.equal(updatedRates.policy.markup, "1.75");
    const updatedRun = await accounting.beginAgentRun({ userId, conversationId: `test-${randomUUID()}`, idempotencyKey: randomUUID(), requestHash: "updated-rate-test", rates: updatedRates, filterVersion: policies.filter.id });
    const updatedCall = await accounting.beginModelCall(updatedRun, 0, 2000, 2048);
    await accounting.finishModelCall({ ...callUsage, id: updatedCall.id });
    await settleDelivered(updatedRun);
    assert.equal((await admin.billingRunDetail(updatedRun)).run.charged_points, 0.0228);
    assert.equal((await pool.query("SELECT rate_version FROM app.agent_run WHERE id=$1",[run])).rows[0].rate_version,policies.rates.id);
    assert.equal((await admin.billingRunDetail(run)).run.policy.markup, "1.2");
    assert.equal(Number((await pool.query("SELECT points_delta FROM app.billing_ledger WHERE id=$1", [ledger[0].id])).rows[0].points_delta), -1.0156);
    assert.ok((await admin.billingRunDetail(run)).calls.length===1);
    assert.ok((await admin.listBilling("wallets",new URLSearchParams({q:userId}))).total===1);
    assert.ok((await admin.billingOverview(new Date(Date.now()-86400_000),new Date())).runs>0);

    // Exercise the real AI SDK + gateway middleware, including a tool step and a split blocked word.
    const { streamText, tool, stepCountIs } = await import("ai");
    const { z } = await import("zod");
    const { createGatewayRun } = await import("../agent/gateway-runtime.ts");
    const { createGatewayAnswerStream } = await import("../agent/gateway-answer-stream.ts");
    const { AGENT_MAX_OUTPUT_TOKENS } = await import("../agent/execution-limits.ts");
    const { budgetPoints, tokenPoints } = await import("./rate-policy.ts");
    const { sumPoints } = await import("./points.ts");
    const { modelCallBudget } = await import("../agent/model-budget.ts");
    const { withAgentAnswerBoundary } = await import("../agent/answer-boundary.ts");
    const { compileFilterPolicy } = await import("../agent/filter-policy.ts");
    const { defaultModelPolicy } = await import("../agent/model-policy.ts");
    const selection={...defaultModelPolicy().models.find(row=>row.id==="deepseek"),provider:"riic-deepseek",model:"deepseek-v4.1-flash",vision:false,protocol:"chat",policyVersion:"models:test"};
    let step=0; let route; let corruptAnswer=false; let returnedModel=selection.model; const gatewayRows=[]; const routeBase=Date.now();
    const continuationRequests=[]; let continuationMode=false; let emptyMode=false;
    const budgetedRequests=[]; let budgetedResponse;
    const sdkKey=randomUUID();const sdkSession=accounting.agentSessionId(userId,`test-${sdkKey}`);
    const policyDir=await mkdtemp(path.join(tmpdir(),"riic-gateway-test-"));
    const gateway=createServer(async(req,res)=>{
      if(req.url.startsWith("/v1/magpie/usage/requests")){res.setHeader("Content-Type","application/json");res.end(JSON.stringify({rows:gatewayRows,total:gatewayRows.length}));return;}
      if(req.url.startsWith("/v1/magpie/route")){res.setHeader("Content-Type","application/json");res.end(JSON.stringify({route}));return;}
      let raw="";for await(const c of req)raw+=c;const request=JSON.parse(raw);
      assert.equal(request.model,`${selection.provider}/${selection.model}`);
      if (budgetedResponse) {
        budgetedRequests.push(request);
        const output = budgetedResponse.output;
        res.writeHead(200,{"Content-Type":"text/event-stream"});
        const chunk = { id: `budgeted-${budgetedRequests.length}`, model: `${selection.provider}/${selection.model}`, created: 1, object: "chat.completion.chunk" };
        res.write(`data: ${JSON.stringify({...chunk,choices:[{index:0,delta:{content:"Measured answer."},finish_reason:null}]})}\n\n`);
        res.write(`data: ${JSON.stringify({...chunk,choices:[{index:0,delta:{},finish_reason:"length"}],
          ...(output === undefined ? {} : {usage:{prompt_tokens:10,completion_tokens:output,total_tokens:10+output,prompt_tokens_details:{cached_tokens:3}}})})}\n\n`);
        res.end("data: [DONE]\n\n"); return;
      }
      assert.equal(request.max_tokens,continuationMode ? 20_480 : 2048);
      if (continuationMode) continuationRequests.push(request);
      assert.equal(req.headers["x-magpie-response-model"],"member");
      step++;route={id:routeBase+step,time:new Date().toISOString(),model:`${selection.provider}/${returnedModel}`,tries:[{model:`${selection.provider}/${returnedModel}`,status:200,done:true}]};
      gatewayRows.push({t:route.time,route_id:route.id,session:sdkSession,provider:selection.provider,model:returnedModel,response_id:`sdk-${sdkKey}-${step}`,in:5,out:2,cache_read:3,cache_write:2,status:200,priced:false});
      res.writeHead(200,{"Content-Type":"text/event-stream","X-Magpie-Provider":selection.provider,"X-Magpie-Model":`${selection.provider}/${returnedModel}`});
      const chunk=c=>res.write(`data: ${JSON.stringify({id:`sdk-${sdkKey}-${step}`,model:`${selection.provider}/${returnedModel}`,created:1,object:"chat.completion.chunk",...c})}\n\n`);
      if (continuationMode) {
        const part=continuationRequests.length;
        const delta=emptyMode ? {content:"<think>private</think>"} : part===1 ? {tool_calls:[{index:0,id:"continued-tool",type:"function",function:{name:"solve",arguments:'{"ok":true}'}}]} : {content:part===2 ? "Plan A works. Plan B: (" : "verified)."};
        chunk({choices:[{index:0,delta,finish_reason:null}]});
        const generated=part===2 ? 3000 : 11;
        chunk({choices:[{index:0,delta:{},finish_reason:part===1 ? "tool_calls" : part===2 ? "length" : "stop"}],usage:{prompt_tokens:10,completion_tokens:generated,total_tokens:10+generated,prompt_tokens_details:{cached_tokens:3,cache_write_tokens:2}}});
        res.end("data: [DONE]\n\n"); return;
      }
      if(step===1)chunk({choices:[{index:0,delta:{tool_calls:[{index:0,id:"sdk-tool",type:"function",function:{name:"solve",arguments:'{"ok":true}'}}]},finish_reason:null}]});
      else for(const content of corruptAnswer ? ["[[sys", "tem]] internal"] : ["safe RIIC_FILTER_","BLOCK_TEST safe"])chunk({choices:[{index:0,delta:{content},finish_reason:null}]});
      chunk({choices:[{index:0,delta:{},finish_reason:step===1?"tool_calls":"stop"}],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12,prompt_tokens_details:{cached_tokens:3,cache_write_tokens:2}}});res.end("data: [DONE]\n\n");
    });
    await new Promise(resolve=>gateway.listen(0,"127.0.0.1",resolve));
    process.env.AGENT_GATEWAY_URL=`http://127.0.0.1:${gateway.address().port}/v1`;process.env.AGENT_GATEWAY_KEY="test-only";
    try {
      const sdkRun=await begin(sdkKey);
      const runtime=createGatewayRun({runId:sdkRun,sessionId:sdkSession,requestId:sdkRun,userId,filterVersion:policies.filter.id,filter:compileFilterPolicy(policies.filter.policy),selection});
      const result=streamText({model:withAgentAnswerBoundary(runtime.model,runtime.deliver),maxRetries:0,maxOutputTokens:2048,messages:[{role:"user",content:"test tool then answer"}],stopWhen:stepCountIs(3),tools:{solve:tool({inputSchema:z.object({ok:z.boolean()}),execute:async(_,options)=>{const id=await accounting.beginToolCharge(sdkRun,options.toolCallId,"solve_schedule");await accounting.finishToolCharge(id,true);return {ok:true};}})},onFinish:()=>runtime.finalize("completed")});
      assert.equal(await result.text,"safe *** safe");
      await runtime.finalize("completed");
      const sdkDetail=await admin.billingRunDetail(sdkRun);assert.equal(sdkDetail.calls.length,2);assert.equal(sdkDetail.run.charged_points,1.0004);assert.ok(sdkDetail.calls.every(c=>c.status==="measured"&&c.input_tokens===10&&c.cached_input_tokens===3&&c.cache_write_tokens===2));
      assert.equal((await pool.query("SELECT cache_write_tokens FROM app.agent_usage WHERE id=$1",[sdkRun])).rows[0].cache_write_tokens,4);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.agent_filter_event WHERE request_id=$1",[sdkRun])).rows[0].n,1);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.agent_gateway_usage WHERE call_id=any($1::text[])",[sdkDetail.calls.map(c=>c.id)])).rows[0].n,2);
      process.env.AGENT_GATEWAY_POLICY_DIR=policyDir;
      const {maintainAgentGateway,gatewayUsageIdentity}=await import("../agent/gateway-maintenance.ts");
      assert.equal((await maintainAgentGateway()).imported,2);assert.equal((await maintainAgentGateway()).imported,0);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.agent_gateway_usage WHERE call_id=any($1::text[])",[sdkDetail.calls.map(c=>c.id)])).rows[0].n,4);
      assert.equal((await pool.query("SELECT status FROM app.agent_gateway_status WHERE id='gateway'")).rows[0].status,"healthy");
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.billing_review WHERE run_id=$1 AND kind='gateway_usage_mismatch'",[sdkRun])).rows[0].n,0);
      const importedId=gatewayUsageIdentity(gatewayRows[0]);
      const imported=(await pool.query("SELECT details FROM app.agent_gateway_usage WHERE id=$1",[importedId])).rows[0].details;
      assert.equal(imported.inputTokens,10);assert.equal(imported.cacheWriteTokens,2);
      // Upgrade old telemetry without rewriting the settled call's historical measurement or price.
      const historicalCall=sdkDetail.calls[0];
      await pool.query("UPDATE app.agent_model_call SET cache_write_tokens=NULL WHERE id=$1",[historicalCall.id]);
      await pool.query("UPDATE app.agent_usage SET cache_write_tokens=NULL WHERE id=$1",[sdkRun]);
      await pool.query("UPDATE app.agent_gateway_usage SET details=(details-'cacheWriteTokens') || '{\"inputTokens\":8}'::jsonb WHERE id=$1",[importedId]);
      assert.equal((await maintainAgentGateway()).imported,1);assert.equal((await maintainAgentGateway()).imported,0);
      const restored=(await pool.query("SELECT details FROM app.agent_gateway_usage WHERE id=$1",[importedId])).rows[0].details;
      assert.equal(restored.inputTokens,10);assert.equal(restored.cacheWriteTokens,2);
      const untouched=(await pool.query("SELECT cache_write_tokens,upstream_rmb,charged_rmb FROM app.agent_model_call WHERE id=$1",[historicalCall.id])).rows[0];
      assert.equal(untouched.cache_write_tokens,null);
      assert.equal(untouched.upstream_rmb,historicalCall.upstream_rmb);assert.equal(untouched.charged_rmb,historicalCall.charged_rmb);
      assert.equal((await pool.query("SELECT cache_write_tokens FROM app.agent_usage WHERE id=$1",[sdkRun])).rows[0].cache_write_tokens,null);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.billing_review WHERE run_id=$1 AND kind='gateway_usage_mismatch'",[sdkRun])).rows[0].n,0);
      corruptAnswer=true;
      const blockedRun=await begin();
      const blockedRuntime=createGatewayRun({runId:blockedRun,sessionId:sdkSession,requestId:blockedRun,userId,filterVersion:policies.filter.id,filter:compileFilterPolicy(policies.filter.policy),selection});
      const blockedResult=streamText({model:withAgentAnswerBoundary(blockedRuntime.model,blockedRuntime.deliver),maxRetries:0,maxOutputTokens:2048,prompt:"format guard",onError:()=>blockedRuntime.finalize("failed"),onFinish:()=>blockedRuntime.finalize("completed")});
      const blockedChunks=await Array.fromAsync(blockedResult.toUIMessageStream({onError:()=>"format error"}));
      await blockedRuntime.finalize("failed");
      assert.equal(blockedChunks.filter(part=>part.type==="text-delta").length,0);
      const blockedDetail=await admin.billingRunDetail(blockedRun);
      assert.equal(blockedDetail.run.charged_points,0);
      assert.equal(blockedDetail.calls[0].status,"measured");
      assert.equal((await getWallet(userId)).reservedPoints,0);

      // The gateway cannot silently replace the user's selection with an unknown model.
      corruptAnswer=false;returnedModel="unpriced-test-model";
      const unknownRun=await begin();
      const unknownRuntime=createGatewayRun({runId:unknownRun,sessionId:sdkSession,requestId:unknownRun,userId,filterVersion:policies.filter.id,filter:compileFilterPolicy(policies.filter.policy),selection});
      const unknownResult=streamText({model:withAgentAnswerBoundary(unknownRuntime.model,unknownRuntime.deliver),maxRetries:0,maxOutputTokens:2048,prompt:"unknown model",onError:()=>unknownRuntime.finalize("failed"),onFinish:()=>unknownRuntime.finalize("completed")});
      const unknownChunks=[];
      await assert.rejects(async()=>{
        for await(const chunk of unknownResult.toUIMessageStream({onError:()=>"model error"}))unknownChunks.push(chunk);
      },/本次回复中断/);
      await unknownRuntime.finalize("failed");
      assert.equal(unknownChunks.filter(part=>part.type==="text-delta").length,0);
      const unknownDetail=await admin.billingRunDetail(unknownRun);
      assert.equal(unknownDetail.calls[0].provider,null);
      assert.equal(unknownDetail.calls[0].model,null);
      for(const field of ["input_tokens","output_tokens","cached_input_tokens","cache_write_tokens","upstream_rmb","charged_rmb"]){
        assert.equal(unknownDetail.calls[0][field],null,`Unverified identity must not record ${field}`);
      }
      assert.equal(unknownDetail.calls[0].details.reason,"identity_failed");
      assert.equal(unknownDetail.run.charged_points,0);
      assert.equal(unknownDetail.run.settlement,"needs_review");
      assert.equal((await getWallet(userId)).reservedPoints,0);

      continuationMode=true; returnedModel=selection.model;
      const continuedRun=await begin(); let solverRuns=0; let toolCharge; let shippedTool;
      const continued=createGatewayRun({runId:continuedRun,sessionId:sdkSession,requestId:continuedRun,userId,filterVersion:policies.filter.id,filter:compileFilterPolicy(policies.filter.policy),selection});
      const continuedChunks=await Array.fromAsync(createGatewayAnswerStream({signal:new globalThis.AbortController().signal,model:continued.model,
        deliver:async toolId=>{ if (toolId) { shippedTool=toolId; await accounting.finishToolCharge(toolCharge,true); } else await continued.deliver(); },
        system:"Explain both plans.",messages:[{role:"user",content:"Compare A and B."}],replyModel:continued.replyModel,finalize:continued.finalize,enterContinuation:continued.enterContinuation,
        tools:{solve:tool({inputSchema:z.object({ok:z.boolean()}),execute:async(_,options)=>{
          solverRuns++; toolCharge=await accounting.beginToolCharge(continuedRun,options.toolCallId,"solve_schedule");
          return {verifiedPlan:"only-compute-once"};
        }})}}));
      assert.equal(solverRuns,1);
      assert.equal(shippedTool,"continued-tool");
      assert.equal(continuationRequests.length,3);
      assert.equal(continuationRequests[2].tools,undefined);
      assert.ok(continuationRequests[2].messages.some(message=>message.role==="tool" && message.content.includes("only-compute-once")));
      assert.ok(continuationRequests[2].messages.some(message=>message.role==="assistant" && message.content?.includes("Plan B: (")));
      assert.equal(continuedChunks.filter(part=>part.type==="text-delta").map(part=>part.delta).join(""),"Plan A works. Plan B: (verified).");
      assert.equal(continuedChunks.filter(part=>part.type==="text-start").length,1);
      assert.deepEqual(continuedChunks.filter(part=>part.type==="finish").map(part=>part.finishReason),["stop"]);
      const detail=await admin.billingRunDetail(continuedRun);
      assert.equal(detail.run.state,"completed");
      assert.equal(detail.run.settlement,"settled");
      assert.deepEqual(detail.calls.map(call=>call.output_tokens),[11,3000,11]);
      assert.ok(detail.calls.every(call=>call.status==="measured"&&call.details.budget.maxOutputTokens===AGENT_MAX_OUTPUT_TOKENS));
      assert.equal(detail.calls[2].details.continuationLimitPoints,
        sumPoints(tokenPoints(policies.rates.policy, detail.calls.slice(0, 2).map(call => String(call.charged_rmb))), 1, Number(detail.calls[2].budget_points)));
      const due=tokenPoints(policies.rates.policy,detail.calls.map(call=>String(call.charged_rmb)));
      assert.equal(detail.run.charged_points,Number((due+1).toFixed(4)));
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.billing_ledger WHERE kind='agent_settlement' AND reference_id=$1",[continuedRun])).rows[0].n,1);
      assert.equal((await getWallet(userId)).reservedPoints,0);

      emptyMode=true;
      const emptyRun=await begin(); const beforeEmpty=await getWallet(userId);
      const empty=createGatewayRun({runId:emptyRun,sessionId:sdkSession,requestId:emptyRun,userId,filterVersion:policies.filter.id,filter:compileFilterPolicy(policies.filter.policy),selection});
      const emptyChunks=await Array.fromAsync(createGatewayAnswerStream({signal:new globalThis.AbortController().signal,model:empty.model,deliver:empty.deliver,
        system:"Answer the question.",messages:[{role:"user",content:"Question"}],tools:{},replyModel:empty.replyModel,finalize:empty.finalize,
        outputFilter:{policy:compileFilterPolicy(policies.filter.policy),record:async()=>{}}}));
      assert.equal(emptyChunks.some(c=>c.type==="text-delta" || c.type==="finish"),false);
      assert.ok(emptyChunks.some(c=>c.type==="message-metadata" && c.messageMetadata.answerStatus==="incomplete"));
      const emptyDetail=await admin.billingRunDetail(emptyRun);
      assert.equal(emptyDetail.run.state,"failed"); assert.equal(emptyDetail.run.charged_points,0);
      assert.equal(emptyDetail.calls.length,1); assert.ok(Number(emptyDetail.calls[0].upstream_rmb)>0);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.billing_ledger WHERE kind='agent_settlement' AND reference_id=$1",[emptyRun])).rows[0].n,0);
      assert.equal((await getWallet(userId)).paidPoints,beforeEmpty.paidPoints); assert.equal((await getWallet(userId)).reservedPoints,0);

      const runBudgeted = async () => {
        const id = await begin();
        const runtime = createGatewayRun({runId:id,sessionId:sdkSession,requestId:id,userId,filterVersion:policies.filter.id,filter:compileFilterPolicy(policies.filter.policy),selection});
        return { id, runtime };
      };
      const params = size => ({ prompt: [{role:"user",content:[{type:"text",text:"a".repeat(size)}]}], maxOutputTokens:1000 });
      const sendBudgeted = async (runtime, size, output) => {
        budgetedResponse = { output };
        const { stream } = await runtime.model.doStream(params(size));
        await Array.fromAsync(stream);
      };
      const policy = policies.rates.policy;
      const capped = await runBudgeted();
      await sendBudgeted(capped.runtime, 15_000, 10);
      const oldHold = (await getWallet(userId)).reservedPoints;
      capped.runtime.enterContinuation();
      capped.runtime.enterContinuation();
      await sendBudgeted(capped.runtime, 200, 200);
      capped.runtime.enterContinuation();
      await sendBudgeted(capped.runtime, 1_000, 20);

      const cappedDetail = await admin.billingRunDetail(capped.id);
      const [initial, first, reduced] = cappedDetail.calls;
      const limit = sumPoints(tokenPoints(policy, [String(initial.charged_rmb)]), Number(first.budget_points));
      const remaining = sumPoints(limit, -tokenPoints(policy, [initial, first].map(call => String(call.charged_rmb))));
      const sent = budgetedRequests[2].max_tokens;
      assert.deepEqual(budgetedRequests.slice(0, 2).map(request => request.max_tokens), [1000, 1000]);
      assert.equal(cappedDetail.calls.length, 3);
      assert.ok(cappedDetail.calls.every(call => call.status === "measured"));
      assert.equal(first.details.continuationLimitPoints, limit);
      assert.equal(reduced.details.continuationLimitPoints, undefined);
      assert.ok(oldHold > limit);
      assert.ok(sent >= 512 && sent < 1000);
      assert.deepEqual(reduced.details.budget, { ...modelCallBudget(selection, params(1000)), maxOutputTokens: sent });
      assert.ok(budgetPoints(policy, reduced.details.budget) <= remaining);
      assert.ok(budgetPoints(policy, { ...reduced.details.budget, maxOutputTokens: sent + 1 }) > remaining);

      const spent = tokenPoints(policy, cappedDetail.calls.map(call => String(call.charged_rmb)));
      const next = modelCallBudget(selection, params(1400));
      assert.ok(sumPoints(spent, budgetPoints(policy, { ...next, maxOutputTokens: 1 })) <= limit);
      const nextMinimum = budgetPoints(policy, { ...next, maxOutputTokens: 512 });
      assert.ok(sumPoints(spent, nextMinimum) > limit && sumPoints(spent, nextMinimum) < oldHold);
      await assert.rejects(sendBudgeted(capped.runtime, 1400, 1), { name: "AgentAccountingError", code: "continuation_budget" });
      assert.equal(budgetedRequests.length, 3, "budget rejection must not reach the SDK transport");
      assert.equal((await admin.billingRunDetail(capped.id)).calls.length, 3);
      assert.equal((await getWallet(userId)).reservedPoints, oldHold);
      await capped.runtime.deliver();
      await Promise.all([capped.runtime.finalize("failed"), capped.runtime.finalize("failed")]);
      assert.equal((await admin.billingRunDetail(capped.id)).run.charged_points, spent);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.billing_ledger WHERE kind='agent_settlement' AND reference_id=$1", [capped.id])).rows[0].n, 1);
      assert.equal((await getWallet(userId)).reservedPoints, 0);

      const missing = await runBudgeted();
      await sendBudgeted(missing.runtime, 200, 10);
      missing.runtime.enterContinuation();
      await sendBudgeted(missing.runtime, 200, undefined);
      await assert.rejects(sendBudgeted(missing.runtime, 200, 1), { name: "AgentAccountingError", code: "usage_pending" });
      assert.equal(budgetedRequests.length, 5, "unknown preceding usage must not open another upstream request");
      await missing.runtime.finalize("failed");
      assert.equal((await admin.billingRunDetail(missing.id)).run.settlement, "needs_review");
      assert.equal((await getWallet(userId)).reservedPoints, 0);

      // A wallet that covers the full prompt plus a short reply need not
      // reserve the default maximum output. Never discount the input or
      // borrow the other conversation's hold, even when a plan can resume.
      const chinese = { prompt: [{ role: "user", content: [{ type: "text", text: "请看看基建产量。".repeat(180) }] }],
        maxOutputTokens: AGENT_MAX_OUTPUT_TOKENS };
      const request = modelCallBudget(selection, chinese);
      const short = budgetPoints(policy, { ...request, maxOutputTokens: 512 });
      assert.ok(short < budgetPoints(policy, request));
      await pool.query("UPDATE app.billing_wallet SET paid_points=$2,monthly_points=1,monthly_expires_at=now()-interval '1 day' WHERE user_id=$1",
        [userId, short]);
      const limited = await runBudgeted();
      budgetedResponse = { output: 10 };
      await Array.fromAsync((await limited.runtime.model.doStream(chinese)).stream);
      const actual = budgetedRequests.at(-1).max_tokens;
      assert.ok(actual >= 512 && actual < AGENT_MAX_OUTPUT_TOKENS);
      assert.equal((await getWallet(userId)).reservedPoints, short);
      const record = (await admin.billingRunDetail(limited.id)).calls[0];
      assert.deepEqual(record.details.budget, { ...request, maxOutputTokens: actual });
      assert.ok(budgetPoints(policy, { ...request, maxOutputTokens: actual + 1 }) > short);
      const competingCall = await runBudgeted();
      const count = budgetedRequests.length;
      await assert.rejects(competingCall.runtime.model.doStream(chinese), { code: "insufficient_points" });
      assert.equal(budgetedRequests.length, count);
      await competingCall.runtime.finalize("failed");
      await limited.runtime.deliver();
      await limited.runtime.finalize("completed");
      const remainingWallet = await getWallet(userId);
      assert.equal(remainingWallet.reservedPoints, 0);
      assert.equal(remainingWallet.paidPoints, sumPoints(short, -tokenPoints(policy, [String(record.charged_rmb)])));
    } finally { await new Promise(resolve=>gateway.close(resolve)); if(path.dirname(policyDir)===path.resolve(tmpdir())&&path.basename(policyDir).startsWith("riic-gateway-test-"))await rm(policyDir,{recursive:true,force:true}); }
    // Direct providers and the gateway now settle the same run, including partial usage.
    await pool.query("UPDATE app.billing_wallet SET paid_points=2,monthly_points=0.1234,monthly_expires_at=now()+interval '1 day' WHERE user_id=$1",[userId]);
    const measuredRun = async usage => {
      const id = await begin();
      const modelCall = await accounting.beginModelCall(id, 0, 1000, 100);
      await accounting.finishModelCall({ ...callUsage, id: modelCall.id, usage });
      await accounting.markRunDelivered(id);
      return id;
    };
    const fractional = await measuredRun({ ...callUsage.usage, cacheWriteTokens: 200 });
    await Promise.all([accounting.settleAgentRun(fractional, "completed"), accounting.settleAgentRun(fractional, "completed")]);
    const wallet = await getWallet(userId);
    assert.equal(wallet.monthlyPoints, 0.1078);
    assert.equal(wallet.paidPoints, 2);
    const usageRow = (await listUsage(userId)).find(row => row.id === fractional);
    assert.equal(usageRow.points, 0.0156);
    assert.equal(usageRow.chargedCostRmbFen, 0.156);
    assert.equal(usageRow.cacheWriteTokens, 200);

    for (const [model, usage, status] of [[callUsage.model, undefined, "missing"], ["unknown-model", callUsage.usage, "unknown_model_or_usage"]]) {
      const id = await begin();
      const modelCall = await accounting.beginModelCall(id, 0, 1000, 100);
      await accounting.finishModelCall({ id: modelCall.id, provider: callUsage.provider, model, usage });
      await settleDelivered(id);
      const detail = await admin.billingRunDetail(id);
      assert.equal(detail.run.settlement, "needs_review");
      assert.equal(detail.calls[0].status, status);
      const row = (await listUsage(userId)).find(entry => entry.id === id);
      assert.equal(row.status, "completed_unsettled");
      assert.equal(row.cacheWriteTokens, null);
      assert.equal(row.upstreamCostRmbFen, null);
      assert.equal(row.metadata.rateVersion, policies.rates.id);
      assert.equal((await pool.query("SELECT id FROM app.billing_ledger WHERE reference_id=$1", [id])).rowCount, 0);
      assert.deepEqual(await getWallet(userId), wallet);
    }

    const failedRun = await begin();
    const solverCharge = await accounting.beginToolCharge(failedRun, "failed-solver", "solve_schedule");
    assert.equal((await getWallet(userId)).reservedPoints, 1);
    await Promise.all([accounting.finishToolCharge(solverCharge, false), accounting.finishToolCharge(solverCharge, false)]);
    await accounting.settleAgentRun(failedRun, "failed");
    assert.deepEqual(await getWallet(userId), wallet);

    const legacyPending = randomUUID();
    await pool.query(`INSERT INTO app.agent_usage (id,user_id,tool_name,status,idempotency_key,metadata)
      VALUES ($1,$2,'agent_chat','completed_unsettled',$1,$3)`,
    [legacyPending, userId, { settlement: { usageConfirmed: false, tokenPoints: null } }]);
    const pendingUsage = (await listUsage(userId)).find(row => row.id === legacyPending);
    assert.equal(pendingUsage.metadata.settlement.usageConfirmed, false);
    assert.equal(pendingUsage.tokenPoints, null);

    // Earlier releases debited up front. A refunded ledger entry must still reject admin refunds.
    const legacyUsage = randomUUID();
    await pool.query(`INSERT INTO app.billing_ledger
      (id,user_id,kind,points_delta,paid_points_after,monthly_points_after,reference_type,reference_id,idempotency_key,metadata)
      VALUES ($1,$3,'tool_charge',-1,1.1078,0,'agent_usage',$4,$1,$5),
             ($2,$3,'tool_refund',1,2,0.1078,'agent_usage',$4,$2,$5)`,
    [randomUUID(), randomUUID(), userId, legacyUsage, { paidPoints: 0.8922, monthlyPoints: 0.1078 }]);
    const debit = (await listLedger(userId)).find(row => row.referenceId === legacyUsage && row.kind === "tool_charge");
    await assert.rejects(admin.adjustBilling(actor, { ...refund, referenceId: debit.id, points: 1, idempotencyKey: randomUUID() }), /已自动退还/);
    assert.deepEqual(await getWallet(userId), wallet);

    for (let index = 0; index < 10; index++) {
      const id = await measuredRun({ inputTokens: 8, cachedInputTokens: 0, outputTokens: 0 });
      await accounting.settleAgentRun(id, "completed");
    }
    assert.equal((await getWallet(userId)).totalPoints, 2.1068);
    assert.equal((await getWallet(userId)).reservedPoints, 0);

    // Synthetic explicitly configured GPT rates must not change legacy snapshots.
    await pool.query("UPDATE app.billing_wallet SET paid_points=20,monthly_points=0 WHERE user_id=$1",[userId]);
    const selectedRates=globalThis.structuredClone(policies.rates);
    selectedRates.policy.models.push({provider:"riic-gpt",model:"gpt-6.1-sol",currency:"RMB",exchangeRate:"1",input:"5",cachedInput:"1",output:"15"});
    const modelSelection={id:"gpt-6.1-sol",provider:"riic-gpt",model:"gpt-6.1-sol"};
    const selectedKey=randomUUID();
    const selectedRun=await accounting.beginAgentRun({userId,conversationId:`test-${selectedKey}`,idempotencyKey:selectedKey,requestHash:"selected-model-hash",rates:selectedRates,filterVersion:policies.filter.id,modelSelection});
    const budget={provider:"riic-gpt",model:"gpt-6.1-sol",inputTokens:2000,maxOutputTokens:1000};
    const selectedCall=await accounting.beginModelCall(selectedRun,0,budget);
    assert.equal((await getWallet(userId)).reservedPoints,0.3);
    assert.deepEqual((await pool.query("SELECT model_selection FROM app.agent_run WHERE id=$1",[selectedRun])).rows[0].model_selection,modelSelection);
    const selectedUsage={id:selectedCall.id,provider:budget.provider,model:budget.model,usage:{inputTokens:1000,cachedInputTokens:100,outputTokens:100,reasoningTokens:60,imageTokens:400}};
    await Promise.all([accounting.finishModelCall(selectedUsage),accounting.finishModelCall(selectedUsage)]);
    await settleDelivered(selectedRun);
    const selectedDetail=await admin.billingRunDetail(selectedRun);
    assert.equal(selectedDetail.run.charged_points,0.0732);
    assert.deepEqual(selectedDetail.calls[0].details,{budget,reason:null,reasoningTokens:60,imageTokens:400});
    assert.equal((await getWallet(userId)).paidPoints,19.9268);
    assert.equal((await getWallet(userId)).reservedPoints,0);
    assert.equal((await pool.query("SELECT jsonb_array_length(policy->'models') AS models FROM app.agent_run WHERE id=$1",[run])).rows[0].models,policies.rates.policy.models.length);

    // Missing prices and a returned model outside the reservation fail closed.
    const unpriced=await begin();
    await assert.rejects(accounting.beginModelCall(unpriced,0,budget),/Unknown actual model rate/);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM app.agent_model_call WHERE run_id=$1",[unpriced])).rows[0].n,0);
    await accounting.settleAgentRun(unpriced,"failed");
    const mismatched=await begin();
    const mismatchedCall=await accounting.beginModelCall(mismatched,0,{provider:"riic-deepseek",model:"deepseek-v4.1-flash",inputTokens:1000,maxOutputTokens:100});
    await accounting.finishModelCall({id:mismatchedCall.id,provider:"riic-glm",model:"glm-5.3-flash",usage:{inputTokens:1000,cachedInputTokens:100,outputTokens:100}});
    await assert.rejects(accounting.beginModelCall(mismatched,1,0,100),error=>error.code==="usage_pending");
    await settleDelivered(mismatched);
    const mismatchedDetail=await admin.billingRunDetail(mismatched);
    assert.equal(mismatchedDetail.calls[0].status,"unknown_model_or_usage");
    assert.equal(mismatchedDetail.run.settlement,"needs_review");
    assert.equal(mismatchedDetail.run.charged_points,0);
    assert.equal((await getWallet(userId)).paidPoints,19.9268);
    assert.equal((await getWallet(userId)).reservedPoints,0);

    // Invalid upstream counters must become an auditable missing measurement,
    // never a failed integer write or a fabricated zero-token bill.
    for (const badUsage of [
      {inputTokens:NaN,cachedInputTokens:0,outputTokens:1},
      {inputTokens:100,cachedInputTokens:0,outputTokens:10,reportedTotalTokens:111},
      {inputTokens:100,cachedInputTokens:0,outputTokens:Infinity},
      {inputTokens:100,cachedInputTokens:0,outputTokens:2_147_483_648},
      {inputTokens:100,cachedInputTokens:101,outputTokens:1},
      {inputTokens:100,cachedInputTokens:0,outputTokens:1,reasoningTokens:2},
      {inputTokens:100,cachedInputTokens:40,cacheWriteTokens:61,outputTokens:1},
      {inputTokens:100,cachedInputTokens:0,cacheWriteTokens:-1,outputTokens:1},
      {inputTokens:100,cachedInputTokens:0,cacheWriteTokens:Infinity,outputTokens:1},
    ]) {
      const invalidRun=await begin();const invalidCall=await accounting.beginModelCall(invalidRun,0,1000,100);
      await accounting.finishModelCall({id:invalidCall.id,provider:"riic-deepseek",model:"deepseek-v4.1-flash",usage:badUsage});
      await settleDelivered(invalidRun);
      const invalidDetail=await admin.billingRunDetail(invalidRun);
      assert.equal(invalidDetail.calls[0].status,"unknown_model_or_usage");
      assert.equal(invalidDetail.calls[0].input_tokens,null);
      assert.equal(invalidDetail.calls[0].output_tokens,null);
      assert.equal(invalidDetail.calls[0].cached_input_tokens,null);
      assert.equal(invalidDetail.calls[0].cache_write_tokens,null);
      assert.equal(invalidDetail.calls[0].details.invalidUsage,true);
      assert.equal(invalidDetail.run.settlement,"needs_review");
      assert.equal(invalidDetail.run.charged_points,0);
      assert.equal((await getWallet(userId)).reservedPoints,0);
    }
    assert.equal((await getWallet(userId)).paidPoints,19.9268);

    // A verified request bound must stop subsequent calls when the supplier
    // reports more tokens; retain the actual evidence without charging estimates.
    for (const excessiveUsage of [
      {inputTokens:1001,cachedInputTokens:100,outputTokens:100},
      {inputTokens:1000,cachedInputTokens:100,outputTokens:101},
    ]) {
      const excessiveRun=await begin();
      const excessiveCall=await accounting.beginModelCall(excessiveRun,0,{provider:"riic-deepseek",model:"deepseek-v4.1-flash",inputTokens:1000,maxOutputTokens:100});
      await accounting.finishModelCall({id:excessiveCall.id,provider:"riic-deepseek",model:"deepseek-v4.1-flash",usage:excessiveUsage});
      await assert.rejects(accounting.beginModelCall(excessiveRun,1,1000,100),error=>error.code==="usage_pending");
      await settleDelivered(excessiveRun);
      const excessiveDetail=await admin.billingRunDetail(excessiveRun);
      assert.equal(excessiveDetail.calls[0].status,"unknown_model_or_usage");
      assert.equal(excessiveDetail.calls[0].details.budgetExceeded,true);
      assert.equal(excessiveDetail.calls[0].input_tokens,excessiveUsage.inputTokens);
      assert.equal(excessiveDetail.calls[0].output_tokens,excessiveUsage.outputTokens);
      assert.equal(excessiveDetail.calls[0].charged_rmb,null);
      assert.equal(excessiveDetail.run.charged_points,0);
      assert.equal(excessiveDetail.run.settlement,"needs_review");
      assert.equal((await getWallet(userId)).reservedPoints,0);
    }

    // Legacy individually valid int32 counts can overflow the run's int32
    // summary. Preserve step evidence, release reservations and request review.
    const freeRates=globalThis.structuredClone(policies.rates);
    for(const rate of freeRates.policy.models) {rate.input="0";rate.cachedInput="0";rate.output="0";delete rate.peak;}
    const overflowKey=randomUUID();
    const overflowRun=await accounting.beginAgentRun({userId,conversationId:`test-${overflowKey}`,idempotencyKey:overflowKey,requestHash:"legacy-overflow",rates:freeRates,filterVersion:policies.filter.id});
    const legacyCount=1_073_741_824;
    for(let step=0;step<2;step++) {
      const overflowCall=await accounting.beginModelCall(overflowRun,step,0,100);
      await accounting.finishModelCall({id:overflowCall.id,provider:"riic-deepseek",model:"deepseek-v4.1-flash",usage:{inputTokens:legacyCount,cachedInputTokens:legacyCount,outputTokens:legacyCount}});
    }
    assert.ok((await getWallet(userId)).reservedPoints>0);
    await settleDelivered(overflowRun);
    const overflowDetail=await admin.billingRunDetail(overflowRun);
    assert.equal(overflowDetail.calls.length,2);
    assert.ok(overflowDetail.calls.every(call=>call.status==="measured"&&call.input_tokens===legacyCount&&call.output_tokens===legacyCount&&call.cached_input_tokens===legacyCount));
    assert.equal(overflowDetail.run.settlement,"needs_review");
    assert.equal(overflowDetail.run.charged_points,0);
    const overflowSummary=(await pool.query("SELECT input_tokens,output_tokens,cached_input_tokens,metadata FROM app.agent_usage WHERE id=$1",[overflowRun])).rows[0];
    assert.equal(overflowSummary.input_tokens,null);assert.equal(overflowSummary.output_tokens,null);assert.equal(overflowSummary.cached_input_tokens,null);
    assert.deepEqual(overflowSummary.metadata.usageOverflowFields,["input_tokens","output_tokens","cached_input_tokens"]);
    assert.ok(overflowDetail.reviews.some(row=>row.kind==="settlement"));
    assert.equal((await getWallet(userId)).reservedPoints,0);
    assert.equal((await getWallet(userId)).paidPoints,19.9268);

    // A selected default group may settle any reserved fallback at its own rate.
    const routes = policies.rates.policy.models.map(({provider,model}) => ({provider,model}));
    const groupedBudget = {...routes[0],routes,inputTokens:1000,maxOutputTokens:100};
    for (const route of routes) {
      const balanceBefore = (await getWallet(userId)).paidPoints;
      const groupedRun = await begin();
      const groupedCall = await accounting.beginModelCall(groupedRun,0,groupedBudget);
      await accounting.finishModelCall({id:groupedCall.id,...route,usage:{inputTokens:500,cachedInputTokens:100,outputTokens:20}});
      await settleDelivered(groupedRun);
      const groupedDetail = await admin.billingRunDetail(groupedRun);
      assert.equal(groupedDetail.calls[0].status,"measured");
      assert.equal(groupedDetail.calls[0].provider,route.provider);
      assert.deepEqual(groupedDetail.calls[0].details.budget.routes,routes);
      assert.ok(groupedDetail.run.charged_points > 0);
      assert.equal(Number((balanceBefore-groupedDetail.run.charged_points).toFixed(4)),(await getWallet(userId)).paidPoints);
      assert.equal((await getWallet(userId)).reservedPoints,0);
    }
    const balanceBefore = (await getWallet(userId)).paidPoints;
    const outsideGroup = await begin(); const outsideCall = await accounting.beginModelCall(outsideGroup,0,groupedBudget);
    await accounting.finishModelCall({id:outsideCall.id,provider:"riic-gpt",model:"gpt-6.1-sol",usage:{inputTokens:500,cachedInputTokens:100,outputTokens:20}});
    await settleDelivered(outsideGroup);
    assert.equal((await admin.billingRunDetail(outsideGroup)).run.settlement,"needs_review");
    assert.equal((await getWallet(userId)).paidPoints,balanceBefore);
    assert.equal((await getWallet(userId)).reservedPoints,0);

    const writeRates=globalThis.structuredClone(selectedRates);
    Object.assign(writeRates.policy.models[3],{input:"1",cachedInput:"0.1",cacheWrite:"1.25",output:"2"});
    const writeBudget={...budget,inputTokens:20000,maxOutputTokens:100};
    const beginWrite=async(rates=writeRates)=>{const key=randomUUID();return accounting.beginAgentRun({userId,conversationId:`test-${key}`,idempotencyKey:key,requestHash:"cache-write",rates,filterVersion:policies.filter.id,modelSelection});};
    const writeRun=await beginWrite();
    for(const [step,usage] of [{inputTokens:12000,cachedInputTokens:0,cacheWriteTokens:12000,outputTokens:0},
      {inputTokens:15000,cachedInputTokens:12000,cacheWriteTokens:3000,outputTokens:0}].entries()) {
      const call=await accounting.beginModelCall(writeRun,step,writeBudget);
      if(step===0)assert.equal((await getWallet(userId)).reservedPoints,0.3024,"reservation covers all input becoming a cache write");
      await accounting.finishModelCall({id:call.id,provider:budget.provider,model:budget.model,usage});
    }
    await settleDelivered(writeRun);
    const writeDetail=await admin.billingRunDetail(writeRun);
    assert.deepEqual(writeDetail.calls.map(call=>call.cache_write_tokens),[12000,3000]);
    assert.deepEqual(writeDetail.calls.map(call=>Number(call.upstream_rmb)),[0.015,0.00495]);
    assert.equal(writeDetail.run.charged_points,0.2394);assert.equal(writeDetail.run.settlement,"settled");
    const writeSummary=(await pool.query("SELECT input_tokens,cached_input_tokens,cache_write_tokens,output_tokens,status FROM app.agent_usage WHERE id=$1",[writeRun])).rows[0];
    assert.deepEqual(writeSummary,{input_tokens:27000,cached_input_tokens:12000,cache_write_tokens:15000,output_tokens:0,status:"completed"});
    assert.equal((await getWallet(userId)).reservedPoints,0);

    const missingRun=await beginWrite();const missingCall=await accounting.beginModelCall(missingRun,0,writeBudget);
    await accounting.finishModelCall({id:missingCall.id,provider:budget.provider,model:budget.model,usage:{inputTokens:1000,cachedInputTokens:200,outputTokens:10}});
    await assert.rejects(accounting.beginModelCall(missingRun,1,writeBudget),error=>error.code==="usage_pending");
    await settleDelivered(missingRun);
    const missingDetail=await admin.billingRunDetail(missingRun);
    assert.equal(missingDetail.calls[0].status,"unknown_model_or_usage");assert.equal(missingDetail.calls[0].cache_write_tokens,null);
    assert.equal(missingDetail.calls[0].input_tokens,1000);assert.equal(missingDetail.calls[0].cached_input_tokens,200);
    assert.equal(missingDetail.calls[0].details.reason,"cache_write_usage_missing");assert.equal(missingDetail.calls[0].details.missingCacheWriteUsage,true);
    assert.equal(missingDetail.calls[0].charged_rmb,null);assert.equal(missingDetail.run.charged_points,0);assert.equal(missingDetail.run.settlement,"needs_review");
    assert.equal((await getWallet(userId)).reservedPoints,0);

    const zeroRun=await beginWrite();const zeroCall=await accounting.beginModelCall(zeroRun,0,writeBudget);
    await accounting.finishModelCall({id:zeroCall.id,provider:budget.provider,model:budget.model,usage:{inputTokens:1000,cachedInputTokens:200,cacheWriteTokens:0,outputTokens:10}});
    await settleDelivered(zeroRun);
    assert.equal((await admin.billingRunDetail(zeroRun)).run.settlement,"settled");
    assert.equal((await pool.query("SELECT cache_write_tokens FROM app.agent_usage WHERE id=$1",[zeroRun])).rows[0].cache_write_tokens,0);

    const oldRates=globalThis.structuredClone(writeRates);delete oldRates.policy.models[3].cacheWrite;
    const oldRun=await beginWrite(oldRates);
    for(const [step,usage] of [{inputTokens:12000,cachedInputTokens:0,cacheWriteTokens:12000,outputTokens:0},
      {inputTokens:15000,cachedInputTokens:12000,outputTokens:0}].entries()) {
      const call=await accounting.beginModelCall(oldRun,step,writeBudget);
      await accounting.finishModelCall({id:call.id,provider:budget.provider,model:budget.model,usage});
    }
    await settleDelivered(oldRun);
    const oldDetail=await admin.billingRunDetail(oldRun);
    assert.equal(oldDetail.run.charged_points,0.1944);assert.equal(oldDetail.run.settlement,"settled");
    assert.deepEqual(oldDetail.calls.map(call=>call.cache_write_tokens),[12000,null]);
    const oldSummary=(await pool.query("SELECT input_tokens,cached_input_tokens,cache_write_tokens,output_tokens,status FROM app.agent_usage WHERE id=$1",[oldRun])).rows[0];
    assert.deepEqual(oldSummary,{input_tokens:27000,cached_input_tokens:12000,cache_write_tokens:null,output_tokens:0,status:"completed"});
    assert.equal((await getWallet(userId)).reservedPoints,0);
    // Verified overruns stop generation even when the available balance covers the excess.
    for (const [inputTokens, outputTokens, cost] of [[1001, 50, 0.0144], [100, 101, 0.006], [100000, 100, 1.2048]]) {
      const run = await begin();
      const route = { provider: "riic-deepseek", model: "deepseek-v4.1-flash" };
      const reservation = await accounting.beginModelCall(run, 0, { ...route, inputTokens: 1000, maxOutputTokens: 100 });
      const receipt = { id: reservation.id, ...route, gatewayRequestId: randomUUID(),
        usage: { inputTokens, cachedInputTokens: 0, outputTokens, reportedTotalTokens: inputTokens + outputTokens } };
      await Promise.all([accounting.finishModelCall(receipt), accounting.finishModelCall(receipt)]);
      await assert.rejects(accounting.beginModelCall(run, 1, 1000, 100), { code: "usage_overrun" });
      await accounting.markRunDelivered(run);
      await Promise.all([accounting.settleAgentRun(run, "completed"), accounting.settleAgentRun(run, "completed")]);
      const detail = await admin.billingRunDetail(run);
      assert.equal(detail.calls[0].details.budgetExceeded, true);
      assert.equal(detail.run.settlement, "settled");
      assert.equal(detail.run.charged_points, cost);
      assert.deepEqual((await pool.query("SELECT points_delta::float8 AS delta FROM app.billing_ledger WHERE reference_id=$1", [run])).rows, [{ delta: -cost }]);
      assert.equal((await getWallet(userId)).reservedPoints, 0);
    }

    await t.test("a verified shortfall respects other holds and collects only the unpaid delta after a top-up", async () => {
      const { reconcileAgentCharges } = await import("./agent-reconciliation.ts");
      const route = { provider: "riic-deepseek", model: "deepseek-v4.1-flash" };
      const small = { ...route, inputTokens: 1000, maxOutputTokens: 512 };
      const overdraw = async (continuation = false) => {
        const id = await begin();
        const call = await accounting.beginModelCall(id, 0, small, { continuation });
        await accounting.finishModelCall({ ...route, id: call.id, gatewayRequestId: randomUUID(),
          usage: { inputTokens: 3250, outputTokens: 100, cachedInputTokens: 0, reportedTotalTokens: 3350 } });
        await settleDelivered(id);
        return id;
      };
      const fund = async points => admin.adjustBilling(actor, { userId, action: "credit", points, reason: "top up", idempotencyKey: randomUUID() });
      const bill = async id => (await pool.query("SELECT status,points::float8,metadata->'settlement' AS info FROM app.agent_usage WHERE run_id=$1", [id])).rows[0];
      const entries = async id => (await pool.query("SELECT id,points_delta::float8 AS delta FROM app.billing_ledger WHERE reference_id=$1 ORDER BY created_at", [id])).rows;
      await pool.query("UPDATE app.billing_wallet SET paid_points=0.0732,monthly_points=0.5,monthly_expires_at=now()-interval '1 hour' WHERE user_id=$1", [userId]);
      const concurrent = await begin();
      await accounting.beginModelCall(concurrent, 0, small);
      const since = new Date(0);
      const previousCost = Number((await admin.billingOverview(since)).known_cost_fen);
      const id = await overdraw();
      const first = await bill(id);
      assert.deepEqual([first.status, first.points, first.info.duePoints, first.info.unsettledPoints, first.info.retry],
        ["completed_unsettled", 0.0366, 0.0438, 0.0072, "balance"]);
      const pending = (await listUsage(userId)).find(entry => entry.id === id);
      assert.deepEqual([pending.pendingAction, pending.unsettledPoints], ["balance", 0.0072]);
      assert.equal(await reconcileAgentCharges("balance"), 0);
      assert.equal((await getWallet(userId)).reservedPoints, 0.0366);
      await pool.query("UPDATE app.billing_wallet SET monthly_points=0.5,monthly_expires_at=now()+interval '1 day' WHERE user_id=$1", [userId]);
      assert.equal(await reconcileAgentCharges("balance"), 0, "a new pass cannot pay an old shortfall");
      assert.equal((await getWallet(userId)).monthlyPoints, 0.5);
      await fund(0.0072);
      const counts = await Promise.all([reconcileAgentCharges("balance"), reconcileAgentCharges("balance")]);
      assert.equal(counts[0] + counts[1], 1);
      assert.equal(await reconcileAgentCharges("balance"), 0);
      const final = await bill(id);
      assert.deepEqual([final.status, final.points, final.info.unsettledPoints, final.info.paidPoints], ["completed", 0.0438, 0, 0.0438]);
      assert.deepEqual((await entries(id)).map(item => item.delta), [-0.0366, -0.0072]);
      assert.equal((await getWallet(userId)).totalPoints, 0.5);
      assert.equal((await getWallet(userId)).monthlyPoints, 0.5);
      assert.equal((await getWallet(userId)).reservedPoints, 0.0366);
      await pool.query("UPDATE app.billing_wallet SET monthly_points=0 WHERE user_id=$1", [userId]);
      await accounting.settleAgentRun(concurrent, "cancelled");

      const currentCost = Number((await admin.billingOverview(since)).known_cost_fen);
      assert.equal(Number((currentCost - previousCost).toFixed(4)), 0.365, "one upstream model cost, independent of the two wallet debits");

      const handled = await overdraw();
      await admin.resolveBillingReview(actor, { id: "run:" + handled, resolution: "platform_absorbed", reason: "manual decision" });
      await fund(0.0366);
      const refunded = await overdraw();
      await admin.adjustBilling(actor, { ...refund, referenceId: (await entries(refunded))[0].id, points: 0.0366, idempotencyKey: randomUUID() });
      await fund(1);
      const capped = await overdraw(true);
      assert.equal(await reconcileAgentCharges("balance"), 0);
      const displayed = await listUsage(userId);
      assert.deepEqual([handled, refunded, capped].map(key => displayed.find(row => row.id === key).pendingAction), ["closed", null, null]);
      for (const protectedId of [handled, refunded, capped]) {
        assert.equal((await bill(protectedId)).points, 0.0366);
        assert.equal((await entries(protectedId)).length, 1);
      }
    });

    // The new per-image reservation admits a small wallet and releases unused holds.
    const imageSelection = { ...defaultModelPolicy().models[2], id: "gpt", enabled: true,
      provider: "riic-gpt", model: "gpt-6.1-sol", vision: true, protocol: "chat", upstreamProtocol: "responses", policyVersion: "test-image-models" };
    const imageBudget = modelCallBudget(imageSelection, { prompt: [{ role: "user", content: [
      { type: "text", text: "read this" }, { type: "file", mediaType: "image/png", data: { type: "data", data: new Uint8Array(1) } },
    ] }], maxOutputTokens: 2048 });
    assert.ok(imageBudget.inputTokens < 18000);
    await pool.query("UPDATE app.billing_wallet SET paid_points=2,monthly_points=0 WHERE user_id=$1", [userId]);
    const imageKey = randomUUID();
    const imageRun = await accounting.beginAgentRun({ userId, conversationId: imageKey, idempotencyKey: imageKey, requestHash: "image-reservation", rates: selectedRates, filterVersion: policies.filter.id, modelSelection: imageSelection });
    const imageCall = await accounting.beginModelCall(imageRun, 0, imageBudget);
    assert.ok((await getWallet(userId)).reservedPoints > 0 && (await getWallet(userId)).reservedPoints < 2);
    await accounting.finishModelCall({ id: imageCall.id, provider: "riic-gpt", model: "gpt-6.1-sol", usage: { inputTokens: 6854, cachedInputTokens: 0, outputTokens: 290 } });
    await settleDelivered(imageRun);
    const imageDetail = await admin.billingRunDetail(imageRun);
    assert.equal(imageDetail.run.settlement, "settled");
    assert.equal(imageDetail.run.charged_points, 0.4634); // 0.46344 rounds to four decimal places.
    assert.equal((await getWallet(userId)).reservedPoints, 0);
    assert.deepEqual(imageDetail.calls[0].details.budget, imageBudget);

    // Large text estimates are admitted and settled with the configured long tier.
    await pool.query("UPDATE app.billing_wallet SET paid_points=100,monthly_points=0 WHERE user_id=$1", [userId]);
    const longRates = globalThis.structuredClone(selectedRates);
    longRates.policy.models.find(row => row.provider === "riic-gpt").longContext = { inputTokenThreshold: 272000, input: "10", cachedInput: "2", output: "22.5" };
    const longKey = randomUUID();
    const longRun = await accounting.beginAgentRun({ userId, conversationId: longKey, idempotencyKey: longKey, requestHash: "long-reservation", rates: longRates, filterVersion: policies.filter.id, modelSelection: imageSelection });
    const longBudget = { ...imageBudget, inputTokens: 300000 };
    const longCall = await accounting.beginModelCall(longRun, 0, longBudget);
    assert.ok((await getWallet(userId)).reservedPoints > 36);
    await accounting.finishModelCall({ id: longCall.id, provider: "riic-gpt", model: "gpt-6.1-sol", usage: { inputTokens: 273000, cachedInputTokens: 0, outputTokens: 100 } });
    await settleDelivered(longRun);
    const longDetail = await admin.billingRunDetail(longRun);
    assert.equal(longDetail.run.settlement, "settled");
    assert.equal(longDetail.run.charged_points, 32.787);
    assert.equal((await getWallet(userId)).reservedPoints, 0);

    const { verifyScheduleClaims } = await import("../agent/schedule-claims.fixture.mjs");
    await verifyScheduleClaims({ pool, userId, getWallet });
  } finally {
    await pool.query('DELETE FROM public."user" WHERE id=any($1::text[])',[[userId,actor]]);
    await pool.end();
    process.env = originalEnv;
  }
});
