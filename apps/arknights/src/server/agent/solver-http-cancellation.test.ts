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
