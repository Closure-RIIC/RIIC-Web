import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { register, registerHooks } from "node:module";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";

register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
registerHooks({ resolve(id, ctx, next) {
  return id === "server-only" ? { shortCircuit: true, url: "data:text/javascript,export{}" } : next(id, ctx);
} });
const databaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL;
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

const text = content => ({ id: randomUUID(), role: "user", parts: [{ type: "text", text: content }] });
const reply = content => ({ delta: { content }, reason: "stop" });
function tool(name, input) {
  return { delta: { tool_calls: [{ index: 0, id: randomUUID(), type: "function",
    function: { name, arguments: JSON.stringify(input) } }] }, reason: "tool_calls" };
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
      const base = { id: randomUUID(), object: "chat.completion.chunk", created: 1, model: member };
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (step.wait) await step.wait;
      const send = data => res.write("data: " + JSON.stringify({ ...base, ...data }) + "\n\n");
      send({ choices: [{ index: 0, delta: step.delta, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: step.reason }],
        usage: { prompt_tokens: 2400, completion_tokens: 100, total_tokens: 2500 } });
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
  const send = (thread, version, messages, options) => gatewayChat(new globalThis.Request("http://localhost/api/agent/chat"),
    userId, randomUUID(), { conversationId: thread, attemptId: randomUUID(), messages, model: "deepseek",
      cloudScope: scope, cloudVersion: version, ...options }, null, undefined, policies);
  const load = async thread => (await readCloud(userId)).conversations.find(c => c.id === thread);
  const billing = async response => (await pool.query(`SELECT state,settlement,tool_points,
    (SELECT count(*)::int FROM app.agent_model_call WHERE run_id=r.id) AS calls,
    (SELECT count(*)::int FROM app.billing_ledger WHERE reference_id=r.id AND kind='agent_settlement') AS debits
    FROM app.agent_run r WHERE id=$1`, [response.headers.get("X-Agent-Run-Id")])).rows[0];

  for (const model of ["deepseek", "glm", "gpt"]) {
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
    assert.equal(card.output.restore, true);
    assert.ok(stream.includes(saved.messages[1].id), "same SDK message id on another device");
    const charge = await billing(response);
    assert.equal(charge.state, "completed");
    assert.equal(charge.settlement, "settled");
    assert.equal(charge.calls, 1, "no extra generation after interrupt");
    assert.equal(charge.debits, 1);
    assert.equal(Number(charge.tool_points), 0);
    assert.equal((await pool.query("SELECT 1 FROM app.agent_tool_charge WHERE run_id=$1", [response.headers.get("X-Agent-Run-Id")])).rowCount, 0);
  }

  const thread = randomUUID();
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
});
