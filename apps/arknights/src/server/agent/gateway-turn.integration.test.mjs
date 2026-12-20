import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { register, registerHooks } from "node:module";
import process from "node:process";
import { ReadableStream } from "node:stream/web";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { promisify } from "node:util";
import { readUIMessageStream } from "ai";
import { sendResponsesFixture } from "../../../../../scripts/lib/agent-gateway-fixtures.mjs";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(id, ctx, next) {
  return id === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(id, ctx);
} });
const databaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL;
process.env.WORKSPACE_ACTIVE_KEY_VERSION = "integration";
process.env.WORKSPACE_MASTER_KEYS = JSON.stringify({ integration: randomUUID().replaceAll("-", "") });
if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith("_test")) throw Error("An isolated *_test database is required");
for (const key of Object.keys(process.env)) if (/^(SKLAND_|AGENT_|BETTER_AUTH_)/.test(key)) delete process.env[key];
Object.assign(process.env, {
  DATABASE_URL: databaseUrl, ACCOUNT_CLOUD_SYNC_ENABLED: "1", BETA_BUSINESS_DB_ENABLED: "1",
  AGENT_GATEWAY_MODELS: "deepseek,glm,gpt", AGENT_GATEWAY_KEY: "isolated-loopback", AGENT_GATEWAY_ENABLED: "1",
});

const { getDatabasePool } = await import("@riic/platform-server/db");
const { acceptAccountDataConsent } = await import("@riic/platform-server/data-consent");
const { TERMS_VERSION, PRIVACY_VERSION } = await import("@riic/arknights-domain/legal-policy");
const { defaultRatePolicy } = await import("../billing/rate-policy.ts");
const { defaultModelPolicy } = await import("./model-policy.ts");
const { readCloud } = await import("./cloud.ts");
const { gatewayChat } = await import("./gateway-chat.ts");
const { getAgentModel } = await import("./llm.ts");
const { resumeTask } = await import("./resume-task.ts");

async function answerText(response) {
  const chunks = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
    .map(line => JSON.parse(line.slice(6)));
  let last;
  for await (const message of readUIMessageStream({ stream: ReadableStream.from(chunks), terminateOnError: true })) last = message;
  return last.parts.filter(p => p.type === "text").map(p => p.text).join("");
}

const text = content => ({ id: randomUUID(), role: "user", parts: [{ type: "text", text: content }] });
const reply = content => ({ delta: { content }, reason: "stop" });
function tool(name, input) {
  return { delta: { tool_calls: [{ index: 0, id: randomUUID(), type: "function",
    function: { name, arguments: JSON.stringify(input) } }] }, reason: "tool_calls" };
}
const toolDefinitions = body => (body.tools ?? []).map(tool => tool.function ?? tool);
const lastToolOutput = body => {
  if (body.input) {
    const item = body.input.at(-1);
    assert.equal(item.type, "function_call_output");
    assert.ok(body.input.some(call => call.type === "function_call" && call.call_id === item.call_id));
    return JSON.parse(item.output);
  }
  assert.equal(body.messages.at(-1).role, "tool");
  return JSON.parse(body.messages.at(-1).content);
};
function parallel(...calls) {
  return { delta: { tool_calls: calls.map((call, index) => ({ ...call.delta.tool_calls[0], index })) }, reason: "tool_calls" };
}

