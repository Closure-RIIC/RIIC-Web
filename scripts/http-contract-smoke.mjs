import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL, URL } from "node:url";

let tsLoaderRegistered = false;

export async function sha256File(filePath) {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

async function fileExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function assertNoSolverJsonValue(tsText, label = "packages/contracts/solver-http.ts") {
  assert.equal(
    /\bSolverJsonValue\b/u.test(tsText),
    false,
    `${label} must not contain untyped SolverJsonValue`,
  );
}

export function validateCapabilitiesResponse(caps) {
  assert.equal(caps?.http_api_version, "v1");
  assert.equal(caps?.contract_version, 2);
  assert.equal(caps?.schedule_model, "isomorphic_shifts_v1");
  assert.ok(Array.isArray(caps?.features));
  for (const requiredFeature of [
    "solve",
    "jobs",
    "manual_evaluate",
    "mood_simulate",
    "schedule_import",
    "schedule_export",
  ]) {
    assert.ok(caps.features.includes(requiredFeature), `missing capability: ${requiredFeature}`);
  }
}

export async function assertContractMatchesGenerated(repoRoot, infraCliPath) {
  const webContractPath = path.join(repoRoot, "packages/contracts/solver-http.ts");
  const webText = await readFile(webContractPath, "utf8");
  assertNoSolverJsonValue(webText);

  const outDir = await mkdtemp(path.join(tmpdir(), "riic-contract-export-"));
  try {
    const tsOut = path.join(outDir, "solver-http.ts");
    const res = spawnSync(infraCliPath, ["export-contracts", "--out-dir", outDir, "--ts-out", tsOut], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(res.status, 0, `export-contracts failed: ${res.stderr || res.stdout}`);
    const generatedText = await readFile(tsOut, "utf8");
    assert.equal(
      webText,
      generatedText,
      "packages/contracts/solver-http.ts drifted from upstream infra-cli export-contracts output",
    );
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

export async function resolveInfraCliPath(repoRoot, env = process.env) {
  const envPath = env.INFRA_CLI_PATH?.trim();
  if (envPath) {
    if (!(await fileExists(envPath))) {
      throw new Error(`Configured INFRA_CLI_PATH does not exist: ${envPath}`);
    }
    return envPath;
  }
  const binaryName = process.platform === "win32" ? "infra-cli.exe" : "infra-cli";
  const candidates = [
    path.resolve(repoRoot, "bin", binaryName),
    path.resolve(repoRoot, "../ArkInfraCalc/target/release", binaryName),
  ];
  if (env.CARGO_TARGET_DIR?.trim()) {
    candidates.unshift(path.resolve(env.CARGO_TARGET_DIR.trim(), "release", binaryName));
  }
  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function resolveDataFixtureDir(repoRoot) {
  for (const candidate of [
    path.resolve(repoRoot, "fixtures"),
    path.resolve(repoRoot, "../ArkInfraCalc/data/fixtures/243"),
  ]) {
    if (await fileExists(path.join(candidate, "operbox_full_e2.json"))) {
      return candidate;
    }
  }
  return null;
}

async function httpJson(baseUrl, method, route, body) {
  const response = await globalThis.fetch(`${baseUrl}${route}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

async function loadSolverHttpClientModule() {
  if (!tsLoaderRegistered) {
    register("./ts-path-loader.mjs", import.meta.url);
    tsLoaderRegistered = true;
  }
  return import("../packages/platform-server/src/solver-http-client.ts");
}

async function runCase(cases, id, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    cases.push({ id, status: "passed", duration_ms: Date.now() - startedAt });
  } catch (error) {
    cases.push({
      id,
      status: "failed",
      duration_ms: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export function extractSolverVersionMeta(caps) {
  if (!caps || typeof caps !== "object") return null;
  return {
    http_api_version: typeof caps.http_api_version === "string" ? caps.http_api_version : null,
    contract_version: typeof caps.contract_version === "number" ? caps.contract_version : null,
    schedule_model: typeof caps.schedule_model === "string" ? caps.schedule_model : null,
    solver_git_commit: typeof caps.solver_git_commit === "string" ? caps.solver_git_commit : null,
    solver_built_at: typeof caps.solver_built_at === "string" ? caps.solver_built_at : null,
    solver_executable_sha256: typeof caps.solver_executable_sha256 === "string" ? caps.solver_executable_sha256 : null,
    data_fingerprint: typeof caps.data_fingerprint === "string" ? caps.data_fingerprint : null,
  };
}

/**
 * Exercise the real Web consumer wrapper (`SolverHttpClient`) against a live HTTP v1 solver:
 * - valid path: healthz -> capabilities -> solve
 * - invalid path: minimal malformed solve request rejected with 4xx and zero side effects
 */
export async function runConsumerSmoke(baseUrl, { layout, operbox }, cases = []) {
  const { SolverHttpClient, SolverHttpError } = await loadSolverHttpClientModule();
  const client = new SolverHttpClient({ baseUrl, defaultTimeoutMs: 15_000 });
  let capabilities = null;

  await runCase(cases, "consumer:healthz", async () => {
    const health = await client.healthz();
    assert.equal(health.ok, true);
    assert.equal(health.http_api_version, "v1");
  });

  await runCase(cases, "consumer:capabilities", async () => {
    const caps = await client.capabilities();
    validateCapabilitiesResponse(caps);
    capabilities = caps;
  });

  await runCase(cases, "consumer:solve-valid", async () => {
    const { response } = await client.solve({
      contract_version: 2,
      layout,
      operbox,
      options: { rotation: "single_24", fiammetta_enable: false },
    });
    assert.equal(response?.schedule?.shifts?.length, 1);
  });

  await runCase(cases, "consumer:job-receipt-lookup", async () => {
    const taskId = randomUUID();
    const key = `task:${taskId}:attempt:1`;
    const other = `task:${taskId}:attempt:2`;
    assert.equal(await client.getJobByKey(key), null);
    const request = { contract_version: 2, layout, operbox, options: { rotation: "single_24", fiammetta_enable: false } };
    const submitted = await client.submitJob({ client_job_key: key, request });
    try {
      const found = await client.getJobByKey(key);
      assert.equal(found?.job_id, submitted.job_id);
      assert.deepEqual(Object.keys(found).sort(), ["attempt", "client_job_key", "job_id", "status", "task_id"]);
      assert.equal(await client.getJobByKey(other), null);
      await assert.rejects(client.getJobByKey("bad key"), { code: "INVALID_JOB_KEY" });
      const rejected = await httpJson(baseUrl, "GET", "/v1/jobs?client_job_key=invalid");
      assert.ok([400, 422].includes(rejected.status));
      assert.equal((await client.getJobByKey(key))?.job_id, submitted.job_id);
      assert.equal(await client.getJobByKey(other), null);
    } finally {
      await client.cancelJob(submitted.job_id, { expectedIdentity: { clientJobKey: key, taskId, attempt: 1 } });
    }
  });

  await runCase(cases, "consumer:job-receipt-recovery", async () => {
    const taskId = randomUUID();
    const clientJobKey = `task:${taskId}:attempt:1`;
    const request = { contract_version: 2, layout, operbox, options: { rotation: "single_24", fiammetta_enable: false } };
    const job = await client.submitJob({ client_job_key: clientJobKey, request });
    assert.equal(job.task_id, taskId);
    assert.equal(job.attempt, 1);
    const replay = await client.submitJob({ client_job_key: clientJobKey, request });
    assert.equal(replay.job_id, job.job_id);
    await assert.rejects(client.submitJob({ client_job_key: "invalid", request }),
      error => error instanceof SolverHttpError && error.status >= 400 && error.status < 500
        && error.code === "INVALID_CLIENT_JOB_KEY");

    // A replacement worker receives only the receipt. Check the actual HTTP
    // requests and the original job's result after the rejected submission.
    const calls = [];
    const recovered = new SolverHttpClient({
      baseUrl,
      fetchImpl: (url, init) => {
        calls.push([init?.method, new URL(url).pathname]);
        return globalThis.fetch(url, init);
      },
    });
    const { job: completed, response } = await recovered.runJobAndWait({
      resumeJobId: job.job_id, clientJobKey, timeoutMs: 30_000,
    });
    assert.ok(calls.length > 0);
    for (const call of calls) assert.deepEqual(call, ["GET", "/v1/jobs/" + job.job_id]);
    assert.equal(completed.status, "succeeded");
    assert.equal(completed.job_id, job.job_id);
    assert.equal(response.schedule?.shifts?.length, 1);
  });

  await runCase(cases, "consumer:solve-invalid-rejected", async () => {
    let rejected = null;
    try {
      await client.solve({
        contract_version: 999,
        layout: { rooms: [] },
        operbox: [],
        options: { rotation: "single_24" },
      });
    } catch (error) {
      rejected = error;
    }
    assert.ok(
      rejected instanceof SolverHttpError,
      `Expected SolverHttpError on invalid request, got: ${rejected}`,
    );
    assert.ok(
      rejected.status >= 400 && rejected.status < 500,
      `Expected 4xx rejection status, got ${rejected.status}`,
    );
    // Verify no side effects: solver remains healthy immediately after rejecting invalid input.
    const postHealth = await client.healthz();
    assert.equal(postHealth.ok, true);
  });

  return { cases, capabilities };
}

export async function runLiveHttpSmoke(repoRoot, infraCliPath, options = {}) {
  const expectedBinarySha256 = options.expectedBinarySha256 ?? await sha256File(infraCliPath);
  const fixtureDir = await resolveDataFixtureDir(repoRoot);
  assert.ok(fixtureDir, "Unable to locate fixture directory containing operbox_full_e2.json");
  const operbox = JSON.parse(await readFile(path.join(fixtureDir, "operbox_full_e2.json"), "utf8"));
  const layoutPath = path.join(repoRoot, "packages/arknights-domain/src/layouts/243.json");
  const rawLayout = (await fileExists(layoutPath))
    ? JSON.parse(await readFile(layoutPath, "utf8"))
    : JSON.parse(await readFile(path.join(fixtureDir, "layout.json"), "utf8"));
  const layout = rawLayout.rooms ? rawLayout : { ...rawLayout };

  const spoolDir = await mkdtemp(path.join(tmpdir(), "riic-http-smoke-"));
  let stderrBuffer = "";
  const child = spawn(
    infraCliPath,
    ["http-serve", "--bind", "127.0.0.1:0", "--job-spool-dir", spoolDir],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stderr.on("data", (chunk) => {
    stderrBuffer += chunk.toString("utf8");
  });

  const cases = [];
  let capabilitiesPayload = null;
  try {
    const deadline = Date.now() + 15000;
    let baseUrl = null;
    while (Date.now() < deadline) {
      const match = /http:\/\/(127\.0\.0\.1:\d+)/u.exec(stderrBuffer);
      if (match) {
        baseUrl = `http://${match[1]}`;
        break;
      }
      if (child.exitCode !== null) {
        throw new Error(`infra-cli http-serve exited early (${child.exitCode}): ${stderrBuffer}`);
      }
      await delay(50);
    }
    assert.ok(baseUrl, `Timed out waiting for http-serve bind address. stderr=${stderrBuffer}`);

    await runCase(cases, "direct:healthz", async () => {
      const health = await httpJson(baseUrl, "GET", "/healthz");
      assert.equal(health.status, 200);
      assert.equal(health.payload?.ok, true);
      assert.equal(health.payload?.http_api_version, "v1");
    });

    await runCase(cases, "direct:capabilities", async () => {
      const caps = await httpJson(baseUrl, "GET", "/v1/capabilities");
      assert.equal(caps.status, 200);
      validateCapabilitiesResponse(caps.payload);
      if (typeof caps.payload?.solver_executable_sha256 === "string" && /^[0-9a-f]{64}$/u.test(caps.payload.solver_executable_sha256)) {
        assert.equal(
          caps.payload.solver_executable_sha256,
          expectedBinarySha256,
          "Live solver /v1/capabilities executable sha256 does not match binary file sha256",
        );
      }
      capabilitiesPayload = caps.payload;
    });

    await runCase(cases, "direct:solve-single", async () => {
      const solvedSingle = await httpJson(baseUrl, "POST", "/v1/solve", {
        contract_version: 2,
        layout,
        operbox,
        options: { rotation: "single_24", fiammetta_enable: false },
      });
      assert.equal(solvedSingle.status, 200);
      assert.equal(solvedSingle.payload?.schedule?.shifts?.length, 1);
    });

    let importedPayload = null;
    await runCase(cases, "direct:schedule-import", async () => {
      const imp = await httpJson(baseUrl, "POST", "/v1/schedule/import", {
        contract_version: 2,
        raw_text: JSON.stringify({
          plans: [{ name: "Smoke1", rooms: { dormitory: [{ operators: ["阿米娅"], autofill: false, skip: false }] } }],
        }),
        current_layout: layout,
      });
      assert.equal(imp.status, 200);
      assert.equal(imp.payload?.detected_format, "maa");
      assert.ok(Array.isArray(imp.payload?.schedule?.shifts) && imp.payload.schedule.shifts.length >= 1);
      importedPayload = imp.payload;
    });

    await runCase(cases, "direct:schedule-export", async () => {
      const exp = await httpJson(baseUrl, "POST", "/v1/schedule/export", {
        contract_version: 2,
        target_format: "maa",
        source_kind: "manual",
        rotation_mode: "manual",
        execution_complete: true,
        layout: importedPayload.layout,
        shifts: importedPayload.schedule.shifts,
        fiammetta_enabled: false,
      });
      assert.equal(exp.status, 200);
      assert.ok(exp.payload?.maa_document);
      assert.ok(Array.isArray(exp.payload?.lossy_notes));
    });

    await runCase(cases, "direct:legacy-reject", async () => {
      const legacyReject = await httpJson(baseUrl, "POST", "/v1/solve", {
        schema_version: 8,
        layout,
        operbox,
      });
      assert.ok(legacyReject.status >= 400 && legacyReject.status < 500);
    });

    // Real Web consumer path through SolverHttpClient
    const consumerResult = await runConsumerSmoke(baseUrl, { layout, operbox }, cases);
    return {
      cases,
      solverBinarySha256: expectedBinarySha256,
      solverVersion: extractSolverVersionMeta(consumerResult.capabilities ?? capabilitiesPayload),
    };
  } finally {
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once("exit", resolve);
      }
    });
    await rm(spoolDir, { recursive: true, force: true });
  }
}

