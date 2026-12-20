import assert from "node:assert/strict";
import test from "node:test";
import { SOLVER_HTTP_CONTRACT_VERSION, type SolveRequest } from "@riic/contracts/solver-http";
import { SolverHttpClient } from "@riic/platform-server/solver-http-client";

const identity = {
  job_id: "job-abcdef01-1",
  client_job_key: "task:task-test:attempt:1",
  task_id: "task-test",
  attempt: 1,
};
const request: SolveRequest = { contract_version: SOLVER_HTTP_CONTRACT_VERSION, layout: { rooms: [] }, operbox: [] };

test("aborting without a job ID sends no further request", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const solver = new SolverHttpClient({
    baseUrl: "https://solver.example.test",
    fetchImpl: async (url, init) => {
      calls.push(init?.method + " " + url);
      controller.abort();
      throw new Error("connection lost after acceptance");
    },
  });
  await assert.rejects(solver.runJobAndWait({ request, clientJobKey: identity.client_job_key, signal: controller.signal }));
  assert.deepEqual(calls, ["POST https://solver.example.test/v1/jobs"]);
});

test("a transient submission failure retries once with the same key", async () => {
  const calls: unknown[] = [];
  const solver = new SolverHttpClient({
    baseUrl: "https://solver.example.test",
    fetchImpl: async (url, init) => {
      calls.push([init?.method, url, init?.body && JSON.parse(String(init.body))]);
      throw new TypeError("connection closed");
    },
  });
  await assert.rejects(solver.runJobAndWait({ request, clientJobKey: identity.client_job_key }), { code: "BACKEND_UNAVAILABLE" });
  const submission = ["POST", "https://solver.example.test/v1/jobs", { client_job_key: identity.client_job_key, request }];
  assert.deepEqual(calls, [submission, submission]);
});

test("a lost response cannot replay private input after ownership ends between attempts", async () => {
  const methods: string[] = [];
  const solver = new SolverHttpClient({
    baseUrl: "https://solver.example.test",
    fetchImpl: async (_url, init) => {
      methods.push(init!.method!);
      throw new TypeError("connection closed after acceptance");
    },
  });
  const revoked = new Error("Task ownership ended");
  await assert.rejects(solver.runJobAndWait({
    request, clientJobKey: identity.client_job_key,
    beforeSubmit: async () => { if (methods.length) throw revoked; },
  }), error => error === revoked);
  assert.deepEqual(methods, ["POST"]);
});

test("a cancellation accepted while running is confirmed by read-only polling", async () => {
  const methods: string[] = [];
  const solver = new SolverHttpClient({
    baseUrl: "https://solver.example.test",
    fetchImpl: async (_url, init) => {
      methods.push(init!.method!);
      return Response.json({ ...identity, status: methods.length < 4 ? "running" : "cancelled" });
    },
  });
  const job = await solver.cancelJob(identity.job_id, {
    expectedIdentity: { clientJobKey: identity.client_job_key, taskId: identity.task_id, attempt: 1 },
    confirm: true,
  });
  assert.equal(job?.status, "cancelled");
  assert.deepEqual(methods, ["GET", "DELETE", "GET", "GET"]);
});

test("revocation during submit keeps the receipt and cancels without resending the private request", async () => {
  const controller = new AbortController();
  const methods: string[] = [];
  const solver = new SolverHttpClient({
    baseUrl: "https://solver.example.test",
    fetchImpl: async (_url, init) => {
      methods.push(init!.method!);
      if (init?.method === "POST") {
        controller.abort();
        init.signal?.throwIfAborted();
        return Response.json({ ...identity, status: "queued" });
      }
      if (init?.method === "GET") return Response.json({ ...identity, status: "running" });
      return Response.json({ ...identity, status: "cancelled" });
    },
  });
  const received: string[] = [];
  await assert.rejects(solver.runJobAndWait({
    request, clientJobKey: identity.client_job_key, signal: controller.signal,
    onSubmitted: job => { received.push(job.job_id); throw new Error("revoked"); },
    withCancellation: async (cancel, id) => { if (id === identity.job_id) await cancel(); },
  }), /revoked/);
  assert.deepEqual(received, [identity.job_id]);
  assert.deepEqual(methods, ["POST", "GET", "DELETE"]);
});