test("HTTP gateway, SDK tools, server-owned turns and the ledger stay aligned", async t => {
  const pool = getDatabasePool();
  const userId = randomUUID();
  const requests = [], script = [];
  let member, sequence = Math.floor(Math.random() * 1e9);
  // The only provider is a local OpenAI-compatible stream with known token use.
  const upstream = createServer((req, res) => {
    void (async () => {
      if (req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ route: { id: sequence++, time: new Date().toISOString(), model: member,
          tries: [{ model: member, done: true, status: 200, ms: 5 }] } }));
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      const step = script.shift();
      if (!step) { res.writeHead(400).end(); return; }
      member = body.model === "group/riic-agent" ? "riic-deepseek/deepseek-v4.1-flash" : body.model;
      if (step.member) member = step.member;
      const base = { id: randomUUID(), object: "chat.completion.chunk", created: 1, model: member };
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (step.wait) await step.wait;
      if (req.url === "/v1/responses") {
        assert.equal(body.store, false);
        assert.equal(body.model, "riic-gpt/gpt-6.1-sol");
        return sendResponsesFixture(res, { id: base.id, model: member, text: step.delta.content,
          calls: step.delta.tool_calls?.map(call => ({ id: call.id, ...call.function })),
          incomplete: step.reason === "length", disconnect: step.disconnect,
          usage: { input_tokens: 2400, output_tokens: 100, total_tokens: 2500, ...step.usage } });
      }
      const send = data => res.write("data: " + JSON.stringify({ ...base, ...data }) + "\n\n");
      send({ choices: [{ index: 0, delta: step.delta, finish_reason: null }] });
      if (step.disconnect) return res.end();
      send({ choices: [{ index: 0, delta: {}, finish_reason: step.reason }],
        usage: { prompt_tokens: 2400, completion_tokens: 100, total_tokens: 2500, ...step.usage } });
      res.end("data: [DONE]\n\n");
    })().catch(error => res.destroy(error));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await pool.query('DELETE FROM public."user" WHERE id=$1', [userId]);
    await pool.end();
  });
  process.env.AGENT_GATEWAY_URL = "http://127.0.0.1:" + upstream.address().port + "/v1";
  await pool.query('INSERT INTO public."user" (id,name,email) VALUES ($1,$1,$2)', [userId, userId + "@example.test"]);
  await pool.query("INSERT INTO app.billing_wallet (user_id,paid_points) VALUES ($1,100)", [userId]);
  await acceptAccountDataConsent(userId, { termsAccepted: true, privacyAccepted: true,
    termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
  const { scope, serverTurns } = await readCloud(userId);
  assert.equal(serverTurns, true);
  const rates = defaultRatePolicy("1.2");
  rates.models.push({ provider: "riic-gpt", model: "gpt-6.1-sol", currency: "RMB", exchangeRate: "1", input: "5", cachedInput: "1", output: "15" });
  const models = defaultModelPolicy();
  models.models.find(model => model.id === "gpt").enabled = true;
  const policies = {
    rates: { id: "rates-fixture", policy: rates }, models: { id: "model-fixture", policy: models },
    filter: { id: "filter-fixture", policy: { rules: [], allow: [] } },
  };
  const send = (thread, version, messages, options, resources, persona = null) => gatewayChat(new globalThis.Request("http://localhost/api/agent/chat"),
    userId, randomUUID(), { conversationId: thread, attemptId: randomUUID(), messages, model: "deepseek",
      cloudScope: scope, cloudVersion: version, ...options }, persona, resources, policies);
  const load = async thread => (await readCloud(userId)).conversations.find(c => c.id === thread);
  const billing = async response => (await pool.query(`SELECT state,settlement,tool_points,
    (SELECT count(*)::int FROM app.agent_model_call WHERE run_id=r.id) AS calls,
    (SELECT count(*)::int FROM app.billing_ledger WHERE reference_id=r.id AND kind='agent_settlement') AS debits
    FROM app.agent_run r WHERE id=$1`, [response.headers.get("X-Agent-Run-Id")])).rows[0];

  await t.test("a cloud answer, its delivery marker and its debit commit together", async () => {
    const id = randomUUID(), question = text("先保存这条回复");
    script.push(reply("跨设备可见的回答"));
    const response = await send(id, 0, [question]);
    assert.equal(await answerText(response), "跨设备可见的回答");
    assert.equal(requests.at(-1).stream_options?.include_usage, true);
    const { rows: [row] } = await pool.query(`SELECT r.delivered, r.settlement, m.payload->>'role' AS role,
      r.xmin=l.xmin AND l.xmin=m.xmin AS atomic
      FROM app.agent_run r JOIN app.billing_ledger l ON l.reference_id=r.id AND l.kind='agent_settlement'
      JOIN app.agent_message m ON m.user_id=r.user_id AND m.thread_id=r.conversation_id AND m.position=2
      WHERE r.id=$1`, [response.headers.get("X-Agent-Run-Id")]);
    assert.deepEqual(row, { delivered: true, settlement: "settled", role: "assistant", atomic: true });
    assert.equal((await billing(response)).debits, 1);
  });

  await t.test("a device opened mid-stream continues from the committed answer", async () => {
    const { agentScope, prepareCloudTurn } = await import("./cloud.ts");
    const { saveConversation } = await import("./cloud-store.ts");
    const { billingTransaction } = await import("../billing/agent-accounting.ts");
    const owner = await agentScope(userId);
    const id = randomUUID(), question = text("哪座制造站先换班？");
    const gate = Promise.withResolvers();
    script.push({ ...reply("先换制造站三。"), wait: gate.promise });
    const first = await send(id, 0, [question]);
    let snapshot, prepared;
    try {
      snapshot = await load(id);
      assert.deepEqual(snapshot.messages, [question]);
      prepared = await prepareCloudTurn(userId, id, text("过早准备的追问"), { cloudScope: scope, cloudVersion: snapshot.cloudVersion });
      assert.equal(await saveConversation(pool, owner, snapshot, snapshot.cloudVersion), undefined);
    } finally { gate.resolve(); }
    assert.equal(await answerText(first), "先换制造站三。");
    await assert.rejects(billingTransaction(prepared.begin), { status: 409 });
    assert.equal(await saveConversation(pool, owner, snapshot, snapshot.cloudVersion), undefined, "legacy saves cannot erase an unseen reply");
    const next = text("按刚才的建议继续");
    script.push(reply("已继续"));
    const follow = await send(id, snapshot.cloudVersion, [...snapshot.messages, next]);
    assert.equal(await answerText(follow), "已继续");
    assert.deepEqual(requests.at(-1).messages.filter(m => m.role !== "system").map(m => [m.role, m.content]), [
      ["user", "哪座制造站先换班？"], ["assistant", "先换制造站三。"], ["user", "按刚才的建议继续"],
    ]);
    const complete = await load(id);
    assert.deepEqual(complete.messages.map(m => m.role), ["user", "assistant", "user", "assistant"]);
    assert.equal((await billing(follow)).debits, 1);
    const legacy = { ...complete, messages: [...complete.messages, text("兼容旧端追加")] };
    assert.equal(await saveConversation(pool, owner, legacy, complete.cloudVersion), complete.cloudVersion + 1);
    assert.deepEqual((await load(id)).messages, legacy.messages);
  });

  await t.test("a short client history still gets the opening goal and latest cloud turn without duplicate replies", async () => {
    const { agentScope } = await import("./cloud.ts");
    const { saveConversation } = await import("./cloud-store.ts");
    const id = randomUUID();
    const messages = Array.from({ length: 40 }, (_, i) => [
      text(i === 0 ? "最初目标是轮换甲组" : "问题-" + i),
      { ...text("确认答复-" + i), role: "assistant" },
    ]).flat();
    const version = await saveConversation(pool, await agentScope(userId), { id, title: "long", updatedAt: 1, messages });
    script.push(reply("接着讨论轮换。"));
    const response = await send(id, version, [messages.at(-1), text("继续分析")]);
    assert.equal(await answerText(response), "接着讨论轮换。");
    const sent = JSON.stringify(requests.at(-1).messages);
    assert.match(sent, /最初目标是轮换甲组/);
    assert.equal(sent.match(/确认答复-39/g)?.length, 1);
    assert.ok(requests.at(-1).messages.length < 32);
  });

  await t.test("recovery releases an interrupted cloud run without charging or accepting its late response", async () => {
    const { prepareCloudTurn } = await import("./cloud.ts");
    const { beginAgentRun, beginModelCall, finishModelCall, billingTransaction, recoverAgentRuns } =
      await import("../billing/agent-accounting.ts");
    const id = randomUUID(), question = text("这段回答不会写完");
    const wallet = async () => (await pool.query(`SELECT paid_points,held_paid_points FROM app.billing_wallet
      WHERE user_id=$1`, [userId])).rows[0];
    const before = await wallet();
    const turn = await prepareCloudTurn(userId, id, question, { cloudScope: scope, cloudVersion: 0 });
    const run = await billingTransaction(async tx => {
      await turn.begin(tx);
      return beginAgentRun({ userId, conversationId: id, idempotencyKey: randomUUID(),
        requestHash: randomUUID(), rates: policies.rates, filterVersion: policies.filter.id }, tx);
    });
    const call = await beginModelCall(run, 0, 4000, 2048);
    assert.ok(Number((await wallet()).held_paid_points) > 0);
    await turn.billing.markRunDelivered(run);
    await finishModelCall({ id: call.id, provider: "riic-deepseek", model: "deepseek-v4.1-flash",
      usage: { inputTokens: 2400, cachedInputTokens: 0, outputTokens: 100 } });
    // Simulate a restart between the first visible token and SDK onEnd.
    await pool.query("UPDATE app.agent_run SET created_at=now()-interval '16 minutes' WHERE id=$1", [run]);
    await recoverAgentRuns();
    await turn.billing.settleAgentRun(run, "completed", { ...text("迟到的回答"), role: "assistant" });
    await recoverAgentRuns();
    assert.deepEqual((await load(id)).messages, [question]);
    assert.deepEqual(await wallet(), before);
    const { rows: [settled] } = await pool.query(`SELECT state,settlement,delivered,charged_points::float8 AS charged,
      (SELECT count(*)::int FROM app.billing_ledger WHERE reference_id=$1) AS debits
      FROM app.agent_run WHERE id=$1`, [run]);
    assert.deepEqual(settled, { state: "failed", settlement: "settled", delivered: false, charged: 0, debits: 0 });
  });

  await t.test("regeneration removes the old answer from both the retry and a stale follow-up", async () => {
    const id = randomUUID(), question = text("哪座制造站先换班？");
    script.push(reply("先换制造站三。"));
    await answerText(await send(id, 0, [question]));
    const old = await load(id);
    script.push(reply("先换制造站四。"));
    const retry = await send(id, old.cloudVersion, [question], { trigger: "regenerate-message" });
    assert.equal(await answerText(retry), "先换制造站四。");
    assert.ok(!JSON.stringify(requests.at(-1)).includes("先换制造站三。"));
    const next = text("按刚才的建议继续");
    script.push(reply("已继续"));
    const follow = await send(id, (await load(id)).cloudVersion, [...old.messages, next]);
    assert.equal(await answerText(follow), "已继续");
    const sent = requests.at(-1).messages.filter(m => m.role !== "system");
    assert.deepEqual(sent.map(m => [m.role, m.content]), [
      ["user", "哪座制造站先换班？"], ["assistant", "先换制造站四。"], ["user", "按刚才的建议继续"],
    ]);
    assert.equal((await load(id)).messages.length, 4);
    assert.equal((await billing(follow)).debits, 1);
  });

  for (const model of ["deepseek", "glm", "gpt"]) {
    await t.test(model + " reads defaults first and streams the model's own explanation", async () => {
      const thread = randomUUID(), question = text("帮我排个班"), offset = requests.length;
      const explanation = "博士，这是我的建议。\n\n| 项目 | 将采用的配置 | 来源 |\n| --- | --- | --- |\n| 基建布局 | 243 | 默认 |\n\n要调换班节奏吗？";
      script.push(tool("preview_solve_defaults", {}), reply(explanation));
      const response = await send(thread, 0, [question], { model });
      assert.equal(await answerText(response), explanation);
      const [initial, final] = requests.slice(offset);
      assert.equal(initial.reasoning?.effort, model === "gpt" ? "medium" : undefined);
      assert.equal(final.reasoning?.effort, initial.reasoning?.effort);
      assert.ok(toolDefinitions(initial).some(t => t.name === "preview_solve_defaults"));
      assert.ok(!toolDefinitions(final).some(t => t.name === "solve_schedule"));
      const system = (initial.messages ?? initial.input)[0].content;
      assert.match(system, /保持所选角色的表达习惯/);
      assert.match(system, /统一回答约束/);
      const preview = lastToolOutput(final);
      assert.equal(preview.layoutSummary, "2 贸易 / 4 制造 / 3 发电");
      assert.deepEqual(preview.factoryProducts.toSorted(), ["作战记录", "作战记录", "赤金", "赤金"]);
      assert.deepEqual(preview.tradingProducts, ["龙门商法", "龙门商法"]);
      assert.match(preview.layoutSource, /默认值/);
      assert.match(preview.boxSourceNote, /全精二示例干员池/);
      assert.doesNotMatch(preview.boxSourceNote, /\d/);
      const schema = toolDefinitions(initial).find(t => t.name === "preview_solve_defaults").parameters;
      assert.doesNotMatch(schema.properties.boxSource.description, /243/);
      assert.match(preview.note, /点击「确认并计算」才会求解/);
      assert.match(preview.rotationNote, /12\/12\/12.*一天两换/);
      assert.equal(preview.fiammettaEnable, false);
      assert.doesNotMatch(JSON.stringify(preview), /abc_12_12_12|balanced|battle_record/);
      assert.match(preview.instructions, /将采用的配置/);
      assert.match(preview.instructions, /不猜.*日产量.*赤金/);
      const saved = (await load(thread)).messages[1];
      assert.ok(saved.parts.some(p => p.type === "text" && p.text === explanation));
      assert.ok(!JSON.stringify(saved).includes("instructions"));
      assert.equal((await billing(response)).tool_points, 0);
      assert.equal((await pool.query("SELECT 1 FROM app.agent_task_run WHERE user_id=$1 AND thread_id=$2", [userId, thread])).rowCount, 0);
      script.push(tool("solve_schedule", { layoutPreset: "243", boxSource: "sample" }));
      const previewRef = saved.parts.find(p => p.type === "tool-preview_solve_defaults").output.previewRef;
      assert.ok(previewRef);
      const consent = await send(thread, 1, [question, saved, text("就按这个来")], { model, previousSchedulePreview: true, previewRef });
      assert.match(await consent.text(), /confirmationRequired/);
      assert.ok(!toolDefinitions(requests.at(-1)).some(t => t.name === "preview_solve_defaults"));
      assert.ok(toolDefinitions(requests.at(-1)).some(t => t.name === "solve_schedule"));
      assert.equal((await billing(consent)).tool_points, 0);
      const jobs = await pool.query("SELECT state FROM app.agent_task_run WHERE user_id=$1 AND thread_id=$2", [userId, thread]);
      assert.deepEqual(jobs.rows, [{ state: "pending" }]);
    });

    const thread = randomUUID(), question = text("请生成排班方案");
    script.push(tool("solve_schedule", { layoutPreset: "243", boxSource: "sample", rotation: "single_24" }));
    const response = await send(thread, 0, [question], { model });
    assert.equal(response.headers.get("X-Agent-Thread-Version"), "1");
    const stream = await response.text();
    assert.match(stream, /confirmationRequired/);
    assert.ok(!stream.includes('"type":"error"'), stream);
    const saved = await load(thread);
    assert.equal(saved.cloudVersion, 1);
    assert.equal(saved.messages.length, 2);
    const card = saved.messages[1].parts[0];
    assert.equal(card.output.proposal.layoutPreset, "243");
    const event = stream.split("\n").filter(line => line.startsWith("data: {"))
      .map(line => JSON.parse(line.slice(6))).find(chunk => chunk.type === "data-task-suspended");
    assert.equal(event.data.taskRunId, card.output.taskId);
    assert.equal(event.data.workflowKind, "schedule_confirm");
    assert.equal(event.data.proposedConfig.layoutPreset, "243");
    assert.equal(event.data.proposedConfig.gateway, undefined);
    assert.equal(event.data.estimatedPoints, rates.toolPoints);
    assert.ok(Date.parse(event.data.expiresAt) > Date.now());
    assert.equal(card.output.restore, true);
    assert.ok(stream.includes(saved.messages[1].id), "same SDK message id on another device");
    const charge = await billing(response);
    assert.equal(charge.state, "completed");
    assert.equal(charge.settlement, "settled");
    assert.equal(charge.calls, 1, "no extra generation after interrupt");
    assert.equal(charge.debits, 1);
    assert.equal(Number(charge.tool_points), 0);
    assert.equal((await pool.query("SELECT 1 FROM app.agent_tool_charge WHERE run_id=$1", [response.headers.get("X-Agent-Run-Id")])).rowCount, 0);
    const cancel = { idempotencyKey: randomUUID(), decision: "cancel" };
    const resume = (owner = userId, data = cancel) => resumeTask(new globalThis.Request("http://localhost/api/agent/runs"),
      owner, card.output.taskId, data, randomUUID());
    await assert.rejects(resume(randomUUID()), { code: "AIC-DATA-8004" });
    await assert.rejects(resume(userId, { ...cancel, decision: "modify", patch: { points: 0 } }), { code: "AIC-REQ-1001" });
    const race = await Promise.allSettled([resume(), resume()]);
    assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
    assert.match(await race.find(r => r.status === "fulfilled").value.text(), /"state":"cancelled"/);
    assert.equal(race.find(r => r.status === "rejected").reason.code, "AIC-DATA-8005");
    await assert.rejects(resume(userId, { ...cancel, idempotencyKey: randomUUID() }), { code: "AIC-DATA-8005" });
    assert.deepEqual(await billing(response), charge);
  }

  await t.test("a partial request keeps the specified rotation, operators and recipes in the preview and proposal", async () => {
    const thread = randomUUID();
    const goal = text("帮我排个333搓玉班，示例干员，一天三换，开菲亚梅塔");
    const settings = { layoutPreset: "333", scene: "orundum", boxSource: "sample", rotation: "abc_12_6_6", fiammettaEnable: true };
    script.push(tool("preview_solve_defaults", settings), reply("按三班 12/6/6 小时排，可以吗？"));
    const response = await send(thread, 0, [goal]);
    assert.equal(await answerText(response), "按三班 12/6/6 小时排，可以吗？");
    const preview = JSON.parse(requests.at(-1).messages.at(-1).content);
    assert.match(preview.rotationNote, /12\/6\/6/);
    assert.match(preview.rotationNote, /一天三换/);
    assert.doesNotMatch(JSON.stringify(preview), /一天两换|12\/12\/12|abc_12_6_6/);
    assert.equal(preview.fiammettaEnable, true);
    assert.match(preview.layoutSource, /指定/);
    assert.match(preview.boxSourceNote, /示例/);
    assert.deepEqual(preview.factoryProducts, ["赤金", "赤金", "源石碎片"]);
    assert.deepEqual(preview.tradingProducts, ["龙门商法", "龙门商法", "开采协力"]);
    const saved = (await load(thread)).messages[1];
    const previewRef = saved.parts.find(p => p.type === "tool-preview_solve_defaults")?.output?.previewRef;
    // A short confirmation need not repeat arguments. The model may even
    // supply its own defaults instead of the plan that the user actually saw.
    script.push(tool("solve_schedule", { layoutPreset: "243", rotation: "single_24" }));
    const next = await send(thread, 1, [goal, saved, text("就这样")], { previousSchedulePreview: true, previewRef });
    assert.match(await next.text(), /confirmationRequired/);
    const card = (await load(thread)).messages.at(-1).parts.find(p => p.type === "tool-solve_schedule");
    for (const [key, value] of Object.entries(settings)) assert.equal(card.output.proposal[key], value);
    assert.ok(previewRef);
    assert.ok(!JSON.stringify(preview).includes(previewRef));
    assert.ok(!JSON.stringify(requests.at(-1)).includes(previewRef));
    assert.equal((await billing(next)).tool_points, 0);
  });

  await t.test("editing a pending schedule keeps untouched settings and retires only the referenced card", async () => {
    const goal = text("帮我排个333搓玉班，一天三换，开菲亚梅塔，用示例干员");
    const settings = { layoutPreset: "333", scene: "orundum", boxSource: "sample", rotation: "abc_12_6_6", fiammettaEnable: true };
    const pending = async thread => {
      script.push(tool("solve_schedule", settings));
      await (await send(thread, 0, [goal])).text();
      return (await load(thread)).messages[1].parts[0].output.taskId;
    };
    const other = randomUUID(), thread = randomUUID();
    const unrelated = await pending(other);
    const previousScheduleId = await pending(thread);
    script.push(tool("solve_schedule", { rotation: "abc_12_12_12" }));
    const next = await send(thread, 1, [goal, text("改成一天两换，其余不变")], { previousScheduleId });
    const stream = await next.text();
    assert.match(stream, /confirmationRequired/);
    assert.ok(stream.includes('"replacesTaskId":"' + previousScheduleId + '"'));
    const after = (await load(thread)).messages.flatMap(m => m.parts)
      .filter(p => p.type === "tool-solve_schedule").map(p => p.output);
    const current = after.find(output => output.taskId !== previousScheduleId);
    assert.equal(after.find(output => output.taskId === previousScheduleId).taskState, "cancelled");
    assert.equal(after.find(output => output.taskId === previousScheduleId).replaced, true);
    assert.equal(current.taskState, "pending");
    assert.equal(current.proposal.rotation, "abc_12_12_12");
    assert.equal(current.proposal.layoutPreset, "333");
    assert.equal(current.proposal.scene, "orundum");
    assert.equal(current.proposal.fiammettaEnable, true);
    assert.deepEqual(current.proposal.tradeOrders, ["gold", "gold", "originium"]);
    assert.deepEqual(current.proposal.manufactureRecipes, ["gold", "gold", "originium"]);
    assert.equal((await billing(next)).tool_points, 0);
    assert.equal((await load(other)).messages[1].parts[0].output.taskId, unrelated);
    assert.equal((await load(other)).messages[1].parts[0].output.taskState, "pending");
    await assert.rejects(resumeTask(new globalThis.Request("http://localhost/api/agent/runs"), userId,
      previousScheduleId, { idempotencyKey: randomUUID(), decision: "confirm" }, randomUUID()), { code: "AIC-DATA-8005" });
  });

  await t.test("a moderated revision leaves the previous approval usable and creates no hidden task", async () => {
    const thread = randomUUID(), goal = text("帮我排个243班，示例干员");
    script.push(tool("solve_schedule", { layoutPreset: "243", boxSource: "sample" }));
    await (await send(thread, 0, [goal])).text();
    const previousScheduleId = (await load(thread)).messages[1].parts[0].output.taskId;
    policies.filter.policy.rules.push({ id: "blocked-card", text: '"replacesTaskId":', kind: "word", enabled: true });
    try {
      script.push(tool("solve_schedule", { rotation: "abc_12_6_6" }));
      const next = await send(thread, 1, [goal, text("改成一天三换，其他不变")], { previousScheduleId });
      const stream = await next.text();
      assert.doesNotMatch(stream, /confirmationRequired|schedule_confirm/);
      assert.equal((await billing(next)).tool_points, 0);
      const rows = await pool.query(`SELECT task_id,state FROM app.agent_task_run
        WHERE user_id=$1 AND thread_id=$2 AND kind='schedule'`, [userId, thread]);
      assert.deepEqual(rows.rows, [{ task_id: previousScheduleId, state: "pending" }]);
      const audit = await pool.query("SELECT stage FROM app.agent_filter_event WHERE user_id=$1 AND request_id=$2",
        [userId, next.headers.get("X-Request-Id")]);
      assert.deepEqual(audit.rows, [{ stage: "tool_output" }]);
    } finally { policies.filter.policy.rules.pop(); }
  });

  await t.test("the isolated planner suspends on the same SDK approval as normal chat", async () => {
    const thread = randomUUID(), offset = requests.length;
    script.push(tool("solve_schedule", { layoutPreset: "333", scene: "orundum", boxSource: "sample" }));
    const response = await send(thread, 0, [text("帮我排个333搓玉班，用示例干员")], { deepPlan: true });
    const stream = await response.text();
    assert.match(stream, /confirmationRequired/);
    assert.doesNotMatch(stream, /tool-approval-request|tool-approval-response/);
    assert.equal(requests.length - offset, 1);
    const cards = (await load(thread)).messages.at(-1).parts.filter(p => p.type === "tool-solve_schedule");
    assert.equal(cards.length, 1);
    assert.equal(cards[0].output.taskState, "pending");
    assert.equal(cards[0].output.proposal.layoutPreset, "333");
    assert.equal((await billing(response)).tool_points, 0);
  });

  await t.test("a read-only revision keeps its original task until the updated card is issued", async () => {
    const thread = randomUUID(), goal = text("排个333搓玉班，一天三换，开菲亚梅塔，用示例干员");
    script.push(tool("solve_schedule", { layoutPreset: "333", scene: "orundum", rotation: "abc_12_6_6",
      fiammettaEnable: true, boxSource: "sample" }));
    await (await send(thread, 0, [goal])).text();
    const original = (await load(thread)).messages[1].parts[0].output;
    const edit = text("改成一天两换，先看看配置，先别算");
    script.push(tool("preview_solve_defaults", { rotation: "abc_12_12_12" }), reply("改成两换，其他不变。"));
    const preview = await send(thread, 1, [goal, edit], { previousScheduleId: original.taskId });
    assert.match(await answerText(preview), /改成两换/);
    assert.ok(!requests.at(-1).tools.some(t => t.function.name === "solve_schedule"));
    const middle = (await load(thread)).messages;
    assert.equal(middle[1].parts[0].output.taskState, "pending");
    const previewRef = middle.at(-1).parts.find(p => p.type === "tool-preview_solve_defaults").output.previewRef;
    assert.ok(previewRef);
    script.push(tool("solve_schedule", {}));
    const accepted = await send(thread, 2, [...middle, text("就按这个来")], { previousSchedulePreview: true, previewRef });
    assert.match(await accepted.text(), /confirmationRequired/);
    const after = (await load(thread)).messages;
    assert.equal(after[1].parts[0].output.replaced, true);
    const current = after.at(-1).parts.find(p => p.type === "tool-solve_schedule").output;
    assert.deepEqual(current.proposal, { ...original.proposal, rotation: "abc_12_12_12" });
    assert.equal((await billing(accepted)).tool_points, 0);
  });

  await t.test("a missing orundum line cannot create a paid proposal or charge through an old card", async () => {
    const thread = randomUUID();
    const invalid = { layoutPreset: "153", scene: "orundum", boxSource: "sample" };
    script.push(tool("solve_schedule", invalid));
    const response = await send(thread, 0, [text("153搓玉排班，用示例干员")]);
    const stream = await response.text();
    assert.doesNotMatch(stream, /confirmationRequired|data-task-suspended/);
    assert.match(stream, /源石碎片.*开采协力/);
    assert.equal((await billing(response)).tool_points, 0);
    const { agentScope } = await import("./cloud.ts");
    const { propose } = await import("./tasks.ts");
    const old = await propose(pool, await agentScope(userId), thread, { ...invalid, gateway: true, points: rates.toolPoints });
    const before = await pool.query("SELECT count(*) FROM app.agent_run WHERE user_id=$1", [userId]);
    await assert.rejects(resumeTask(new globalThis.Request("http://localhost/api/agent/runs"), userId, old.taskId,
      { idempotencyKey: randomUUID(), decision: "confirm" }, randomUUID()),
      error => error.code === "AIC-REQ-1001" && /源石碎片.*开采协力/.test(error.message));
    assert.deepEqual((await pool.query("SELECT count(*) FROM app.agent_run WHERE user_id=$1", [userId])).rows, before.rows);
  });

  await t.test("unverifiable references require a fresh preview, not a guessed proposal", async () => {
    const thread = randomUUID(), goal = text("就按这个来");
    const invalid = "sp1." + "a".repeat(90);
    const start = requests.length;
    script.push(tool("preview_solve_defaults", { layoutPreset: "333" }), reply("我重新核对了配置，请确认。"));
    const response = await send(thread, 0, [goal], { previousSchedulePreview: true, previewRef: invalid });
    assert.match(await answerText(response), /重新核对/);
    for (const request of requests.slice(start)) {
      assert.ok(!JSON.stringify(request).includes(invalid));
      assert.ok(request.tools?.some(t => t.function.name === "preview_solve_defaults"));
      assert.ok(!request.tools.some(t => t.function.name === "solve_schedule"));
    }
    assert.equal((await pool.query("SELECT 1 FROM app.agent_task_run WHERE user_id=$1 AND thread_id=$2", [userId, thread])).rowCount, 0);
    assert.equal((await billing(response)).tool_points, 0);
  });

  await t.test("follow-ups resolve only this thread’s task and never restart a cancelled solve", async () => {
    const thread = randomUUID(), goal = text("帮我生成一个搓玉的排班");
    script.push(tool("solve_schedule", { layoutPreset: "243", boxSource: "sample", scene: "orundum" }));
    await (await send(thread, 0, [goal])).text();
    const previousScheduleId = (await load(thread)).messages[1].parts[0].output.taskId;
    const ask = async (id, version, question) => {
      script.push(reply("已收到问题"));
      const response = await send(id, version, [goal, text(question)], { previousScheduleId });
      assert.equal(await answerText(response), "已收到问题");
      return requests.at(-1);
    };
    const other = await ask(randomUUID(), 0, "如何换班");
    assert.doesNotMatch(other.messages[0].content, /上一轮待确认的排班方案/);
    const follow = await ask(thread, 1, "改成一天三换");
    assert.match(follow.messages[0].content, /上一轮待确认的排班方案.*"scene":"orundum"/);
    assert.ok(follow.tools.some(tool => tool.function.name === "solve_schedule"));
    await resumeTask(new globalThis.Request("http://localhost/api/agent/runs"), userId, previousScheduleId,
      { idempotencyKey: randomUUID(), decision: "cancel" }, randomUUID());
    const query = await ask(thread, 2, "一天赚六万龙门币可行吗");
    assert.match(query.messages[0].content, /上一轮排班已取消/);
    assert.doesNotMatch(query.messages[0].content, /上一轮待确认的排班方案/);
    assert.ok(!query.tools.some(tool => tool.function.name === "solve_schedule"));
    const tasks = await pool.query("SELECT state FROM app.agent_task_run WHERE user_id=$1 AND thread_id=$2 AND kind='schedule'", [userId,thread]);
    assert.deepEqual(tasks.rows, [{ state: "cancelled" }]);
  });

  await t.test("parallel SDK approval requests publish just one pending action", async () => {
    const thread = randomUUID(), offset = requests.length;
    const call = () => tool("solve_schedule", { layoutPreset: "333", scene: "orundum", boxSource: "sample" });
    script.push(parallel(call(), call()));
    const response = await send(thread, 0, [text("333搓玉排班，用示例干员")]);
    const stream = await response.text();
    assert.equal(requests.length - offset, 1);
    assert.equal(stream.match(/data-task-suspended/g)?.length, 1);
    assert.doesNotMatch(stream, /已有待确认的操作|tool-approval-request/);
    assert.equal((await load(thread)).messages.at(-1).parts.filter(p => p.type === "tool-solve_schedule").length, 1);
    assert.equal((await pool.query("SELECT 1 FROM app.agent_task_run WHERE user_id=$1 AND thread_id=$2", [userId, thread])).rowCount, 1);
    assert.equal((await billing(response)).tool_points, 0);
  });

  await t.test("an unconfigured knowledge source does not expose unavailable tools", async () => {
    const start = requests.length;
    script.push(tool("load_agent_skill", { id: "group:knowledge-rag" }), reply("暂时无法核实"));
    const response = await send(randomUUID(), 0, [text("请核实搓玉机制")]);
    assert.equal(await answerText(response), "暂时无法核实");
    assert.equal(requests.length, start + 2);
    for (const request of requests.slice(start)) {
      assert.ok(!request.tools.some(tool => ["kb_route", "kb_read"].includes(tool.function.name)));
    }
  });

  await t.test("internal tool activation alone is neither a delivered answer nor a debit", async () => {
    script.push(tool("load_agent_skill", { id: "group:calculators" }), reply(""));
    const response = await send(randomUUID(), 0, [text("看看这道题")]);
    const stream = await response.text();
    assert.doesNotMatch(stream, /load_agent_skill|group:calculators/);
    const { rows: [run] } = await pool.query("SELECT delivered,charged_points FROM app.agent_run WHERE id=$1",
      [response.headers.get("X-Agent-Run-Id")]);
    assert.equal(run.delivered, false);
    assert.equal(Number(run.charged_points), 0);
    assert.equal((await billing(response)).calls, 2);
  });

  await t.test("length continuation persists one answer and settles both measured calls in a single debit", async () => {
    const thread = randomUUID(), first = "贸易站接单后，", last = "交付赤金换取龙门币。";
    script.push({ ...reply(first), reason: "length" }, reply(last));
    const before = requests.length;
    const response = await send(thread, 0, [text("请说明贸易站的作用")]);
    assert.equal(await answerText(response), first + last);
    assert.equal(requests.length - before, 2);
    const continuation = requests.at(-1);
    assert.ok(!continuation.tools?.length);
    assert.equal(continuation.messages.at(-2).role, "assistant");
    assert.equal(continuation.messages.at(-2).content, first);
    const saved = await load(thread);
    assert.equal(saved.messages.length, 2);
    assert.deepEqual(saved.messages[1].parts, [{ type: "text", text: first + last }]);
    const runId = response.headers.get("X-Agent-Run-Id");
    const { rows } = await pool.query(`SELECT status,input_tokens,output_tokens,
      details ? 'continuationLimitPoints' AS continued FROM app.agent_model_call WHERE run_id=$1 ORDER BY step`, [runId]);
    assert.deepEqual(rows, [false, true].map(continued =>
      ({ status: "measured", input_tokens: 2400, output_tokens: 100, continued })));
    const bill = await billing(response);
    assert.equal(bill.state, "completed");
    assert.equal(bill.settlement, "settled");
    assert.equal(bill.debits, 1);
  });

  await t.test("unexpected provider EOF preserves the incomplete marker and reviews unknown usage without charging it", async () => {
    const thread = randomUUID(), partial = "这段回答只收到一部分";
    script.push({ ...reply(partial), disconnect: true });
    const response = await send(thread, 0, [text("请讲解订单类型")]);
    const stream = await response.text();
    assert.match(stream, /"answerStatus":"incomplete"/);
    assert.doesNotMatch(stream, /"finishReason":"stop"|"canContinue":true/);
    const bill = await billing(response);
    assert.equal(bill.state, "failed");
    assert.equal(bill.settlement, "needs_review");
    assert.equal(bill.calls, 1);
    assert.equal(bill.debits, 0);
    const runId = response.headers.get("X-Agent-Run-Id");
    const { rows: [usage] } = await pool.query(`SELECT input_tokens,output_tokens,points FROM app.agent_usage WHERE run_id=$1`, [runId]);
    assert.equal(usage.input_tokens, null);
    assert.equal(usage.output_tokens, null);
    assert.equal(Number(usage.points), 0);
    const saved = await load(thread);
    assert.deepEqual(saved.messages[1].parts, [{ type: "text", text: partial }]);
    assert.deepEqual(saved.messages[1].metadata, { answerStatus: "incomplete" });
  });

  await t.test("EOF before visible output is recoverable but an empty retry cannot replace the prior answer", async () => {
    const thread = randomUUID(), question = text("制造站产出什么？");
    const empty = async (version, options) => {
      script.push({ ...reply(""), disconnect: true });
      const response = await send(thread, version, [question], options);
      assert.match(await response.text(), /"answerStatus":"incomplete"/);
      assert.equal((await billing(response)).debits, 0);
    };
    await empty(0);
    const pending = await load(thread);
    assert.equal(pending.messages.length, 2);
    assert.deepEqual(pending.messages[1].parts, []);
    assert.deepEqual(pending.messages[1].metadata, { answerStatus: "incomplete" });
    const retry = { trigger: "regenerate-message" };
    script.push(reply("可生产作战记录。"));
    const successful = await send(thread, 1, [question], retry);
    assert.equal(await answerText(successful), "可生产作战记录。");
    const delivered = await load(thread);
    assert.equal(delivered.messages[1].metadata, undefined);
    assert.equal((await billing(successful)).debits, 1);
    await empty(2, retry);
    const restored = await load(thread);
    assert.equal(restored.cloudVersion, 3);
    assert.deepEqual(restored.messages, delivered.messages);
  });

  await t.test("delivered text with zero, partial or contradictory counts stays under review", async () => {
    for (const usage of [
      { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      { prompt_tokens: undefined, total_tokens: 100 },
      { completion_tokens: 0, total_tokens: 2400 },
      { total_tokens: 2501 },
    ]) {
      script.push({ ...reply("用量待核对"), usage });
      const response = await send(randomUUID(), 0, [text("测试回复")]);
      assert.equal(await answerText(response), "用量待核对");
      assert.deepEqual(await billing(response), { state: "completed", settlement: "needs_review", tool_points: 0, calls: 1, debits: 0 });
      const { rows: [bill] } = await pool.query(
        "SELECT status,input_tokens,metadata FROM app.agent_usage WHERE run_id=$1", [response.headers.get("X-Agent-Run-Id")]);
      assert.equal(bill.status, "completed_unsettled");
      assert.equal(bill.input_tokens, null);
      assert.equal(bill.metadata.settlement.duePoints, null);
      assert.equal(bill.metadata.settlement.unsettledPoints, null);
    }
  });

  await t.test("native Responses retains explicit zeros and rejects missing or conflicting usage", async () => {
    const priced = globalThis.structuredClone(policies);
    priced.rates.policy.models.find(rate => rate.provider === "riic-gpt").cacheWrite = "8";
    for (const [write, total, expected] of [[undefined, 2500, false], [0, 2500, true], [100, 2500, true], [0, 2501, false]]) {
      script.push({ ...reply("原生回执"), usage: { total_tokens: total, input_tokens_details: { cache_write_tokens: write } } });
      const response = await gatewayChat(new globalThis.Request("http://localhost/api/agent/chat"), userId, randomUUID(),
        { conversationId: randomUUID(), attemptId: randomUUID(), messages: [text("查看基建")], model: "gpt" }, null, undefined, priced);
      assert.equal(await answerText(response), "原生回执");
      const { rows: [call] } = await pool.query("SELECT cache_write_tokens FROM app.agent_model_call WHERE run_id=$1",
        [response.headers.get("X-Agent-Run-Id")]);
      assert.equal(call.cache_write_tokens, expected ? write : null);
      const charge = await billing(response);
      assert.equal(charge.settlement, expected ? "settled" : "needs_review");
      assert.equal(charge.debits, expected ? 1 : 0);
    }
  });

  await t.test("vision reserves each transmitted image, settles inclusive usage once and keeps files local", async () => {
    const { default: sharp } = await import("sharp");
    const { priceModelCall } = await import("../billing/rate-policy.ts");
    const question = text("请比较这两张图片");
    for (const background of ["red", "blue"]) {
      const bytes = await sharp({ create: { width: 32, height: 24, channels: 3, background } }).png().toBuffer();
      question.parts.push({ type: "file", mediaType: "image/png", url: "data:image/png;base64," + bytes.toString("base64") });
    }
    const start = requests.length;
    for (const model of ["deepseek", "glm"]) {
      await assert.rejects(send(randomUUID(), 0, [question], { model }), /不支持图片/);
    }
    assert.equal(requests.length, start);
    const thread = randomUUID();
    script.push({ ...reply("已比较两张图片"), usage: { input_tokens_details: { cached_tokens: 120, image_tokens: 700 } } });
    const response = await send(thread, 0, [question], { model: "gpt" });
    assert.equal(await answerText(response), "已比较两张图片");
    const sent = requests.at(-1);
    assert.equal(sent.model, "riic-gpt/gpt-6.1-sol");
    assert.equal(sent.reasoning.effort, "medium");
    assert.equal(sent.store, false);
    const images = sent.input.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.type === "input_image");
    assert.equal(images.length, 2);
    assert.ok(images.every(p => p.image_url.startsWith("data:image/png;base64,")));
    const { rows: [call] } = await pool.query(`SELECT status,details,input_tokens,cached_input_tokens,charged_rmb,created_at
      FROM app.agent_model_call WHERE run_id=$1`, [response.headers.get("X-Agent-Run-Id")]);
    assert.equal(call.status, "measured");
    assert.equal(call.input_tokens, 2400);
    assert.equal(call.cached_input_tokens, 120);
    assert.equal(call.details.budget.imageCount, 2);
    assert.equal(call.details.budget.imageTokensPerImage, models.models.find(m => m.id === "gpt").imageTokensPerImage);
    assert.equal(call.details.imageTokens, 700);
    assert.equal(Number(call.charged_rmb), Number(priceModelCall(rates, "riic-gpt", "gpt-6.1-sol",
      { inputTokens: 2400, cachedInputTokens: 120, outputTokens: 100 }, call.created_at).chargedRmb));
    assert.equal((await billing(response)).debits, 1);
    assert.doesNotMatch(JSON.stringify([await load(thread), call.details]), /base64|image_url/);

    // One point quantum short: no turn, call, debit or consumed retry key.
    const { budgetPoints } = await import("../billing/rate-policy.ts");
    const minimum = budgetPoints(rates, { ...call.details.budget, maxOutputTokens: 512 });
    const deniedThread = randomUUID(), options = { model: "gpt", attemptId: randomUUID() };
    const balance = async points => pool.query("UPDATE app.billing_wallet SET paid_points=$2 WHERE user_id=$1", [userId, points]);
    const wallet = async () => (await pool.query("SELECT paid_points,held_paid_points FROM app.billing_wallet WHERE user_id=$1", [userId])).rows[0];
    const saved = await wallet();
    try {
      await balance((minimum - 0.0001).toFixed(4));
      const before = await wallet(), count = requests.length;
      await assert.rejects(send(deniedThread, 0, [question], options), { code: "insufficient_points" });
      assert.equal(requests.length, count);
      assert.deepEqual(await wallet(), before);
      assert.equal(await load(deniedThread), undefined);
      assert.equal((await pool.query("SELECT 1 FROM app.agent_run WHERE user_id=$1 AND conversation_id=$2", [userId, deniedThread])).rowCount, 0);
      await balance(minimum);
      const prefix = "这两张图里，", tokens = call.details.budget.inputTokens;
      script.push({ ...reply(prefix), reason: "length", usage: {
        input_tokens: tokens, output_tokens: 512, total_tokens: tokens + 512,
      } });
      const accepted = await send(deniedThread, 0, [question], options);
      const partial = await accepted.text();
      assert.match(partial, /AGENT_INSUFFICIENT_POINTS/);
      assert.match(partial, /"canContinue":true/);
      assert.equal(requests.length, count + 1);
      assert.ok(requests.at(-1).max_output_tokens >= 512);
      assert.equal(Number((await wallet()).held_paid_points), 0);
      assert.equal((await billing(accepted)).debits, 1);

      // A top-up buys a new text-only output, preserving the same question
      // and assistant ID. Only one device may claim this version.
      const answer = (await load(deniedThread)).messages.at(-1);
      assert.deepEqual(answer.metadata, { answerStatus: "incomplete", canContinue: true });
      const resume = (text = prefix) => send(deniedThread, 1, [question], {
        model: "gpt", continueAnswer: { id: answer.id, text },
      });
      await assert.rejects(resume(), { code: "insufficient_points" });
      await balance(saved.paid_points);
      await assert.rejects(resume("被替换的原文"), { code: "AIC-DATA-8005" });
      assert.equal(requests.length, count + 1);
      script.push(reply("第二张更清楚。"));
      const [one, two] = await Promise.allSettled([resume(), resume()]);
      const success = one.status === "fulfilled" ? one : two, conflict = one === success ? two : one;
      assert.equal(success.status, "fulfilled");
      assert.equal(conflict.status, "rejected");
      assert.ok(["conversation_busy", "AIC-DATA-8005"].includes(conflict.reason.code));
      assert.equal(await answerText(success.value), "第二张更清楚。");
      assert.equal(requests.length, count + 2);
      assert.ok(!requests.at(-1).tools?.length);
      assert.ok(JSON.stringify(requests.at(-1).input.at(-2)).includes(prefix));
      assert.doesNotMatch(JSON.stringify(requests.at(-1).input), /input_image|base64/);
      const { rows: [resumedCall] } = await pool.query("SELECT details FROM app.agent_model_call WHERE run_id=$1",
        [success.value.headers.get("X-Agent-Run-Id")]);
      assert.equal(resumedCall.details.budget.imageCount ?? 0, 0);
      assert.equal((await billing(success.value)).debits, 1);
      const result = await load(deniedThread);
      assert.equal(result.cloudVersion, 2);
      assert.equal(result.messages.length, 2);
      assert.deepEqual(result.messages[1], { id: answer.id, role: "assistant",
        parts: [{ type: "text", text: prefix + "第二张更清楚。" }] });
    } finally { await balance(saved.paid_points); }

    // Same request and model, just one more input token than estimated.
    const input = call.details.budget.inputTokens + 1;
    script.push({ ...reply("核对完成"), usage: { input_tokens: input, total_tokens: input + 100,
      input_tokens_details: { cached_tokens: 120, image_tokens: input - 500 } } });
    const over = await send(randomUUID(), 0, [question], { model: "gpt" });
    assert.equal(await answerText(over), "核对完成");
    const { rows: [actual] } = await pool.query(`SELECT c.details,c.charged_rmb,c.created_at,r.charged_points
      FROM app.agent_model_call c JOIN app.agent_run r ON r.id=c.run_id WHERE c.run_id=$1`,
    [over.headers.get("X-Agent-Run-Id")]);
    assert.equal(actual.details.budget.inputTokens, input - 1);
    assert.equal(actual.details.budgetExceeded, true);
    const expected = priceModelCall(rates, "riic-gpt", "gpt-6.1-sol",
      { inputTokens: input, cachedInputTokens: 120, outputTokens: 100 }, actual.created_at);
    assert.equal(Number(actual.charged_rmb), Number(expected.chargedRmb));
    assert.deepEqual(await billing(over), { state: "completed", settlement: "settled", tool_points: 0, calls: 1, debits: 1 });
    assert.ok(Number(actual.charged_points) > 0);

    // If a complete, priced response exhausts its estimate, refusing the
    // next continuation must not waive the part above the original hold.
    script.push({ ...reply("已交付的部分。"), reason: "length", usage: { input_tokens: 150000, total_tokens: 150100 } });
    const stopped = await send(randomUUID(), 0, [question], { model: "gpt" });
    assert.match(await stopped.text(), /AGENT_USAGE_OVERRUN/);
    const { rows: [priced] } = await pool.query(`SELECT c.budget_points::float8 AS held,r.charged_points::float8 AS paid,r.delivered
      FROM app.agent_model_call c JOIN app.agent_run r ON r.id=c.run_id WHERE c.run_id=$1`, [stopped.headers.get("X-Agent-Run-Id")]);
    assert.ok(priced.delivered && priced.held < 9.018);
    assert.equal(priced.paid, 9.018);
    assert.deepEqual(await billing(stopped), { state: "failed", settlement: "settled", tool_points: 0, calls: 1, debits: 1 });

    script.push(reply("仅文本续聊"));
    const next = await send(thread, 1, [question, text("改用文字继续")], { model: "glm", images: "exclude" });
    assert.equal(await answerText(next), "仅文本续聊");
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /image_url|base64/);
    assert.equal((await billing(next)).debits, 1);
  });

  const thread = randomUUID();
  for (const [provider, modelId] of [["deepseek", "deepseek-v4.1-flash"], ["glm", "glm-5.3-flash"]]) {
    const direct = { model: getAgentModel({ provider, configured: true, model: modelId,
      baseURL: process.env.AGENT_GATEWAY_URL, apiKey: "isolated-loopback" }), selection: {
      ...models.models.find(row => row.id === provider), provider: "riic-" + provider, model: modelId,
      policyVersion: policies.models.id, protocol: "chat", vision: false, maxImages: 0,
    } };
    const attemptId = randomUUID();
    const body = { conversationId: randomUUID(), attemptId, model: provider, messages: [text("简单问题")] };
    const sendDirect = (input = body) => gatewayChat(new globalThis.Request("http://localhost/api/agent/chat"),
      userId, randomUUID(), input, null, undefined, policies, direct);
    script.push(reply("直连已核验回复"));
    const response = await sendDirect();
    const chunks = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
      .map(line => JSON.parse(line.slice(6)));
    assert.equal(chunks.filter(chunk => chunk.type === "text-delta").map(chunk => chunk.delta).join(""), "直连已核验回复");
    const charge = await billing(response);
    assert.equal(charge.state, "completed");
    assert.equal(charge.settlement, "settled");
    assert.equal(charge.calls, 1);
    assert.equal(charge.debits, 1);
    const { rows: [measured] } = await pool.query("SELECT provider,model,status,input_tokens,output_tokens FROM app.agent_model_call WHERE run_id=$1", [response.headers.get("X-Agent-Run-Id")]);
    assert.equal(measured.provider, "riic-" + provider);
    assert.equal(measured.model, modelId);
    assert.equal(measured.status, "measured");
    assert.equal(measured.input_tokens, 2400);
    assert.equal(measured.output_tokens, 100);
    const beforeDuplicate = requests.length;
    await assert.rejects(sendDirect());
    assert.equal(requests.length, beforeDuplicate);
    assert.equal((await billing(response)).debits, 1);

    assert.equal(requests.at(-1).stream_options?.include_usage, true);
    script.push(reply(""));
    const empty = await sendDirect({ ...body, attemptId: randomUUID() });
    await empty.text();
    assert.equal((await billing(empty)).debits, 0);

    script.push({ ...reply("身份错误的回复不可交付"), member: "unexpected-model" });
    const rejected = await sendDirect({ ...body, attemptId: randomUUID() });
    const rejectedStream = await rejected.text();
    assert.ok(!rejectedStream.includes("身份错误的回复不可交付"));
    assert.doesNotMatch(rejectedStream, /"type":"text-delta"/);
    assert.match(rejectedStream, /"type":"error"/);
    const rejectedCharge = await billing(rejected);
    assert.equal(rejectedCharge.state, "failed");
    assert.equal(rejectedCharge.debits, 0);
    assert.equal(rejectedCharge.calls, 1);
    const { rows: [unconfirmed] } = await pool.query("SELECT status,input_tokens,output_tokens FROM app.agent_model_call WHERE run_id=$1", [rejected.headers.get("X-Agent-Run-Id")]);
    assert.equal(unconfirmed.status, "missing");
    assert.equal(unconfirmed.input_tokens, null);
    assert.equal(unconfirmed.output_tokens, null);
  }
  await t.test("a later choice cannot outlive its planning session before or after worker cleanup", async () => {
    const { agentScope } = await import("./cloud.ts");
    const { listThreads, readThread } = await import("./cloud-store.ts");
    const owner = await agentScope(userId);
    const id = randomUUID();
    const choose = async (version, prompt, options, planChoice) => {
      script.push(tool("request_plan_choice", { question: prompt, options }));
      const response = await send(id, version, [text(version ? "培养优先" : "结合库存和三日报表评估是否换布局并给培养顺序")],
        { deepPlan: true, planChoice });
      assert.match(await response.text(), /confirmationRequired/);
      const { rows: [task] } = await pool.query(`SELECT task_id,checkpoint->'proposal'->'cursor'->>'sessionId' AS session
        FROM app.agent_task_run WHERE thread_id=$1 AND user_id=$2 AND kind='choice' AND state='pending'`, [id, userId]);
      return task;
    };
    const first = await choose(0, "侧重哪个目标？", ["培养优先", "产量优先"]);
    await pool.query("UPDATE app.agent_task_run SET created_at=now()-interval '6 days' WHERE task_id=$1", [first.task_id]);
    const { rows: [session] } = await pool.query(`UPDATE app.agent_planning_session SET expires_at=now()+interval '1 day'
      WHERE id=$1 RETURNING expires_at`, [first.session]);
    const second = await choose(1, "优先哪位干员？", ["煌", "凯尔希"], { taskId: first.task_id, option: 0 });
    assert.equal(second.session, first.session);
    const card = thread => thread.messages.flatMap(m => m.parts).find(p => p.output?.taskId === second.task_id).output;
    const active = await load(id);
    assert.equal(card(active).taskState, "pending");
    assert.equal(card(active).expiresAt, session.expires_at.toISOString());
    const { resumeChoice } = await import("./plan-choice.ts");
    const { billingTransaction } = await import("../billing/agent-accounting.ts");
    const inFlight = await resumeChoice(pool, owner, id, { taskId: second.task_id, option: 0 });
    const count = requests.length;
    await pool.query("UPDATE app.agent_planning_session SET expires_at=now()-interval '1 day' WHERE id=$1", [first.session]);
    await assert.rejects(billingTransaction(tx => inFlight.consume(tx, randomUUID())), { status: 409 });
    for (const pruned of [false, true]) {
      if (pruned) await pool.query("DELETE FROM app.agent_planning_session WHERE id=$1", [first.session]);
      assert.equal(card(await load(id)).taskState, "unavailable");
      const thread = await readThread(pool, owner, id);
      assert.equal(card(thread).taskState, "unavailable");
      assert.deepEqual(thread.suspendedTasks, []);
      assert.equal((await listThreads(pool, owner, 5)).threads.find(item => item.id === id).hasSuspendedTask, false);
      await assert.rejects(send(id, 2, [text("煌")], { planChoice: { taskId: second.task_id, option: 0 } }),
        { code: "AIC-DATA-8005" });
      await assert.rejects(resumeTask(new globalThis.Request("http://localhost"), userId, second.task_id,
        { decision: "modify", patch: { option: 0 }, idempotencyKey: randomUUID() }, randomUUID()), { status: 409 });
      assert.equal(requests.length, count);
      assert.equal((await load(id)).cloudVersion, 2);
      assert.equal((await pool.query("SELECT 1 FROM app.agent_run WHERE user_id=$1 AND conversation_id=$2", [userId,id])).rowCount, 2);
    }
  });

  await t.test("a plan resumes in another process with the pinned cursor, budget and tool groups", async () => {
    const id = randomUUID(), start = requests.length;
    const goal = "结合库存和三日报表评估是否换布局并给培养顺序";
    const decision = { question: "侧重哪个目标？", options: ["培养优先", "产量优先"], basis: "培养与布局需要分阶段比较" };
    script.push(tool("request_plan_choice", decision));
    const response = await send(id, 0, [text(goal)]);
    const stream = await response.text();
    assert.match(stream, /confirmationRequired/);
    assert.doesNotMatch(stream, /"type":"error"/);
    assert.match(stream, /"workflowKind":"deep_planning_loop"/);
    assert.equal(requests.length, start + 1);
    const { rows: [saved] } = await pool.query(`SELECT t.task_id,t.checkpoint->'proposal'->'cursor' AS cursor,p.budget_points
      FROM app.agent_task_run t JOIN app.agent_planning_session p ON p.id=t.checkpoint->'proposal'->'cursor'->>'sessionId'
      JOIN app.checkpoints c ON c.thread_id=p.id AND c.checkpoint_id=t.checkpoint->'proposal'->'cursor'->>'checkpointId'
      WHERE t.user_id=$1 AND t.thread_id=$2 AND t.state='pending' AND t.kind='choice'`, [userId,id]);
    assert.ok(saved?.cursor);
    assert.ok(Number(saved.budget_points) > 0);
    assert.ok(saved.cursor.groups.includes("account-health"));
    assert.ok(saved.cursor.groups.includes("schedule-workflow"));
    assert.equal((await billing(response)).debits, 1);
    const planChoice = { taskId: saved.task_id, option: 0 };
    const body = { conversationId: id, attemptId: randomUUID(), messages: [text("第一项")], model: "deepseek",
      cloudScope: scope, cloudVersion: 1, planChoice };
    const previous = await pool.query("SELECT paid_points FROM app.billing_wallet WHERE user_id=$1", [userId]);
    try {
      await pool.query("UPDATE app.billing_wallet SET paid_points=0.0001 WHERE user_id=$1", [userId]);
      await assert.rejects(send(id, 1, body.messages, { planChoice, attemptId: body.attemptId }), { code: "insufficient_points" });
      assert.equal(requests.length, start + 1);
      assert.equal((await load(id)).cloudVersion, 1);
      assert.equal((await pool.query("SELECT state FROM app.agent_task_run WHERE task_id=$1", [saved.task_id])).rows[0].state, "pending");
    } finally { await pool.query("UPDATE app.billing_wallet SET paid_points=$2 WHERE user_id=$1", [userId, previous.rows[0].paid_points]); }
    script.push(reply("不应公开的草稿"), reply("恢复完成"));
    await promisify(execFile)(process.execPath, ["--experimental-transform-types",
      fileURLToPath(new URL("./plan-resume.fixture.mjs",import.meta.url)), JSON.stringify({ userId, body, policies })],
    { windowsHide: true, timeout: 30000 });
    assert.equal(requests.length, start + 3);
    assert.ok(requests[start + 1].tools.some(t => t.function.name === "analyze_daily_production"));
    assert.ok(requests[start + 1].tools.some(t => t.function.name === "preview_solve_defaults"));
    assert.ok(JSON.stringify(requests[start + 1].messages).includes(goal));
    assert.ok(JSON.stringify(requests[start + 1].messages).includes(decision.basis));
    assert.ok(JSON.stringify(requests[start + 1].messages).includes(decision.options[0]));
    assert.doesNotMatch(JSON.stringify(requests[start + 2]), /不应公开的草稿/);
    assert.doesNotMatch(JSON.stringify(await load(id)), /不应公开的草稿/);
    await assert.rejects(send(id, 2, [text("重复确认")], { planChoice }));
    assert.equal(requests.length, start + 3);
    const { rows: [totals] } = await pool.query(`SELECT count(DISTINCT r.id)::int AS runs,
      count(DISTINCT m.id)::int AS calls, count(DISTINCT l.reference_id)::int AS debits FROM app.agent_run r
      LEFT JOIN app.agent_model_call m ON m.run_id=r.id
      LEFT JOIN app.billing_ledger l ON l.reference_id=r.id AND l.kind='agent_settlement'
      WHERE r.planning_session_id=$1`, [saved.cursor.sessionId]);
    assert.deepEqual(totals, { runs: 2, calls: 3, debits: 2 });
  });
  const question = text("简单问题");
  let unlock;
  script.push({ ...reply("已在云端回复"), wait: new Promise(resolve => { unlock = resolve; }) });
  const first = await send(thread, 0, [question]);
  try {
    assert.deepEqual((await load(thread)).messages, [question], "question committed before the first token");
    await first.body.cancel();
  } finally { unlock(); }
  for (let i = 0; i < 100 && (await load(thread)).messages.length < 2; i++) await delay(40);
  assert.equal((await load(thread)).messages[1].parts[0].text, "已在云端回复");
  const before = requests.length;
  await assert.rejects(send(thread, 0, [text("过时的设备")]), /其他设备/);
  assert.equal(requests.length, before, "stale version rejected before the provider");
  script.push(reply("重新生成"));
  const retry = await send(thread, 1, [question], { trigger: "regenerate-message" });
  await retry.text();
  assert.equal((await load(thread)).messages.length, 2);
  assert.equal((await load(thread)).messages[1].parts[0].text, "重新生成");

  script.push(reply("续聊"));
  const races = await Promise.allSettled([send(thread, 2, [text("设备一")]), send(thread, 2, [text("设备二")])]);
  assert.equal(races.filter(r => r.status === "fulfilled").length, 1);
  await races.find(r => r.status === "fulfilled").value.text();
  assert.equal((await load(thread)).messages.length, 4);
  assert.equal((await load(thread)).cloudVersion, 3);
  assert.equal(script.length, 0);

  await t.test("the model stops seeing a forgotten preference on the deletion turn and across new threads", async () => {
    const ask = async content => {
      script.push(reply("收到"));
      const response = await send(randomUUID(), 0, [text(content)]);
      const answer = await response.text();
      assert.ok(!answer.includes('"type":"error"'), answer);
      return requests.at(-1).messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    };
    await ask("我平时不允许两发电，不接受搓玉");
    const advice = await ask("今天怎么安排");
    assert.match(advice, /"allow_two_power_plant":\{"value":"no"/);
    assert.match(advice, /"orundum_farming":\{"value":"no"/);
    const forgotten = await ask("忘记我的搓玉偏好");
    assert.doesNotMatch(forgotten, /"orundum_farming"/);
    assert.match(forgotten, /"allow_two_power_plant"/);
    await ask("平时不接受搓玉");
    assert.doesNotMatch(await ask("接下来怎么排"), /"orundum_farming"/);
    await ask("记住我偏好搓玉");
    assert.match(await ask("下次如何调整"), /"orundum_farming":\{"value":"yes"/);
    assert.doesNotMatch(await ask("忘记我的所有偏好"), /"allow_two_power_plant"|"orundum_farming"/);
  });

  await t.test("SDK sees a requested group on the next step and runs a real recruitment calculation", async () => {
    const offset = requests.length;
    script.push(tool("load_agent_skill", { id: "group:calculators" }),
      tool("calculate_recruitment", { tags: ["快速复活"], minutes: 540 }), reply("已核对公招词条"));
    const response = await send(randomUUID(), 0, [text("帮我核对这组词条")]);
    const answer = await response.text();
    assert.ok(!answer.includes('"type":"error"'), answer);
    assert.doesNotMatch(answer, /load_agent_skill|group:calculators/);
    const [initial, loaded, last] = requests.slice(offset);
    const names = request => request.tools.map(tool => tool.function.name);
    assert.doesNotMatch(initial.messages[0].content, /服务端排班依据|netGoldBars/);
    assert.deepEqual(names(initial).sort(), ["load_agent_skill", "query_skills", "resolve_operator"]);
    // Measure the SDK's HTTP payload before activation. The 871e7259 baseline
    // used 10,075 UTF-16 units for rules/descriptions and 20,666 with schemas.
    const system = initial.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
    assert.ok(system.length > 0);
    const descriptions = initial.tools.reduce((sum, tool) => sum + tool.function.description.length, 0);
    assert.ok(system.length + descriptions <= 10_075 / 2, "normal-turn instructions exceed half the baseline");
    assert.ok(system.length + JSON.stringify(initial.tools).length <= 20_666 / 2, "tool schemas exceed half the baseline");
    assert.ok(names(loaded).includes("calculate_recruitment"));
    assert.ok(!names(loaded).includes("solve_schedule"));
    const result = last.messages.at(-1);
    assert.equal(result.role, "tool");
    const payload = JSON.parse(result.content);
    assert.ok(payload.results.length > 0);
    assert.ok(payload.results.some(choice => choice.tags.includes("快速复活")));
    assert.equal(payload.ownershipKnown, false);
    assert.equal((await billing(response)).calls, 3);
  });

  await t.test("published rules, selected persona and on-demand guidance reach the model in separate layers", async () => {
    const resources = { id: randomUUID(), policy: {
      schema: 1, systemPrompt: "后台补充守则", defaultPersona: "默认人格", personas: [],
      skills: [
        { id: "team", title: "组合", purpose: "核对组合条件", content: "先查技能原文，再读条件", enabled: true },
        { id: "old", title: "停用任务", purpose: "隐藏指引", content: "未发布内容", enabled: false },
      ],
      knowledge: { version: "test", policy: "资料优先级", files: [] },
    } };
    script.push(reply("你好，博士。"));
    await (await send(randomUUID(), 0, [text("你好")], {}, resources)).text();
    const neutral = requests.at(-1).messages[0].content;
    assert.match(neutral, /后台补充守则/);
    assert.match(neutral, /统一回答约束/);
    assert.doesNotMatch(neutral, /表达风格|默认人格|资料优先级|核对组合条件/);

    const start = requests.length;
    const answer = "博士，先看这两位干员的配合条件。";
    script.push(tool("load_agent_skill", { id: "team" }), reply(answer));
    const response = await send(randomUUID(), 0, [text("基建技能组合如何判断？")], {}, resources, "用工程师的口吻");
    assert.equal(await answerText(response), answer);
    const [initial, final] = requests.slice(start);
    const system = initial.messages[0].content;
    assert.match(system, /后台补充守则[\s\S]*用工程师的口吻[\s\S]*资料优先级[\s\S]*team（组合）：核对组合条件[\s\S]*统一回答约束/);
    assert.doesNotMatch(system, /默认人格|隐藏指引|未发布内容|先查技能原文，再读条件/);
    assert.equal(JSON.parse(final.messages.at(-1).content).content, "先查技能原文，再读条件");
    assert.equal((await billing(response)).tool_points, 0);
  });

  await t.test("the original TS calculators, roster lookup and health reports reach the model", async () => {
    const resources = { id: randomUUID(), policy: {
      schema: 1, systemPrompt: "测试守则", defaultPersona: "", personas: [], skills: [],
      knowledge: { version: "test", policy: "按原文回答", files: [
        { path: "index/标题清单.md", content: "- `docs/operator.md` 干员" },
        { path: "docs/operator.md", content: "# 干员" },
        { path: "index/消歧字典.json", content: JSON.stringify({ operator_aliases: { 维娜: { targets: ["维娜·维多利亚"] } } }) },
      ] },
    } };
    const call = async (question, name, input) => {
      const start = requests.length;
      script.push(tool(name, input), reply("已核对"));
      const response = await send(randomUUID(), 0, [text(question)], {}, resources);
      assert.equal(await answerText(response), "已核对");
      const [initial, final] = requests.slice(start);
      assert.ok(initial.tools.some(t => t.function.name === name), name);
      assert.equal(final.messages.at(-1).role, "tool", name);
      assert.equal((await billing(response)).tool_points, 0);
      return JSON.parse(final.messages.at(-1).content);
    };
    const identity = await call("维娜是谁", "resolve_operator", { query: "维娜" });
    assert.equal(identity.operator.name, "维娜·维多利亚");
    assert.equal(identity.aliasSource, "available");
    assert.equal(identity.ownershipKnown, false);
    const mastery = await call("维娜从未专精到专三", "calculate_mastery", { targetOperator: "维娜", target: 3 });
    assert.equal(mastery.settings.current, 0);
    assert.equal(mastery.settings.bufferMinutes, 1);
    assert.equal(mastery.settingsSources.controlBonus, "默认值");
    assert.ok(mastery.simple.totalSeconds >= mastery.fast.totalSeconds && mastery.fast.totalSeconds > 0);
    assert.match(mastery.instructions, /关键换人操作/);
    assert.ok(mastery.warnings.some(w => w.code === "ownership_unknown"));
    const training = await call("维娜升精二60缺多少材料", "calculate_training",
      { operator: "维娜", targetElite: 2, targetLevel: 60 });
    assert.match(training.error, /森空岛|库存/);
    const diagnosis = await call("我的干员池里有维娜吗", "diagnose_account", { operators: ["维娜"] });
    assert.equal(diagnosis.operatorPool.isSample, true);
    const stock = await call("库存里有多少赤金", "analyze_stock_and_training", {});
    assert.equal(stock.dataSources.inventory.available, false);
    const reportDays = [51_000, 52_000, 53_000].map(lmd => ({ lmd, goldValue: 55_000, experience: 40_000 }));
    const production = await call("帮我读一下三日报表", "analyze_daily_production", { reportDays });
    assert.equal(production.dataSources.report.source, "conversation");
    assert.equal(production.dataSources.report.days, 3);
    const health = await call("做一次账号体检", "diagnose_account_health", { demand: { loginCadence: "daily" }, reportDays });
    assert.equal(health.dataSources.inventory.available, false);
    assert.equal(health.dataSources.report.source, "conversation");
    assert.ok(health.recommendation);
  });

  await t.test("gacha tools read only the caller's saved archives without solver charges or raw cloud cards", async t => {
    const { saveGachaArchive } = await import("../gacha-archive.ts");
    const other = randomUUID();
    const uid = String(Math.floor(Math.random() * 1e9) + 1e9);
    const otherUid = String(Number(uid) + 1);
    await pool.query('INSERT INTO public."user" (id,name,email) VALUES ($1,$1,$2)', [other, other + "@example.test"]);
    t.after(() => pool.query('DELETE FROM public."user" WHERE id=$1', [other]));
    const archive = {
      uid, nickname: "archive-owner", warnings: [], fetchedAt: new Date().toISOString(),
      records: ["煌", "凯尔希"].map((charName, i) => ({
        id: "draw-" + i, category: "classic", poolId: "CLASSIC_37_0_1", poolName: "中坚寻访",
        charId: ["char_017_huang", "char_003_kalts"][i], charName, stars: 6, isNew: false,
        timestamp: 1765100000000 + i * 10000, pos: 0,
      })),
    };
    const ask = async (model, question, name, input) => {
      const thread = randomUUID(), start = requests.length;
      script.push(tool(name, input), reply("已核对寻访档案"));
      const response = await send(thread, 0, [text(question)], { model });
      assert.equal(await answerText(response), "已核对寻访档案");
      const [initial, final] = requests.slice(start);
      const names = toolDefinitions(initial).map(t => t.name);
      assert.ok(names.includes("get_gacha_summary") && names.includes("query_gacha_records"));
      assert.ok(!names.includes("solve_schedule"));
      assert.equal((await billing(response)).tool_points, 0);
      const saved = (await load(thread)).messages[1].parts.find(p => p.type === "tool-" + name);
      assert.equal(saved.state, "output-available");
      assert.deepEqual([saved.input, saved.output], [{}, {}]);
      return lastToolOutput(final);
    };
    await saveGachaArchive(other, { ...archive, uid: otherUid, nickname: "other-owner" }, "import");
    const missing = await ask("deepseek", "查一下抽卡记录", "get_gacha_summary", {});
    assert.equal(missing.hasArchive, false);
    assert.deepEqual(missing.availableArchives, []);
    await saveGachaArchive(userId, archive, "import");
    const summary = await ask("glm", "我抽卡花了多少合成玉？", "get_gacha_summary", {});
    assert.equal(summary.uid, uid);
    assert.equal(summary.overview.totalDraws, 2);
    assert.equal(summary.overview.orundumEquivalent, 1200);
    const result = await ask("gpt", "我歪过凯尔希吗？", "query_gacha_records",
      { uid, groupBy: "pool", operatorName: "凯尔希", onlyOffBanner: true });
    assert.equal(result.totalMatched, 1);
    assert.deepEqual([result.items[0].draws, result.items[0].offCount], [2, 1]);
    const denied = await ask("deepseek", "查一下这个角色的寻访", "query_gacha_records", { uid: otherUid });
    assert.equal(denied.hasArchive, false);
    assert.deepEqual(denied.availableArchives, [{ uid, nickname: archive.nickname }]);
    assert.ok(!JSON.stringify(denied).includes("other-owner"));
  });

  await t.test("a gold follow-up verifies a stored schedule without running the solver again", async () => {
    const { agentScope } = await import("./cloud.ts");
    const { getAgentPlanArtifact, saveAgentPlanArtifact } = await import("./plan-artifact.ts");
    const { restoreAgentScheduleContext } = await import("./schedule-context-service.ts");
    const thread = randomUUID();
    const owner = await agentScope(userId);
    const plan = { diagnosticId: randomUUID(), plans: [], durationMs: 1 };
    const session = {
      operbox: [{ name: "private-box-never-forwarded" }],
      result: { contractVersion: 2, profile: {}, diagnosticId: plan.diagnosticId,
        schedule: { profile_key: "single_24", rotation_mode: "timed", execution_complete: true,
          daily_is_estimate: false, shifts: [{ index: 0, duration_hours: 24, rooms: [] }], drone_accounting: {},
          daily: {
            production: { pure_gold: 48000, equivalent_gold: 1500, lmd: 30000 },
            drone_production: { pure_gold: 500, lmd: 1000 },
          },
        } },
    };
    const save = roleScope => saveAgentPlanArtifact(pool, roleScope, plan, { layoutPreset: "243" }, session, thread);
    const id = await save(owner);
    const otherRole = await save([userId, owner[1], owner[2], randomUUID()]);
    const context = (conversation, refs) => restoreAgentScheduleContext(userId, conversation, refs);
    assert.equal(await getAgentPlanArtifact(id, randomUUID()), null);
    assert.equal((await context(randomUUID(), [id]).read()).available, false);
    assert.equal((await context(thread, [id, otherRole]).read()).available, false);
    assert.equal((await context(thread, []).read(id)).available, false);
    const verified = await context(thread, [id]).read();
    assert.equal(verified.goldBalance?.netGoldBars, 38);
    const offset = requests.length;
    script.push(tool("read_schedule", {}), reply("本方案每天净增 38 枚赤金"));
    const response = await send(thread, 0, [text("还剩多少赤金？")], { planArtifactIds: [id] });
    const answer = await answerText(response);
    const [initial, final] = requests.slice(offset);
    assert.ok(initial.tools.some(t => t.function.name === "read_schedule"));
    assert.doesNotMatch(JSON.stringify([initial, final]), /private-box-never-forwarded/);
    const { goldBalance, instructions } = JSON.parse(final.messages.at(-1).content);
    assert.match(instructions, /不再加无人机/);
    assert.equal(goldBalance.netGoldBars, 38);
    assert.equal(goldBalance.netGoldBarsWithDaily, 48);
    assert.match(answer, /38/);
    assert.equal((await billing(response)).tool_points, 0);
    await pool.query("UPDATE app.agent_plan_artifact SET expires_at=now()-interval '1 day' WHERE id=$1", [id]);
    assert.equal((await context(thread, [id]).read()).available, false);
  });

  await t.test("a stale device cannot replay preferences, and turning capture off still permits deletion", async () => {
    const { agentScope, prepareCloudTurn } = await import("./cloud.ts");
    const { editMemory, memories } = await import("./cloud-store.ts");
    const { billingTransaction } = await import("../billing/agent-accounting.ts");
    const owner = await agentScope(userId);
    const memory = async key => (await memories(pool, owner)).find(entry => entry.key === key);
    const old = await memory("layout");
    const saved = await editMemory(pool, owner, "layout", "243", old?.revision ?? 0);
    const id = randomUUID();
    const stale = await prepareCloudTurn(userId, id, text("记住我用252布局"), { cloudScope: scope, cloudVersion: 0 });
    await editMemory(pool, owner, "layout", null, saved);
    await assert.rejects(billingTransaction(stale.begin), { status: 409 });
    assert.equal((await memory("layout")).deleted, true);
    assert.equal(await load(id), undefined);
    const rotation = await memory("rotation");
    await editMemory(pool, owner, "rotation", "single_24", rotation?.revision ?? 0);
    const off = await editMemory(pool, owner, "memoryMode", "off", 0);
    for (const content of ["记住我用252布局", "删除我的换班节奏"]) {
      script.push(reply("收到"));
      await (await send(randomUUID(), 0, [text(content)])).text();
      assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /长期游戏偏好/);
    }
    assert.equal((await memory("rotation")).deleted, true);
    assert.equal((await memory("layout")).deleted, true);
    assert.equal(await editMemory(pool, owner, "memoryMode", "on", off), off + 1);
  });

  await t.test("resuming does not renew the initial wallet allowance or the 12-call limit", async () => {
    const { beginAgentRun, beginModelCall, finishModelCall, settleAgentRun, billingTransaction } =
      await import("../billing/agent-accounting.ts");
    const { bindPlanningSession } = await import("./plan-choice.ts");
    const { agentScope } = await import("./cloud.ts");
    const owner = await agentScope(userId);
    const thread = randomUUID();
    const bind = (id, resumed) => billingTransaction(async tx => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
      const run = await beginAgentRun({ userId, conversationId: thread, idempotencyKey: randomUUID(),
        requestHash: randomUUID(), rates: policies.rates, filterVersion: policies.filter.id }, tx);
      await bindPlanningSession(tx, owner, thread, run, id, resumed);
      return run;
    });
    const balance = async points => pool.query("UPDATE app.billing_wallet SET paid_points=$2 WHERE user_id=$1", [userId, points]);
    const expiredAllowance = randomUUID();
    await balance(0.01);
    const earlier = await bind(expiredAllowance, false);
    await settleAgentRun(earlier, "cancelled");
    await balance(100);
    const resumed = await bind(expiredAllowance, true);
    await assert.rejects(beginModelCall(resumed, 0, 4000, 2048), { code: "insufficient_points" });
    await settleAgentRun(resumed, "failed");
    const session = randomUUID();
    for (let phase=0; phase<2; phase++) {
      const run = await bind(session, phase > 0);
      for (let step=0; step<6; step++) {
        const call = await beginModelCall(run, step, 1000, 100);
        await finishModelCall({ id: call.id, provider: "riic-deepseek", model: "deepseek-v4.1-flash",
          usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 20 } });
      }
      await settleAgentRun(run, "cancelled");
    }
    const stopped = await bind(session, true);
    await assert.rejects(beginModelCall(stopped, 0, 1000, 100), { code: "step_limit" });
    await settleAgentRun(stopped, "failed");
    const { rows: [wallet] } = await pool.query("SELECT held_paid_points,held_monthly_points FROM app.billing_wallet WHERE user_id=$1", [userId]);
    assert.equal(Number(wallet.held_paid_points) + Number(wallet.held_monthly_points), 0);
  });

  await t.test("a parallel preview takes precedence over a premature approval and still gets a natural answer", async () => {
    for (const deepPlan of [false, true]) {
      const thread = randomUUID(), offset = requests.length;
      const proposal = { layoutPreset: "333", scene: "orundum", boxSource: "sample" };
      script.push(parallel(tool("solve_schedule", proposal), tool("preview_solve_defaults", proposal)));
      if (deepPlan) script.push(reply("private draft"));
      script.push(reply("博士，先看看三座贸易站的方案。"));
      const response = await send(thread, 0, [text("帮我排个333搓玉班")], { deepPlan });
      assert.equal(await answerText(response), "博士，先看看三座贸易站的方案。");
      const answer = (await load(thread)).messages.at(-1);
      assert.ok(answer.parts.some(p => p.type === "tool-preview_solve_defaults"));
      assert.ok(!answer.parts.some(p => p.type === "tool-solve_schedule"));
      assert.equal((await pool.query("SELECT 1 FROM app.agent_task_run WHERE user_id=$1 AND thread_id=$2", [userId, thread])).rowCount, 0);
      for (const request of requests.slice(offset + 1)) {
        const toolCalls = request.messages.flatMap(m => m.tool_calls ?? []);
        assert.deepEqual(toolCalls.map(c => c.function.name), ["preview_solve_defaults"]);
        assert.ok(!request.tools?.some(t => t.function.name === "solve_schedule"));
        assert.ok(!JSON.stringify(request).includes("private draft"));
      }
    }
  });

  await t.test("revocation clears the native graph, stale local choices and late consent writes", async () => {
    const { revokeAccountDataConsentAndPurgeCloudData } = await import("@riic/platform-server/workspace");
    const { accountConsentGeneration } = await import("@riic/platform-server/data-consent");
    const { propose } = await import("./tasks.ts");
    const { agentScope } = await import("./cloud.ts");
    const before = await accountConsentGeneration(pool, userId);
    const owner = await agentScope(userId);
    const { rows: plans } = await pool.query("SELECT id FROM app.agent_planning_session WHERE user_id=$1",[userId]);
    const ids = plans.map(p => p.id);
    const count = async table => (await pool.query("SELECT 1 FROM app." + table + " WHERE thread_id=ANY($1::text[])", [ids])).rowCount;
    assert.ok(await count("checkpoints"));
    assert.ok(await count("checkpoint_blobs"));
    assert.ok(await count("checkpoint_writes"));
    await revokeAccountDataConsentAndPurgeCloudData(userId);
    await acceptAccountDataConsent(userId, { termsAccepted: true, privacyAccepted: true,
      termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    assert.notEqual(await accountConsentGeneration(pool, userId), before);
    await assert.rejects(propose(pool, owner, randomUUID(), { layoutPreset: "243" }, { expectedGeneration: before }), /authorization changed/);
    for (const table of ["checkpoints", "checkpoint_blobs", "checkpoint_writes"]) assert.equal(await count(table), 0);
    for (const table of ["agent_thread", "agent_message", "agent_task_run", "agent_planning_session", "agent_user_memory"]) {
      assert.equal((await pool.query("SELECT 1 FROM app." + table + " WHERE user_id=$1", [userId])).rowCount, 0);
    }
  });
});
