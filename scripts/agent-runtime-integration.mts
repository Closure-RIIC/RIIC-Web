import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { DefaultChatTransport, readUIMessageStream, type UIMessage } from "ai";
import { getDatabasePool } from "@riic/platform-server/db";
import { defaultRatePolicy } from "../apps/arknights/src/server/billing/rate-policy.ts";
import { defaultModelPolicy } from "../apps/arknights/src/server/billing/model-policy.ts";
import { activeAgentPolicies, recoverAgentRuns } from "../apps/arknights/src/server/billing/agent-accounting.ts";
import { startHostAgentChat, resumeHostAgentRun, createHostModelRegistry } from "../apps/arknights/src/server/agent/host-runtime.ts";
import { claimTask, readPendingTask, readTaskStatus } from "../apps/arknights/src/server/agent/task-run.ts";
import { isTaskSuspendedPart } from "../apps/arknights/src/agent-response-layout.ts";

// Only run against a separately provisioned and marked, disposable, migrated database.
assert(process.env.AGENT_RUNTIME_TEST_DATABASE_URL && process.env.AGENT_RUNTIME_TEST_MARKER);
process.env.DATABASE_URL = process.env.AGENT_RUNTIME_TEST_DATABASE_URL;
process.env.AGENT_GATEWAY_ENABLED = "1";
process.env.AGENT_GATEWAY_KEY = "local-test";
process.env.AGENT_GATEWAY_MODELS = "deepseek,glm,gpt";
const pool = getDatabasePool();
const { rows: [identity] } = await pool.query(`SELECT current_setting('riic.agent_test_marker', true) AS marker,
  has_database_privilege(current_database(),'CREATE') AS can_create`);
assert.equal(identity.marker, process.env.AGENT_RUNTIME_TEST_MARKER);
assert.equal(identity.can_create, false);
const userId = process.argv[2] ?? randomUUID();
const conversationId = "integration-" + userId;
const request = new Request("http://localhost/api/agent/chat", { method: "POST" });
const input = { request, userId, conversationId, requestId: randomUUID() };

async function decode(response: Response, message?: UIMessage) {
  assert.equal(response.status, 200);
  const transport = new DefaultChatTransport({ fetch: async () => response });
  const stream = await transport.sendMessages({
    trigger: "submit-message", chatId: conversationId, messages: [], messageId: undefined, abortSignal: undefined,
  });
  let final: UIMessage | undefined;
  for await (const update of readUIMessageStream({ stream, message, terminateOnError: true })) final = update;
  assert(final);
  return final;
}

async function start() {
  const response = await startHostAgentChat({
    ...input, attemptId: randomUUID(), model: "deepseek", pageContext: null, personaContent: "TEST_PERSONA",
    messages: [{ role: "user", id: "question", parts: [{ type: "text", text: "帮我排班" }] }],
  });
  return decode(response);
}

const primary = "riic-deepseek/deepseek-v4.1-flash";
const bodies: Array<{ model: string; reasoning_effort?: string; messages: unknown[]; max_tokens?: number; max_completion_tokens?: number; tools?: unknown[] }> = [];
function member(id?: string) { return id && id !== "group/riic-agent" ? id : primary; }
let continuationSegment = 0;
const gateway = createServer(async (req, res) => {
  if (req.url?.startsWith("/v1/magpie/route")) {
    const model = member(bodies.at(-1)?.model);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ route: { id: bodies.length, time: new Date().toISOString(), model, tries: [{ model, status: 200, done: true }] } }));
    return;
  }
  if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
  let raw = "";
  for await (const part of req) raw += part;
  const body = JSON.parse(raw);
  bodies.push(body);
  const model = member(body.model);
  const segment = JSON.stringify(body.messages).includes("TEST_LONG_TEXT") ? ++continuationSegment : 0;
  const initial = !segment && !body.messages.some((message: {role: string}) => message.role === "tool");
  const delta = segment ? { role: "assistant", content: ["第一段", "第二段", "第三段"][segment - 1] } : initial ? { role: "assistant", tool_calls: [{
    index: 0, id: "solve-test", type: "function", function: {
      name: "solve_schedule", arguments: JSON.stringify({ layoutPreset: "243", boxSource: "sample", rotation: "abc_12_12_12", scene: "balanced" }),
    },
  }] } : { role: "assistant", content: "排班已完成" };
  const id = randomUUID();
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const reason = initial ? "tool_calls" : segment && segment < 3 ? "length" : "stop";
  for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: reason }]) {
    res.write("data: " + JSON.stringify({ id, model, choices: [choice], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
      ...(initial && model.startsWith("riic-gpt/") ? { prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 12 } } : {}),
    } }) + "\n\n");
  }
  res.end("data: [DONE]\n\n");
});

