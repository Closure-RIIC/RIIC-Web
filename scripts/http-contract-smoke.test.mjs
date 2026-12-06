import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import {
  assertNoSolverJsonValue,
  buildSmokeSummary,
  extractSolverVersionMeta,
  runConsumerSmoke,
  runSmokeCli,
  sha256File,
  validateCapabilitiesResponse,
} from "./http-contract-smoke.mjs";

test("packages/contracts/solver-http.ts stays free of SolverJsonValue", async () => {
  const tsText = await readFile(path.join(process.cwd(), "packages/contracts/solver-http.ts"), "utf8");
  assertNoSolverJsonValue(tsText);
  assert.throws(() => assertNoSolverJsonValue("export type Bad = SolverJsonValue;", "fixture"));
});

test("validateCapabilitiesResponse enforces contract_version=2 and isomorphic_shifts_v1", () => {
  validateCapabilitiesResponse({
    http_api_version: "v1",
    contract_version: 2,
    schedule_model: "isomorphic_shifts_v1",
    features: ["solve", "jobs", "manual_evaluate", "mood_simulate", "schedule_import", "schedule_export"],
  });

  assert.throws(() =>
    validateCapabilitiesResponse({
      http_api_version: "v1",
      contract_version: 1,
      schedule_model: "legacy",
      features: ["solve"],
    }),
  );
});

test("runSmokeCli fails closed by default when infra-cli binary is missing", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "http-smoke-cli-test-"));
  const reportPath = path.join(tmpDir, "report.json");
  try {
    const code = await runSmokeCli(
      ["--report", reportPath, "--candidate-sha", "a".repeat(40)],
      {
        repoRoot: process.cwd(),
        env: { ...process.env, INFRA_CLI_PATH: path.join(tmpDir, "nonexistent-infra-cli") },
      },
    );
    assert.equal(code, 1);
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    assert.equal(report.status, "FAILED");
    assert.equal(report.candidate_sha, "a".repeat(40));
    assert.equal(report.executed, 0);
    assert.equal(report.passed, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("runSmokeCli allows explicit skip only with --allow-skip-missing-binary and without REQUIRE_HTTP_CONTRACT_SMOKE=1", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "http-smoke-skip-test-"));
  const skippedReport = path.join(tmpDir, "skipped.json");
  const requiredReport = path.join(tmpDir, "required.json");
  try {
    // Use an isolated repoRoot that has packages/contracts/solver-http.ts? Better: test against real repoRoot with empty CARGO_TARGET_DIR and non-existing local bin.
    // To avoid discovering ../ArkInfraCalc/target/release, pass an isolated repoRoot copy of only packages/contracts/solver-http.ts.
    const fakeRepo = path.join(tmpDir, "repo");
    const contractsDir = path.join(fakeRepo, "packages", "contracts");
    const { mkdir, copyFile } = await import("node:fs/promises");
    await mkdir(contractsDir, { recursive: true });
    await copyFile(
      path.join(process.cwd(), "packages/contracts/solver-http.ts"),
      path.join(contractsDir, "solver-http.ts"),
    );

    const skippedCode = await runSmokeCli(
      ["--allow-skip-missing-binary", "--report", skippedReport, "--candidate-sha", "b".repeat(40)],
      { repoRoot: fakeRepo, env: { PATH: process.env.PATH ?? "" } },
    );
    assert.equal(skippedCode, 0);
    const skippedSummary = JSON.parse(await readFile(skippedReport, "utf8"));
    assert.equal(skippedSummary.status, "SKIPPED");
    assert.equal(skippedSummary.skipped, 1);
    assert.equal(skippedSummary.executed, 0);

    const enforcedCode = await runSmokeCli(
      ["--allow-skip-missing-binary", "--report", requiredReport, "--candidate-sha", "b".repeat(40)],
      { repoRoot: fakeRepo, env: { PATH: process.env.PATH ?? "", REQUIRE_HTTP_CONTRACT_SMOKE: "1" } },
    );
    assert.equal(enforcedCode, 1);
    const enforcedSummary = JSON.parse(await readFile(requiredReport, "utf8"));
    assert.equal(enforcedSummary.status, "FAILED");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("runConsumerSmoke exercises SolverHttpClient valid and invalid paths against an HTTP v1 server", async () => {
  let invalidRequestsObserved = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/healthz") {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, http_api_version: "v1", data_fingerprint: "fp-test" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/capabilities") {
        res.writeHead(200);
        res.end(JSON.stringify({
          http_api_version: "v1",
          contract_version: 2,
          schedule_model: "isomorphic_shifts_v1",
          solver_executable_sha256: "c".repeat(64),
          data_fingerprint: "fp-test",
          features: ["solve", "jobs", "manual_evaluate", "mood_simulate", "schedule_import", "schedule_export"],
          lanes: {
            fast: { active: 0, capacity: 4, wait_limit: 32, waiting: 0 },
            slow: { active: 0, capacity: 1, wait_limit: 8, waiting: 0 },
          },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/solve") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body.contract_version !== 2 || !Array.isArray(body.layout?.rooms) || body.layout.rooms.length === 0) {
          invalidRequestsObserved += 1;
          res.writeHead(422);
          res.end(JSON.stringify({ code: "INVALID_REQUEST", message: "unsupported contract or empty layout", retryable: false }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({
          contract_version: 2,
          schedule: {
            profile_key: "single_24",
            rotation_mode: "timed",
            execution_complete: true,
            daily_is_estimate: false,
            daily: { trade: 1, manufacture: 2, power: 1, production: { battle_records: 0, lmd: 0, originium_shards: 0, orundum: 0, pure_gold: 0 } },
            drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
            shifts: [{ index: 0, duration_hours: 24, efficiencies: { manufacture_efficiency: 2, power_efficiency: 1, trade_efficiency: 1, weighted_manufacture: 2, weighted_power: 1, weighted_trade: 1 }, events: {}, rooms: [] }],
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ code: "NOT_FOUND", message: "not found", retryable: false }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const { cases, capabilities } = await runConsumerSmoke(baseUrl, {
      layout: { rooms: [{ id: "control", kind: "control_center", level: 5 }] },
      operbox: [{ id: "char_002_amiya", name: "阿米娅", own: true, elite: 2, level: 80 }],
    });
    assert.equal(invalidRequestsObserved, 1);
    assert.deepEqual(
      cases.map((item) => [item.id, item.status]),
      [
        ["consumer:healthz", "passed"],
        ["consumer:capabilities", "passed"],
        ["consumer:solve-valid", "passed"],
        ["consumer:solve-invalid-rejected", "passed"],
      ],
    );
    const versionMeta = extractSolverVersionMeta(capabilities);
    assert.equal(versionMeta.contract_version, 2);
    assert.equal(versionMeta.schedule_model, "isomorphic_shifts_v1");
    assert.equal(versionMeta.solver_executable_sha256, "c".repeat(64));

    const selfSha = await sha256File(path.join(process.cwd(), "packages/contracts/solver-http.ts"));
    assert.match(selfSha, /^[0-9a-f]{64}$/u);
    const summary = buildSmokeSummary({
      status: "PASSED",
      candidateSha: "a".repeat(40),
      solverBinary: "/tmp/infra-cli",
      solverBinarySha256: selfSha,
      solverVersion: versionMeta,
      cases,
    });
    assert.equal(summary.solver_binary_sha256, selfSha);
    assert.equal(summary.solver_version.contract_version, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
