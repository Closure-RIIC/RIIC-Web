import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";
import { PRIVACY_VERSION, TERMS_VERSION } from "@riic/arknights-domain/legal-policy";
import { schedulePreview } from "@riic/agent-tools-arknights/schedule";
import { listenForTaskAvailability } from "@riic/platform-server/db/task-notifications";
import { activeAgentPolicies } from "../billing/agent-accounting.ts";
import { propose, decide, recoverDueTasks, recoverTask, recoverTaskCancellation, taskStatus, TaskRetryError, TaskStateConflict } from "./tasks.ts";
import { scheduleRunner } from "./schedule-runner.ts";

async function expectTaskNotice(pool, queue, action) {
  const notice = Promise.withResolvers();
  let connection;
  const stop = await listenForTaskAvailability(queue, notice.resolve, {
    connect: async () => { connection = await pool.connect(); return connection; }, reconnectDelayMs: 100,
  });
  let timeout;
  try {
    const channels = await connection.query("SELECT pg_listening_channels() AS channel");
    assert.deepEqual(channels.rows, [{ channel: queue === "plan" ? "plan_task_available" : "agent_schedule_cancellation" }]);
    const result = await action();
    timeout = setTimeout(() => notice.reject(new Error("No task wakeup after commit")), 3_000);
    await notice.promise;
    return result;
  } finally {
    clearTimeout(timeout);
    await stop();
  }
}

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
  const cancellations = [];
  runner.cancel = async (jobId, key) => { cancellations.push([jobId, key]); };
  const scope = [userId, "arknights", "official", "001"];
  const thread = randomUUID();
  const points = (await activeAgentPolicies()).rates.policy.toolPoints;
  const create = async (conversation = thread) => {
    const pending = await propose(pool, scope, conversation, { layoutPreset: "243", rotation: "single_24" });
    return { scope, thread: conversation, id: pending.taskId };
  };
  const expire = key => pool.query(
    "UPDATE app.agent_task_run SET lease_expires_at=now()-interval '1 minute' WHERE task_id=$1", [key.id]);
  const afterReceiptWindow = key => pool.query(
    "UPDATE app.agent_task_run SET updated_at=now()-interval '21 seconds',lease_expires_at=now() WHERE task_id=$1", [key.id]);
  const taskRow = async key => (await pool.query(
    "SELECT execution, checkpoint, lease_owner FROM app.agent_task_run WHERE task_id=$1", [key.id])).rows[0];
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

  const passive = await taskStatus(pool, wait, () => assert.fail("poll must not activate a pending job"));
  assert.equal(passive.state, "pending");
  assert.equal("due" in passive, false);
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

  const editable = await create();
  const replace = (target, rotation) => propose(pool, scope, target.thread,
    { layoutPreset: "333", rotation }, { replaces: target.id });
  const edited = await Promise.allSettled([replace(editable, "abc_12_6_6"), replace(editable, "abc_12_12_12")]);
  const successful = edited.filter(item => item.status === "fulfilled");
  assert.equal(successful.length, 1, "only one new card may replace the earlier one");
  assert.ok(edited.find(item => item.status === "rejected").reason instanceof TaskStateConflict);
  assert.equal((await decide(pool, editable, {}, runner)).state, "cancelled");
  assert.equal((await taskStatus(pool, editable)).replaced, true);
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  const replacement = { ...editable, id: successful[0].value.taskId };
  assert.equal((await taskStatus(pool, replacement)).state, "pending");
  await assert.rejects(replace({ ...replacement, thread: randomUUID() }, "single_24"));
  assert.equal((await taskStatus(pool, replacement)).state, "pending");
  await decide(pool, replacement, null, runner);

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
      if (process.argv[2] !== "lost") await submitted("job-" + key.id);
      process.exit(0);
    };
    await decide(getDatabasePool(), JSON.parse(process.argv[1]), {rotation:"main_backup_12_12"}, runner);
    throw Error("Expected exit after job submission");
  `;
  const submitAndExit = (key, receipt = "saved") => execFileSync(process.execPath,
    ["--experimental-transform-types", "--input-type=module", "-e", child, JSON.stringify(key), receipt],
    { cwd: new URL(".", import.meta.url), encoding: "utf8" });
  submitAndExit(crash);
  await assert.rejects(replace(crash, "single_24"));
  assert.equal((await taskStatus(pool, crash)).state, "running");
  const storedExecution = (await pool.query("SELECT execution FROM app.agent_task_run WHERE task_id=$1", [crash.id])).rows[0].execution;
  assert.equal(storedExecution.input.encryptedSchedule, 1);
  assert.equal(storedExecution.input.operbox, undefined);
  assert.equal((await taskStatus(pool, crash)).proposal.rotation, "main_backup_12_12");
  assert.equal((await getWallet(userId)).reservedPoints, points);
  assert.equal(await recoverTask(pool, runner, crash), null);
  await expire(crash);
  const claims = await Promise.all([recoverTask(pool, runner, crash), recoverTask(pool, runner, crash)]);
  assert.equal(claims.filter(Boolean).length, 1);
  const replay = await decide(pool, crash, {}, runner);
  assert.equal(replay.result.defaultsApplied.rotation, "main_backup_12_12");
  assert.equal((await getWallet(userId)).totalPoints, before - 2 * points);

  const cancelledAfterCrash = await create();
  submitAndExit(cancelledAfterCrash);
  assert.equal((await decide(pool, cancelledAfterCrash, null, runner)).state, "cancelled");
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  assert.deepEqual((await taskRow(cancelledAfterCrash)).execution, { jobId: "job-" + cancelledAfterCrash.id });
  await assert.rejects(recoverTaskCancellation(pool, {
    ...runner, cancel: async () => { throw new Error("solver temporarily offline"); },
  }, cancelledAfterCrash), /solver temporarily offline/);
  await recoverTaskCancellation(pool, runner, cancelledAfterCrash);
  assert.equal(cancellations.length, 0);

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
  await expire(cancelledAfterCrash);
  await recoverTaskCancellation(pool, runner, cancelledAfterCrash);
  assert.deepEqual(cancellations.shift(), ["job-" + cancelledAfterCrash.id, cancelledAfterCrash]);
  assert.equal((await taskRow(cancelledAfterCrash)).execution, null);
  assert.equal((await decide(pool, cancelledAfterCrash, {}, runner)).state, "cancelled");

  const byKey = await create();
  const beforeLostReceipt = (await getWallet(userId)).totalPoints;
  submitAndExit(byKey, "lost");
  await expectTaskNotice(pool, "plan", () => pool.query("SELECT pg_notify('plan_task_available', 'test')"));
  const cancelled = await expectTaskNotice(pool, "agentCancellation", () => decide(pool, byKey, null, runner));
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual((await taskRow(byKey)).execution, {}, "discard the Box but retain a cleanup marker");
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  assert.equal((await getWallet(userId)).totalPoints, beforeLostReceipt);
  let lookups = 0;
  const recovering = {
    ...runner, findJob: async key => { lookups++; assert.deepEqual(key, byKey); return { jobId: "job-" + key.id, active: true }; },
    run: async () => assert.fail("cleanup must not resubmit"),
  };
  await assert.rejects(recoverTaskCancellation(pool, {
    ...recovering, findJob: async () => { throw new Error("lookup unavailable"); },
  }, byKey), /lookup unavailable/, "try to find a live job immediately, before the grace period");
  assert.deepEqual((await taskRow(byKey)).execution, {});
  await expire(byKey);
  await assert.rejects(recoverTaskCancellation(pool, {
    ...recovering, cancel: async () => { throw new Error("offline"); },
  }, byKey), /offline/);
  assert.deepEqual((await taskRow(byKey)).execution, { jobId: "job-" + byKey.id });
  await expire(byKey);
  await Promise.all([1, 2].map(() => recoverTaskCancellation(pool, recovering, byKey)));
  assert.equal(lookups, 1, "a retry uses the recovered receipt");
  assert.deepEqual(cancellations.splice(0), [["job-" + byKey.id, byKey]]);
  assert.equal((await taskRow(byKey)).execution, null);
  assert.equal((await getWallet(userId)).totalPoints, beforeLostReceipt);

  const notAccepted = await create();
  assert.equal((await decide(pool, notAccepted, {}, {
    ...runner, run: async () => { throw new Error("lost connection"); },
  })).state, "failed");
  await recoverTaskCancellation(pool, { ...runner, findJob: async () => null }, notAccepted);
  assert.deepEqual((await taskRow(notAccepted)).execution, {}, "a quick lookup miss does not rule out an in-flight submission");
  await recoverTaskCancellation(pool, { ...runner, findJob: async () => assert.fail("premature second lookup") }, notAccepted);
  await afterReceiptWindow(notAccepted);
  await recoverTaskCancellation(pool, { ...runner, findJob: async () => null }, notAccepted);
  assert.equal((await taskRow(notAccepted)).execution, null);
  assert.equal((await taskStatus(pool, notAccepted)).state, "failed");
  assert.equal(cancellations.length, 0);
  assert.equal((await getWallet(userId)).totalPoints, beforeLostReceipt);

  const terminal = await create();
  await decide(pool, terminal, {}, { ...runner, run: async () => { throw new Error("lost response"); } });
  await recoverTaskCancellation(pool, {
    ...runner, findJob: async () => ({ jobId: "job-" + terminal.id, active: false }),
  }, terminal);
  assert.equal((await taskRow(terminal)).execution, null, "terminal receipt needs no second lookup");
  assert.equal(cancellations.length, 0);

  // The lookup may start before the solver registers the job, then finish
  // after the original request delivers its receipt. Never clear that receipt.
  const racing = await create();
  const racingJob = "job-" + racing.id;
  const racingResult = await decide(pool, racing, {}, {
    ...runner, run: async (_, key, signal, submitted, guard, beforeSubmit) => {
      await beforeSubmit();
      await decide(pool, racing, null, runner);
      await assert.rejects(beforeSubmit(), /ownership/);
      await expire(racing);
      await recoverTaskCancellation(pool, {
        ...runner, findJob: async () => {
          await assert.rejects(submitted(racingJob), /ownership/);
          return null;
        },
      }, racing);
      throw new Error("cancelled during submit");
    },
  });
  assert.equal(racingResult.state, "cancelled");
  assert.deepEqual((await taskRow(racing)).execution, { jobId: racingJob });
  await expire(racing);
  await recoverTaskCancellation(pool, runner, racing);
  assert.deepEqual(cancellations.splice(0), [[racingJob, racing]]);
  assert.equal((await taskRow(racing)).execution, null);
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  assert.equal((await getWallet(userId)).totalPoints, beforeLostReceipt);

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
  await recoverTaskCancellation(pool, runner, late);

  const aborting = await create();
  const solverStarted = Promise.withResolvers();
  let aborts = 0;
  const interrupted = decide(pool, aborting, {}, {
    ...runner, run: async (_, key, signal, submitted) => {
      await submitted("job-" + key.id);
      solverStarted.resolve();
      await new Promise((_, reject) => {
        const abort = () => { aborts++; reject(signal.reason); };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
      throw new Error("Cancelled solver must not return a result");
    },
  });
  await solverStarted.promise;
  await decide(pool, aborting, null, runner);
  assert.equal((await interrupted).state, "cancelled");
  assert.equal(aborts, 1);
  assert.equal((await decide(pool, aborting, {}, runner)).state, "cancelled");
  await recoverTaskCancellation(pool, runner, aborting);

  const inherited = await create();
  const oldOwnerReady = Promise.withResolvers();
  const newOwnerReady = Promise.withResolvers();
  const releaseNewOwner = Promise.withResolvers();
  let oldSubmissionError;
  let oldCancellationRan = false;
  const oldClaim = decide(pool, inherited, {}, {
    ...runner, run: async (_, key, _signal, submitted, withCancellation) => {
      await submitted("job-" + key.id);
      oldOwnerReady.resolve();
      await newOwnerReady.promise;
      await submitted("job-" + key.id).catch(error => { oldSubmissionError = error; });
      await withCancellation(async () => { oldCancellationRan = true; }, "job-" + key.id);
    },
  });
  await Promise.race([oldOwnerReady.promise, oldClaim.then(() => assert.fail("old claim never started"))]);
  await expire(inherited);
  const newClaim = recoverTask(pool, {
    ...runner, run: async (_, key, _signal, submitted) => {
      await submitted("job-" + key.id);
      newOwnerReady.resolve();
      await releaseNewOwner.promise;
    },
  }, inherited);
  await Promise.race([newOwnerReady.promise, newClaim.then(() => assert.fail("new claim never started"))]);
  const oldStatus = await oldClaim;
  releaseNewOwner.resolve();
  assert.equal((await newClaim).state, "failed");
  assert.equal(oldStatus.state, "running");
  assert.match(oldSubmissionError?.message, /Task ownership/);
  assert.equal(oldCancellationRan, false);
  const failed = await create();
  assert.equal((await decide(pool, failed, {}, {
    ...runner, run: async () => { throw new Error("solver unavailable"); },
  })).state, "failed");
  assert.equal(await artifacts(), 3);
  assert.equal((await getWallet(userId)).totalPoints, before - 3 * points);
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  const storedArtifact = (await pool.query("SELECT plan FROM app.agent_plan_artifact WHERE user_id=$1 LIMIT 1", [userId])).rows[0].plan;
  assert.equal(storedArtifact.encryptedSchedule, 1);
  assert.equal(storedArtifact.session, undefined);

  // A worker missing an older encryption key must not select the same oldest
  // lease on every poll or try to decrypt after the hard deadline.
  const unreadable = await create();
  submitAndExit(unreadable);
  await expire(unreadable);
  const neighbor = await create(randomUUID());
  await assert.rejects(decide(pool, neighbor, {}, { ...runner, run: async () => {
    throw new TaskRetryError("worker restarted");
  } }), TaskRetryError);
  await expire(neighbor);
  let retries = 0;
  const unavailableKey = {
    ...runner,
    restore: (execution, key) => {
      if (key.id === unreadable.id) throw new Error("key unavailable");
      return runner.restore(execution, key);
    },
    run: async () => { retries++; throw new Error("no result"); },
  };
  const batches = await Promise.allSettled([1, 2].map(() => recoverDueTasks(pool, unavailableKey, "solve")));
  const errors = batches.filter(batch => batch.status === "rejected");
  assert.equal(errors.length, 1);
  assert.match(errors[0].reason.message, /key unavailable/);
  assert.equal(retries, 1);
  assert.equal((await taskStatus(pool, neighbor)).state, "failed");
  for (const key of [failed, neighbor]) {
    await afterReceiptWindow(key);
    assert.deepEqual((await taskRow(key)).execution, {});
    await recoverTaskCancellation(pool, { ...runner, findJob: async () => null }, key);
    assert.equal((await taskRow(key)).execution, null);
  }
  assert.equal(await recoverTask(pool, unavailableKey, unreadable), null);
  assert.equal((await taskStatus(pool, unreadable)).state, "running");
  assert.equal((await getWallet(userId)).reservedPoints, points);
  await pool.query(`UPDATE app.agent_task_run SET started_at=now()-interval '11 minutes',
    lease_expires_at=now()-interval '1 second' WHERE task_id=$1`, [unreadable.id]);
  const expired = await Promise.all([1, 2].map(() => recoverTask(pool, unavailableKey, unreadable)));
  assert.deepEqual(expired.filter(Boolean), [{ state: "failed" }]);
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  assert.equal((await getWallet(userId)).totalPoints, before - 3 * points);
  assert.deepEqual((await taskRow(unreadable)).execution, { jobId: "job-" + unreadable.id });
  await Promise.all([1, 2].map(() => recoverDueTasks(pool, runner, "cancel")));
  assert.deepEqual(cancellations.pop(), ["job-" + unreadable.id, unreadable]);
  assert.equal((await taskRow(unreadable)).execution, null);
  assert.equal((await taskStatus(pool, unreadable)).state, "failed");
  assert.equal(await artifacts(), 3);

  // A single notification can cover several batches. Four deferred lookups
  // must not strand a fifth receipt until the next periodic worker poll.
  const backlog = [];
  for (let i = 0; i < 5; i++) {
    const task = await create(randomUUID());
    assert.equal((await decide(pool, task, {}, {
      ...runner, run: async (_, key, _signal, submitted) => {
        if (i === 4) await submitted("job-" + key.id);
        throw new Error("submission interrupted");
      },
    })).state, "failed");
    backlog.push(task);
  }
  const last = backlog.pop();
  await pool.query("UPDATE app.agent_task_run SET lease_expires_at=now()-interval '1 second' WHERE task_id=ANY($1)",
    [backlog.map(key => key.id)]);
  const deferred = [];
  const offlineLookup = { ...runner, findJob: async () => { throw new Error("lookup unavailable"); } };
  const drain = () => recoverDueTasks(pool, offlineLookup, "cancel", error => deferred.push(error.message));
  assert.equal(await drain(), true);
  assert.equal(await drain(), false);
  assert.deepEqual(deferred, Array(4).fill("lookup unavailable"));
  assert.deepEqual(cancellations.pop(), ["job-" + last.id, last]);
  assert.equal((await taskRow(last)).execution, null);
  for (const key of backlog) {
    assert.deepEqual((await taskRow(key)).execution, {});
    await afterReceiptWindow(key);
    await recoverTaskCancellation(pool, { ...runner, findJob: async () => null }, key);
  }
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  assert.equal((await getWallet(userId)).totalPoints, before - 3 * points);

  // Failure after a verified POST must leave a retryable receipt even if
  // the immediate cancellation failed. Revocation must erase the input,
  // not the only handle that can stop the remote process.
  const failedJob = await create();
  const balance = (await getWallet(userId)).totalPoints;
  const offline = await decide(pool, failedJob, {}, {
    ...runner, run: async (_, key, _signal, submitted, withCancellation) => {
      await submitted("job-" + key.id);
      await withCancellation(async () => { throw new Error("offline"); }, "job-" + key.id);
    },
  });
  assert.equal(offline.state, "failed");
  assert.deepEqual((await taskRow(failedJob)).execution, { jobId: "job-" + failedJob.id });
  assert.equal((await getWallet(userId)).totalPoints, balance);
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  const revoked = await create();
  submitAndExit(revoked);
  const runId = (await taskRow(revoked)).execution.runId;
  const cancelledBeforeRevoke = await create(randomUUID());
  submitAndExit(cancelledBeforeRevoke, "lost");
  await decide(pool, cancelledBeforeRevoke, null, runner);
  const revokedBeforeReceipt = await create(randomUUID());
  submitAndExit(revokedBeforeReceipt, "lost");
  const { acceptAccountDataConsent } = await import("@riic/platform-server/data-consent");
  const { revokeAccountDataConsentAndPurgeCloudData } = await import("@riic/platform-server/workspace");
  process.env.BETA_BUSINESS_DB_ENABLED = "1";
  process.env.ACCOUNT_CLOUD_SYNC_ENABLED = "1";
  await acceptAccountDataConsent(userId, { termsAccepted: true, privacyAccepted: true,
    termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
  await expectTaskNotice(pool, "agentCancellation", () => revokeAccountDataConsentAndPurgeCloudData(userId));
  await recoverTaskCancellation(pool, { ...runner, findJob: async () => null }, revokedBeforeReceipt);
  for (const key of [revokedBeforeReceipt, cancelledBeforeRevoke]) {
    const row = await taskRow(key);
    assert.deepEqual(row.checkpoint, {});
    assert.deepEqual(row.execution, { revoked: true });
    await expire(key);
    const stopped = [];
    await Promise.all([1, 2].map(() => recoverTaskCancellation(pool, {
      ...runner, findJob: async task => ({ jobId: "job-" + task.id, active: true }),
      cancel: async (jobId, task) => { stopped.push([jobId, task]); },
    }, key)));
    assert.deepEqual(stopped, [["job-" + key.id, key]]);
    assert.equal(await taskRow(key), undefined);
  }
  assert.deepEqual((await taskRow(failedJob)).execution, { jobId: "job-" + failedJob.id, revoked: true });
  await Promise.all([1, 2].map(() => recoverTaskCancellation(pool, runner, failedJob)));
  assert.deepEqual(cancellations.pop(), ["job-" + failedJob.id, failedJob]);
  assert.equal(await taskRow(failedJob), undefined);
  const retained = await taskRow(revoked);
  assert.deepEqual(retained.checkpoint, {});
  assert.deepEqual(retained.execution, { runId, jobId: "job-" + revoked.id, revoked: true });
  assert.equal(retained.lease_owner, null);
  assert.equal(await recoverTask(pool, runner, revoked), null);
  // A failed claim has no committed retry delay. Stop the scan and roll
  // back the hold release instead of repeatedly claiming the same row.
  await assert.rejects(recoverDueTasks(pool, {
    ...runner, release: async (tx, execution) => {
      await runner.release(tx, execution);
      throw new Error("claim rolled back");
    },
  }, "cancel", () => assert.fail("uncommitted claim reported as deferred")), /claim rolled back/);
  assert.deepEqual(await taskRow(revoked), retained);
  assert.equal((await getWallet(userId)).reservedPoints, points);
  await assert.rejects(recoverTaskCancellation(pool, {
    ...runner, cancel: async () => { throw new Error("solver temporarily offline"); },
  }, revoked), /solver temporarily offline/);
  assert.equal((await getWallet(userId)).reservedPoints, 0);
  assert.deepEqual((await taskRow(revoked)).execution, { jobId: "job-" + revoked.id, revoked: true });
  await expire(revoked);
  await recoverTaskCancellation(pool, runner, revoked);
  assert.deepEqual(cancellations.pop(), ["job-" + revoked.id, revoked]);
  assert.equal((await taskStatus(pool, revoked)).state, "unavailable");

  await acceptAccountDataConsent(userId, { termsAccepted: true, privacyAccepted: true,
    termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
  const delayed = await create();
  const accepting = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  let lateReceiptRejected = false;
  const submitting = decide(pool, delayed, {}, {
    ...runner, run: async (_, key, _signal, submitted) => {
      accepting.resolve();
      await receipt.promise;
      try { await submitted("job-" + key.id); }
      catch (error) { lateReceiptRejected = true; throw error; }
      throw new Error("A revoked job must not be adopted");
    },
  });
  await accepting.promise;
  try {
    await revokeAccountDataConsentAndPurgeCloudData(userId);
    await recoverTaskCancellation(pool, { ...runner, findJob: async () => null }, delayed);
    assert.equal((await getWallet(userId)).reservedPoints, 0);
    assert.deepEqual((await taskRow(delayed)).execution, { revoked: true });
    assert.equal((await taskStatus(pool, delayed)).state, "unavailable");
  } finally { receipt.resolve(); }
  assert.equal((await submitting).state, "unavailable");
  assert.equal(lateReceiptRejected, true);
  assert.deepEqual((await taskRow(delayed)).execution, { revoked: true, jobId: "job-" + delayed.id });
  await recoverTaskCancellation(pool, runner, delayed);
  assert.deepEqual(cancellations.pop(), ["job-" + delayed.id, delayed]);
  assert.equal((await taskStatus(pool, delayed)).state, "unavailable");
  assert.equal((await pool.query(
    "SELECT task_id FROM app.agent_task_run WHERE user_id=$1 AND (execution IS NOT NULL OR lease_owner IS NOT NULL)",
    [userId])).rowCount, 0);
}