async function exercise() {
  const policy = defaultModelPolicy();
  policy.models[2].maxImages = 0;
  const registry = createHostModelRegistry(policy);
  assert.equal(registry.get("gpt").capabilities.vision, false);
  assert.equal(registry.get("gpt").reasoningEffort, "medium");
  assert.equal(registry.get("gpt").contextWindow, 400_000);
  assert.equal(registry.get("glm").capabilities.vision, false);
  assert.equal(registry.get("deepseek").protocol, "chat");
  await pool.query('INSERT INTO public."user" (id,name,email) VALUES ($1,$1,$2)', [userId, userId + "@example.invalid"]);
  await pool.query("INSERT INTO app.billing_wallet (user_id,paid_points) VALUES ($1,5000)", [userId]);
  await pool.query(`INSERT INTO app.agent_policy_version (id,kind,version,status,payload)
    VALUES ('rates:integration','rates',1,'active',$1) ON CONFLICT DO NOTHING`, [JSON.stringify(defaultRatePolicy("1.2"))]);

  // The child exits before either resume starts. No in-memory task state survives.
  const child = await promisify(execFile)(process.execPath, [...process.execArgv, process.argv[1], userId], { windowsHide: true });
  const message: UIMessage = JSON.parse(child.stdout.trim().split("\n").at(-1)!);
  const card = message.parts.filter(isTaskSuspendedPart)[0]?.data;
  assert(card?.previews?.["243/balanced"]?.some(line => line.includes("制造站")));
  const runId = card.taskRunId;
  const state = async (id = runId) => (await pool.query(`SELECT t.status, r.state, r.settlement, r.tool_points, t.decisions,
    (SELECT count(*)::int FROM app.agent_tool_charge WHERE run_id=t.id) AS charges,
    (SELECT count(*)::int FROM app.agent_plan_artifact WHERE user_id=t.user_id) AS artifacts,
    (SELECT count(*)::int FROM app.billing_ledger WHERE reference_id=t.id AND kind='agent_settlement') AS settlements,
    (SELECT count(*)::int FROM agent_langgraph.checkpoints WHERE thread_id=t.id) AS checkpoints
    FROM app.agent_task_run t JOIN app.agent_run r ON r.id=t.id WHERE t.id=$1`, [id])).rows[0];
  const pending = await state();
  assert.deepEqual((await readTaskStatus(runId, userId)).suspended, card);
  assert.equal(pending.status, "suspended");
  assert.equal(pending.charges, 0);
  assert.equal(pending.artifacts, 0);
  assert(pending.checkpoints > 0);
  await pool.query("UPDATE app.agent_run SET created_at=now()-interval '1 hour' WHERE id=$1", [runId]);
  await recoverAgentRuns();
  assert.equal((await state()).state, "suspended");
  const resume = { decision: "modify" as const, toolCallId: card.toolCallId, idempotencyKey: randomUUID(), patch: { rotation: "main_backup_12_12" } };
  const options = { ...input, runId, resume };
  const errorCode = (code: string) => (e: unknown) => e instanceof Error && "code" in e && e.code === code;
  await assert.rejects(readTaskStatus(runId, randomUUID()), errorCode("AIC-DATA-8004"));
  await assert.rejects(resumeHostAgentRun({ ...options, userId: randomUUID() }), errorCode("AIC-DATA-8004"));
  await assert.rejects(resumeHostAgentRun({ ...options, resume: { ...resume, patch: { rotation: "invalid" } } }), errorCode("AIC-REQ-1001"));
  await pool.query("UPDATE app.billing_wallet SET paid_points=held_paid_points WHERE user_id=$1", [userId]);
  await assert.rejects(resumeHostAgentRun(options), errorCode("AIC-BILLING-4101"));
  assert.deepEqual(await state(), pending);
  await pool.query("UPDATE app.billing_wallet SET paid_points=5000 WHERE user_id=$1", [userId]);
  const attempts = await Promise.allSettled([resumeHostAgentRun(options), resumeHostAgentRun(options)]);
  const accepted = attempts.filter(result => result.status === "fulfilled");
  assert.equal(accepted.length, 1);
  const rejected = attempts.find(result => result.status === "rejected");
  assert(rejected && errorCode("AIC-PLAN-3005")(rejected.reason));
  const result = await decode(accepted[0].value, message);
  assert.equal(result.id, message.id);
  assert.equal(result.parts.filter(isTaskSuspendedPart).length, 1);
  assert.equal(result.parts.filter(part => part.type === "tool-solve_schedule").length, 1);
  const solved = result.parts.find(part => part.type === "tool-solve_schedule" && "output" in part);
  assert(solved && "output" in solved && solved.output && typeof solved.output === "object", JSON.stringify(result.parts.map(p => p.type)));
  const output = solved.output as { solved?: boolean; error?: string; workbenchSession?: { rotationProfile: string } };
  assert.equal(output.solved, true, output.error);
  assert.equal(output.workbenchSession?.rotationProfile, "main_backup_12_12");
  const restored = await readTaskStatus(runId, userId);
  assert.equal(restored.status, "completed");
  assert.deepEqual(restored.decisions, [{ actionId: card.toolCallId, decision: "modify", patch: resume.patch }]);
  assert.equal(restored.outputs.length, 1);
  assert.equal(restored.outputs[0].toolCallId, card.toolCallId);
  assert.equal(restored.outputs[0].output.artifactId, (solved.output as { artifactId: string }).artifactId);
  assert.equal(restored.outputs[0].output.workbenchSession.rotationProfile, "main_backup_12_12");
  await assert.rejects(resumeHostAgentRun(options), errorCode("AIC-PLAN-3005"));
  const final = await state();
  assert.equal(final.status, "completed");
  assert.equal(final.settlement, "settled");
  assert.deepEqual([final.tool_points, final.charges, final.artifacts, final.settlements, final.decisions.length, final.checkpoints], [1, 1, 1, 1, 1, 0]);
  assert.equal(bodies.length, 2);
  assert(JSON.stringify(bodies[1]).includes("TEST_PERSONA"));
  console.log("PASS restart, rejected inputs, credit retry, concurrent resume, solver, delivery and settlement");
  for (const action of ["cancel", "expire", "crash"]) {
    const initial = await start();
    const next = initial.parts.filter(isTaskSuspendedPart)[0]?.data;
    assert(next);
    const id = next.taskRunId;
    const decision = { ...resume, idempotencyKey: randomUUID(), toolCallId: next.toolCallId };
    const followup = { ...input, runId: id, resume: decision };
    const calls = bodies.length;
    await assert.rejects(start(), errorCode("conversation_busy"));
    if (action === "cancel") {
      await decode(await resumeHostAgentRun({ ...followup, resume: {
        idempotencyKey: randomUUID(), decision: "cancel", toolCallId: next.toolCallId,
      } }), initial);
    } else if (action === "expire") {
      await pool.query("UPDATE app.agent_task_run SET expires_at=now()-interval '1 second' WHERE id=$1", [id]);
      assert.equal((await readTaskStatus(id, userId)).status, "expired");
      await assert.rejects(resumeHostAgentRun(followup), errorCode("AIC-PLAN-3005"));
    } else {
      await claimTask(id, await readPendingTask(id, userId, true), decision, next);
      await pool.query("UPDATE app.agent_run SET heartbeat_at=now()-interval '16 minutes' WHERE id=$1", [id]);
    }
    await recoverAgentRuns();
    await recoverAgentRuns();
    const after = await state(id);
    assert.equal(after.status, action === "crash" ? "failed" : "cancelled");
    assert.equal(after.settlement, "settled");
    assert.equal(after.tool_points, 0);
    assert.equal(after.checkpoints, 0);
    assert.equal(after.artifacts, 1);
    assert.equal(bodies.length, calls);
    const wallet = (await pool.query("SELECT held_paid_points::float AS held FROM app.billing_wallet WHERE user_id=$1", [userId])).rows[0];
    assert.equal(wallet.held, 0);
    const charges = await pool.query("SELECT status FROM app.agent_tool_charge WHERE run_id=$1", [id]);
    assert.deepEqual(charges.rows, action === "crash" ? [{ status: "failed" }] : []);
    await assert.rejects(resumeHostAgentRun(followup), errorCode("AIC-PLAN-3005"));
    console.log("PASS " + action + " releases wallet and checkpoints without executing solver or model");
  }
  const long = await decode(await startHostAgentChat({
    ...input, attemptId: randomUUID(), model: "deepseek", pageContext: null, personaContent: null,
    messages: [{ role: "user", id: "long", parts: [{ type: "text", text: "TEST_LONG_TEXT" }] }],
  }));
  assert.equal(long.parts.filter(p => p.type === "text").map(p => p.text).join(""), "第一段第二段第三段");
  const { rows: calls } = await pool.query(
    `SELECT c.details,c.status,c.budget_points,r.charged_points,r.settlement
     FROM app.agent_model_call c JOIN app.agent_run r ON r.id=c.run_id WHERE c.run_id=$1 ORDER BY c.step`, [long.id]);
  assert.equal(calls.length, 3);
  assert(calls.every(c => c.status === "measured" && c.settlement === "settled"));
  assert(!calls[0].details.continuationLimitPoints);
  assert(calls[1].details.continuationLimitPoints > 0);
  assert(!calls[2].details.continuationLimitPoints);
  assert(Number(calls[2].charged_points) <= calls[1].details.continuationLimitPoints);
  const lastCap = calls[2].details.budget.maxOutputTokens;
  assert(lastCap > 0 && lastCap < calls[1].details.budget.maxOutputTokens);
  assert.equal(bodies.at(-1)?.max_tokens ?? bodies.at(-1)?.max_completion_tokens, lastCap);
  assert(bodies.slice(-2).every(b => !b.tools?.length));
  console.log("PASS 3 segments, measured usage and bounded continuation cap", lastCap);
  const policies = await activeAgentPolicies();
  const gpt = policies.models.policy.models.find(row => row.id === "gpt")!;
  gpt.enabled = true;
  gpt.imageTokensPerImage = 12000;
  policies.rates.policy.models.push({ provider: "riic-gpt", model: "gpt-6.1-sol", currency: "USD",
    exchangeRate: "7", input: "5", cachedInput: "1", cacheWrite: "6", output: "15" });
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  for (const selected of ["glm", "gpt"]) {
    const parts: UIMessage["parts"] = [{ type: "text", text: "帮我排班" }];
    if (selected === "gpt") parts.push({ type: "file", mediaType: "image/png", url: png });
    const initial = await decode(await startHostAgentChat({
      ...input, attemptId: randomUUID(), model: selected, pageContext: null, personaContent: null, policies,
      messages: [{ role: "user", id: "ask", parts }],
    }));
    const awaiting = initial.parts.filter(isTaskSuspendedPart)[0]?.data;
    assert(awaiting);
    assert.equal((await state(awaiting.taskRunId)).charges, 0);
    assert(bodies.at(-1)?.model.startsWith("riic-" + selected + "/"));
    if (selected === "gpt") {
      assert.equal(bodies.at(-1)?.reasoning_effort, "medium");
      assert(JSON.stringify(bodies.at(-1)?.messages).includes("image_url"));
    }
    const run = awaiting.taskRunId;
    await decode(await resumeHostAgentRun({ ...input, runId: run, resume: {
      decision: "confirm", toolCallId: awaiting.toolCallId, idempotencyKey: randomUUID(),
    } }), initial);
    const settled = await state(run);
    assert.equal(settled.status, "completed");
    assert.equal(settled.tool_points, 1);
    assert.equal(settled.settlements, 1);
    const { rows: usage } = await pool.query("SELECT details,cache_write_tokens,provider FROM app.agent_model_call WHERE run_id=$1 ORDER BY step", [run]);
    assert.equal(usage.length, 2);
    assert(usage.every(call => call.provider === "riic-" + selected));
    if (selected === "gpt") {
      assert(usage[0].details.budget.inputTokens >= 12000 + 8192);
      assert.equal(usage[0].cache_write_tokens, 12);
      assert.equal(usage[1].cache_write_tokens, null);
      assert.equal(usage[1].details.reason, "cache_write_usage_missing");
    }
    console.log("PASS " + selected + " approval, verified route and single tool charge");
  }
  if (process.env.AGENT_RUNTIME_TEST_BROWSER === "1") {
    const { exerciseBrowser } = await import("./agent-runtime-browser.mts");
    await exerciseBrowser(pool);
  }
}