export function supportsHttpV1(infraCliPath) {
  const probe = spawnSync(infraCliPath, ["http-serve", "--help"], {
    encoding: "utf8",
    timeout: 10000,
  });
  return probe.status === 0;
}

export function parseSmokeArgs(argv) {
  let allowSkipMissingBinary = false;
  let reportPath = null;
  let candidateSha = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--allow-skip-missing-binary") {
      allowSkipMissingBinary = true;
    } else if (arg === "--report") {
      reportPath = argv[++i] ?? null;
      if (!reportPath) throw new Error("--report requires a file path");
    } else if (arg === "--candidate-sha") {
      candidateSha = argv[++i] ?? null;
      if (!candidateSha) throw new Error("--candidate-sha requires a commit SHA");
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { allowSkipMissingBinary, reportPath, candidateSha };
}

function resolveCandidateSha(repoRoot, explicitSha, env = process.env) {
  const fromArgOrEnv = explicitSha?.trim() || env.CANDIDATE_SHA?.trim() || env.GITHUB_SHA?.trim();
  if (fromArgOrEnv) return fromArgOrEnv;
  const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  return git.status === 0 ? git.stdout.trim() : null;
}

export function buildSmokeSummary({
  status,
  candidateSha,
  solverBinary,
  solverBinarySha256 = null,
  solverVersion = null,
  cases,
  reason = null,
}) {
  const executed = cases.filter((c) => c.status === "passed" || c.status === "failed").length;
  const passed = cases.filter((c) => c.status === "passed").length;
  const failed = cases.filter((c) => c.status === "failed").length;
  const skipped = status === "SKIPPED"
    ? Math.max(1, cases.filter((c) => c.status === "skipped").length)
    : cases.filter((c) => c.status === "skipped").length;
  return {
    schema_version: 1,
    suite: "http-contract-smoke",
    status,
    candidate_sha: candidateSha,
    solver_binary: solverBinary,
    solver_binary_sha256: solverBinarySha256,
    solver_version: solverVersion,
    executed,
    passed,
    failed,
    skipped,
    ...(reason ? { reason } : {}),
    cases,
  };
}