for (const scenario of ["cancellation allowed", "job identity changed", "lease transferred"] as const) {
  test(`solver submission callback fails with ${scenario}`, async () => {
    const methods: Array<string | undefined> = [];
    const solver = new SolverHttpClient({
      baseUrl: "https://solver.example.test",
      fetchImpl: async (url, init) => {
        methods.push(init?.method);
        if (init?.method === "POST") {
          assert.equal(url, "https://solver.example.test/v1/jobs");
          return Response.json({ ...identity, status: "queued" });
        }
        assert.equal(url, `https://solver.example.test/v1/jobs/${identity.job_id}`);
        if (init?.method === "GET") {
          return Response.json({ ...identity, status: "running", attempt: scenario === "job identity changed" ? 2 : 1 });
        }
        assert.equal(init?.method, "DELETE");
        assert.equal(new Headers(init?.headers).get("x-expected-client-job-key"), identity.client_job_key);
        return Response.json({ ...identity, status: "cancelled" });
      },
    });
    const callbackError = new Error("Cannot persist solver job for this owner");
    const guardedJobs: Array<string | undefined> = [];
    await assert.rejects(solver.runJobAndWait({
      request,
      clientJobKey: identity.client_job_key,
      onSubmitted: () => { throw callbackError; },
      withCancellation: async (cancel, jobId) => {
        guardedJobs.push(jobId);
        if (scenario !== "lease transferred") await cancel();
      },
    }), error => error === callbackError);
    assert.deepEqual(guardedJobs, [identity.job_id]);
    assert.deepEqual(methods, {
      "cancellation allowed": ["POST", "GET", "DELETE"],
      "job identity changed": ["POST", "GET"],
      "lease transferred": ["POST"],
    }[scenario]);
  });
}

for (const scenario of ["succeeded", "expired", "other task", "other attempt", "other job", "other key"] as const) {
  test("resume saved solver receipt without submitting the Box again, " + scenario, async () => {
    const methods: string[] = [];
    const mismatches: string[] = [];
    const solver = new SolverHttpClient({
      baseUrl: "https://solver.example.test",
      jobPollIntervalMs: 10,
      fetchImpl: async (url, init) => {
        methods.push(init!.method!);
        assert.equal(url, "https://solver.example.test/v1/jobs/" + identity.job_id);
        assert.equal(init?.body, undefined);
        if (scenario === "expired") {
          return Response.json({ code: "JOB_NOT_FOUND", retryable: false, message: "expired" }, { status: 404 });
        }
        if (methods.length === 1) return Response.json({ ...identity, status: "running" });
        const changed = {
          "other task": { task_id: "task-other" },
          "other attempt": { attempt: 2 },
          "other job": { job_id: "job-abcdef01-2" },
          "other key": { client_job_key: "task:task-other:attempt:1" },
          succeeded: {},
        }[scenario];
        return Response.json({ ...identity, ...changed, status: "succeeded", result: { profile: {} }, elapsed_ms: 37 },
          { headers: { "x-solver-data-fingerprint": "receipt-test" } });
      },
    });
    const result = solver.runJobAndWait({
      resumeJobId: identity.job_id, clientJobKey: identity.client_job_key,
      onIdentityMismatch: job => mismatches.push(job),
      onSubmitted: () => assert.fail("must not submit on recovery"),
    });
    if (scenario === "succeeded") {
      const saved = await result;
      assert.deepEqual(saved.response, { profile: {} });
      assert.equal(saved.elapsedMs, 37);
      assert.equal(saved.identity.dataFingerprint, "receipt-test");
    } else {
      await assert.rejects(result, { code: scenario === "expired" ? "JOB_NOT_FOUND" : "JOB_IDENTITY_MISMATCH" });
    }
    assert.deepEqual(mismatches, scenario.startsWith("other") ? [identity.job_id] : []);
    assert.deepEqual(methods, scenario === "expired" ? ["GET"] : ["GET", "GET"]);
  });
}

test("incomplete saved solver identity never starts or cancels a job", async () => {
  const methods: string[] = [];
  const solver = new SolverHttpClient({
    baseUrl: "https://solver.example.test",
    fetchImpl: async (_url, init) => { methods.push(init!.method!); throw Error("Unexpected network call"); },
  });
  for (const receipt of [
    { resumeJobId: "", clientJobKey: identity.client_job_key },
    { resumeJobId: "job-1", clientJobKey: identity.client_job_key },
    { resumeJobId: identity.job_id, clientJobKey: "invalid" },
    { resumeJobId: identity.job_id, clientJobKey: identity.client_job_key, expectedAttempt: 2 },
  ]) {
    await assert.rejects(solver.runJobAndWait(receipt), { code: "JOB_IDENTITY_MISMATCH" });
  }
  assert.deepEqual(methods, []);
});