async function withLocalSolver(run: () => Promise<void>) {
  const cli = process.env.INFRA_CLI_PATH;
  assert(cli, "Set INFRA_CLI_PATH to a local infra-cli with HTTP support");
  const spool = await mkdtemp(join(tmpdir(), "riic-agent-solver-"));
  const child = spawn(cli, ["http-serve", "--bind", "127.0.0.1:0", "--job-spool-dir", spool,
    ...(process.env.ARKNIGHTS_INFRA_DATA_DIR ? ["--data-dir", process.env.ARKNIGHTS_INFRA_DATA_DIR] : [])],
  { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  try {
    await once(child, "spawn");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && child.exitCode === null) {
      const url = /http:\/\/127\.0\.0\.1:\d+/.exec(stderr)?.[0];
      if (url) {
        process.env.INFRA_SOLVER_URL = url;
        await run();
        return;
      }
      await delay(50);
    }
    throw new Error("Solver did not start: " + stderr.slice(-500));
  } finally {
    if (child.pid && child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    await rm(spool, { recursive: true, force: true });
  }
}

try {
  if (process.argv[2]) console.log(JSON.stringify(await start()));
  else {
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
    const address = gateway.address();
    assert(address && typeof address === "object");
    process.env.AGENT_GATEWAY_URL = "http://127.0.0.1:" + address.port + "/v1";
    await withLocalSolver(exercise);
  }
} finally {
  gateway.close();
  await pool.end();
}