async function emitSummary(summary, reportPath) {
  const rendered = `${JSON.stringify(summary, null, 2)}\n`;
  if (reportPath) {
    await mkdir(path.dirname(path.resolve(reportPath)), { recursive: true });
    await writeFile(reportPath, rendered, "utf8");
  }
  if (summary.status === "FAILED") {
    process.stderr.write(rendered);
  } else {
    process.stdout.write(rendered);
  }
}

export async function runSmokeCli(argv = process.argv.slice(2), options = {}) {
  const repoRoot = options.repoRoot ?? process.cwd();
  const env = options.env ?? process.env;
  const parsed = parseSmokeArgs(argv);
  const candidateSha = resolveCandidateSha(repoRoot, parsed.candidateSha, env);
  const requireSmoke = env.REQUIRE_HTTP_CONTRACT_SMOKE === "1";
  const allowSkip = parsed.allowSkipMissingBinary && !requireSmoke;

  const webText = await readFile(path.join(repoRoot, "packages/contracts/solver-http.ts"), "utf8");
  assertNoSolverJsonValue(webText);

  let infraCliPath;
  try {
    infraCliPath = await resolveInfraCliPath(repoRoot, env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const summary = buildSmokeSummary({
      status: "FAILED",
      candidateSha,
      solverBinary: env.INFRA_CLI_PATH?.trim() || null,
      cases: [],
      reason: message,
    });
    await emitSummary(summary, parsed.reportPath);
    return 1;
  }

  if (!infraCliPath) {
    const reason = "infra-cli binary not found (set INFRA_CLI_PATH or place binary in bin/; pass --allow-skip-missing-binary only for local binary-less dev)";
    if (allowSkip) {
      const summary = buildSmokeSummary({
        status: "SKIPPED",
        candidateSha,
        solverBinary: null,
        cases: [],
        reason,
      });
      await emitSummary(summary, parsed.reportPath);
      return 0;
    }
    const summary = buildSmokeSummary({
      status: "FAILED",
      candidateSha,
      solverBinary: null,
      cases: [],
      reason: requireSmoke
        ? `REQUIRE_HTTP_CONTRACT_SMOKE=1: ${reason}`
        : `Fail-closed: ${reason}`,
    });
    await emitSummary(summary, parsed.reportPath);
    return 1;
  }

  const solverBinarySha256 = await sha256File(infraCliPath);

  if (!supportsHttpV1(infraCliPath)) {
    const reason = `solver binary does not support HTTP v1 (http-serve --help failed): ${infraCliPath}`;
    if (allowSkip && !env.INFRA_CLI_PATH?.trim()) {
      const summary = buildSmokeSummary({
        status: "SKIPPED",
        candidateSha,
        solverBinary: infraCliPath,
        solverBinarySha256,
        cases: [],
        reason,
      });
      await emitSummary(summary, parsed.reportPath);
      return 0;
    }
    const summary = buildSmokeSummary({
      status: "FAILED",
      candidateSha,
      solverBinary: infraCliPath,
      solverBinarySha256,
      cases: [],
      reason: `Fail-closed: ${reason}`,
    });
    await emitSummary(summary, parsed.reportPath);
    return 1;
  }

  try {
    await assertContractMatchesGenerated(repoRoot, infraCliPath);
    const liveResult = await runLiveHttpSmoke(repoRoot, infraCliPath, {
      expectedBinarySha256: solverBinarySha256,
    });
    const summary = buildSmokeSummary({
      status: "PASSED",
      candidateSha,
      solverBinary: infraCliPath,
      solverBinarySha256: liveResult.solverBinarySha256,
      solverVersion: liveResult.solverVersion,
      cases: liveResult.cases,
    });
    await emitSummary(summary, parsed.reportPath);
    return 0;
  } catch (error) {
    const summary = buildSmokeSummary({
      status: "FAILED",
      candidateSha,
      solverBinary: infraCliPath,
      solverBinarySha256,
      cases: [],
      reason: error instanceof Error ? error.message : String(error),
    });
    await emitSummary(summary, parsed.reportPath);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const code = await runSmokeCli();
  process.exit(code);
}
