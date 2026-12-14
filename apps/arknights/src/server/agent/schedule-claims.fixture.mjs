import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { URL } from "node:url";
import { schedulePreview } from "@riic/agent-tools-arknights/schedule";
import { activeAgentPolicies } from "../billing/agent-accounting.ts";
import { propose, decide, recoverTask, taskStatus } from "./tasks.ts";
import { scheduleRunner } from "./schedule-runner.ts";

export async function simulation() {
  const points = (await activeAgentPolicies()).rates.policy.toolPoints;
  const runner = scheduleRunner(async approved => ({
    points,
    input: {
      ...schedulePreview(approved), rotation: approved.rotation, boxSource: "sample",
      fiammettaEnable: false, sourceName: "fixture", operbox: [], dataOwnerTag: null,
    },
  }));
  // The external computation is simulated. Use the production claim, price,
  // accounting, projection, artifact and release paths against the test DB.
  runner.run = async ({ input }, key, signal, submitted) => {
    signal.throwIfAborted();
    await submitted("job-" + key.id);
    const production = { lmd: 30000, pure_gold: 48000, battle_records: 22400, originium_shards: 0, orundum: 0 };
    const drones = { ...production, lmd: 1000, pure_gold: 0, battle_records: 0 };
    return {
      diagnosticId: randomUUID(), durationMs: 1, trainingAdvice: null,
      profile: { layout_label: input.presetLabel, operbox_label: input.sourceName, summary: {} },
      schedule: { shifts: [], daily: { production, drone_production: drones } },
    };
  };
  return runner;
}

export async function verifyScheduleClaims({ pool, userId, getWallet }) {
  const { saveChoice, resumeChoice } = await import("./plan-choice.ts");
  const { billingTransaction } = await import("../billing/agent-accounting.ts");
  const runner = await simulation();
  const scope = [userId, "arknights", "official", "001"];
  const thread = randomUUID();
  const points = (await activeAgentPolicies()).rates.policy.toolPoints;
  const create = async () => {
    const pending = await propose(pool, scope, thread, { layoutPreset: "243", rotation: "single_24" });
    return { scope, thread, id: pending.taskId };
  };
  const expire = key => pool.query(
    "UPDATE app.agent_task_run SET lease_expires_at=now()-interval '1 minute' WHERE task_id=$1", [key.id]);
  const before = (await getWallet(userId)).totalPoints;
  const choice = await saveChoice(pool, scope, thread,
    {question:"选择目标", options:["经验","赤金"]}, ["diagnose_account"], []);
  const decision = {taskId: choice.taskId, option: 1};
  await assert.rejects(resumeChoice(pool, scope.with(3, "other"), thread, decision));
  await assert.rejects(resumeChoice(pool, scope, thread, { ...decision, option: 2 }));
  const resumed = await resumeChoice(pool, scope, thread, decision);
  assert.deepEqual(resumed.decisions, [{ question:"选择目标", selected:"赤金" }]);
  const winners = await Promise.allSettled([1,2].map(() => billingTransaction(tx => resumed.consume(tx, randomUUID()))));
  assert.equal(winners.filter(w => w.status === "fulfilled").length, 1);
  await assert.rejects(resumeChoice(pool, scope, thread, decision));
  const wait = await create();
  assert.equal((await getWallet(userId)).totalPoints, before);

  const approve = () => decide(pool, wait, {}, runner);
  await Promise.all([approve(), approve()]);
  const first = await approve();
  assert.equal(first.state, "completed");
  assert.equal(first.result.defaultsApplied.rotation, "single_24");
  assert.equal((await getWallet(userId)).totalPoints, before - points);
  assert.equal((await getWallet(userId)).reservedPoints, 0);

  const cancel = await create();
  assert.equal((await decide(pool, cancel, null, runner)).state, "cancelled");
  assert.equal((await decide(pool, cancel, {}, runner)).state, "cancelled");

  const crash = await create();
  const child = `
    import { register, registerHooks } from "node:module";
    register("../../../../../scripts/ts-path-loader.mjs", import.meta.url);
    registerHooks({resolve(id, ctx, next) {
      return id === "server-only" ? {shortCircuit:true, url:"data:text/javascript,export{}"} : next(id,ctx);
    }});
    const { simulation } = await import("./schedule-claims.fixture.mjs");
    const { decide } = await import("./tasks.ts");
    const { getDatabasePool } = await import("@riic/platform-server/db");
    const runner = await simulation();
    runner.run = async (_, key, signal, submitted) => {
      await submitted("job-" + key.id);
      process.exit(0);
    };
    await decide(getDatabasePool(), JSON.parse(process.argv[1]), {rotation:"main_backup_12_12"}, runner);
    throw Error("Expected exit after job submission");
  `;
  execFileSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", child, JSON.stringify(crash)],
    { cwd: new URL(".", import.meta.url), encoding: "utf8" });
  assert.equal((await taskStatus(pool, crash)).state, "running");
  assert.equal((await getWallet(userId)).reservedPoints, points);
  assert.equal(await recoverTask(pool, runner, crash), null);
  await expire(crash);
  const claims = await Promise.all([recoverTask(pool, runner, crash), recoverTask(pool, runner, crash)]);
  assert.equal(claims.filter(Boolean).length, 1);
  const replay = await decide(pool, crash, {}, runner);
  assert.equal(replay.result.defaultsApplied.rotation, "main_backup_12_12");
  assert.equal((await getWallet(userId)).totalPoints, before - 2 * points);

  // Roll back after artifact + settlement, then recover. Neither is visible
  // before the successful retry, and neither can be duplicated.
  const rollback = await create();
  const artifacts = async () => (await pool.query(
    "SELECT id FROM app.agent_plan_artifact WHERE user_id=$1", [userId])).rowCount;
  await assert.rejects(decide(pool, rollback, {}, {
    ...runner, commit: async (...args) => {
      await runner.commit(...args);
      throw new Error("lost commit");
    },
  }), /lost commit/);
  assert.equal(await artifacts(), 2);
  const pending = await getWallet(userId);
  assert.equal(pending.reservedPoints, points);
  assert.equal(pending.totalPoints + pending.reservedPoints, before - 2 * points);
  await expire(rollback);
  assert.equal((await recoverTask(pool, runner, rollback)).state, "completed");

  const late = await create();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const inFlight = decide(pool, late, {}, {
    ...runner, run: async (...args) => {
      const result = await runner.run(...args);
      started.resolve();
      await finish.promise;
      return result;
    },
  });
  await Promise.race([started.promise, inFlight.then(() => assert.fail("job never started"))]);
  assert.equal((await decide(pool, late, null, runner)).state, "cancelled");
  finish.resolve();
  assert.equal((await inFlight).state, "cancelled");
  const failed = await create();
  assert.equal((await decide(pool, failed, {}, {
    ...runner, run: async () => { throw new Error("solver unavailable"); },
  })).state, "failed");
  assert.equal(await artifacts(), 3);
  assert.equal((await getWallet(userId)).totalPoints, before - 3 * points);
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  assert.equal((await pool.query(
    "SELECT task_id FROM app.agent_task_run WHERE user_id=$1 AND (execution IS NOT NULL OR lease_owner IS NOT NULL)",
    [userId])).rowCount, 0);
}
