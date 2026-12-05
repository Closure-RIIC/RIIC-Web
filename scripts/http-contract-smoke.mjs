import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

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

async function resolveInfraCliPath(repoRoot) {
  const envPath = process.env.INFRA_CLI_PATH?.trim();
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
  if (process.env.CARGO_TARGET_DIR?.trim()) {
    candidates.unshift(path.resolve(process.env.CARGO_TARGET_DIR.trim(), "release", binaryName));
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

export async function runLiveHttpSmoke(repoRoot, infraCliPath) {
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

    const health = await httpJson(baseUrl, "GET", "/healthz");
    assert.equal(health.status, 200);
    assert.equal(health.payload?.ok, true);
    assert.equal(health.payload?.http_api_version, "v1");

    const caps = await httpJson(baseUrl, "GET", "/v1/capabilities");
    assert.equal(caps.status, 200);
    validateCapabilitiesResponse(caps.payload);

    const solvedSingle = await httpJson(baseUrl, "POST", "/v1/solve", {
      contract_version: 2,
      layout,
      operbox,
      options: { rotation: "single_24", fiammetta_enable: false },
    });
    assert.equal(solvedSingle.status, 200);
    assert.equal(solvedSingle.payload?.schedule?.shifts?.length, 1);

    const imp = await httpJson(baseUrl, "POST", "/v1/schedule/import", {
      contract_version: 2,
      raw_text: JSON.stringify({ plans: [{ name: "Smoke1", rooms: { dormitory: [{ operators: ["阿米娅"], autofill: false, skip: false }] } }] }),
      current_layout: layout,
    });
    assert.equal(imp.status, 200);
    assert.equal(imp.payload?.detected_format, "maa");
    assert.ok(Array.isArray(imp.payload?.schedule?.shifts) && imp.payload.schedule.shifts.length >= 1);

    const exp = await httpJson(baseUrl, "POST", "/v1/schedule/export", {
      contract_version: 2,
      target_format: "maa",
      source_kind: "manual",
      rotation_mode: "manual",
      execution_complete: true,
      layout: imp.payload.layout,
      shifts: imp.payload.schedule.shifts,
      fiammetta_enabled: false,
    });
    assert.equal(exp.status, 200);
    assert.ok(exp.payload?.maa_document);
    assert.ok(Array.isArray(exp.payload?.lossy_notes));

    const legacyReject = await httpJson(baseUrl, "POST", "/v1/solve", {
      schema_version: 8,
      layout,
      operbox,
    });
    assert.ok(legacyReject.status >= 400 && legacyReject.status < 500);
  } finally {
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    await rm(spoolDir, { recursive: true, force: true });
  }
}

function supportsHttpV1(infraCliPath) {
  const probe = spawnSync(infraCliPath, ["http-serve", "--help"], {
    encoding: "utf8",
    timeout: 10000,
  });
  return probe.status === 0;
}

async function main() {
  const repoRoot = process.cwd();
  const webText = await readFile(path.join(repoRoot, "packages/contracts/solver-http.ts"), "utf8");
  assertNoSolverJsonValue(webText);

  const explicitEnv = Boolean(process.env.INFRA_CLI_PATH?.trim());
  const infraCliPath = await resolveInfraCliPath(repoRoot);
  if (!infraCliPath) {
    if (process.env.REQUIRE_HTTP_CONTRACT_SMOKE === "1") {
      throw new Error("REQUIRE_HTTP_CONTRACT_SMOKE=1 set, but infra-cli binary was not found.");
    }
    process.stdout.write(
      "HTTP contract smoke skipped: infra-cli binary not present in CI/worktree (SolverJsonValue check passed).\n",
    );
    return;
  }

  if (!explicitEnv && process.env.REQUIRE_HTTP_CONTRACT_SMOKE !== "1" && !supportsHttpV1(infraCliPath)) {
    process.stdout.write(
      `HTTP contract smoke skipped: auto-discovered binary (${infraCliPath}) does not yet support HTTP v1 (set INFRA_CLI_PATH or REQUIRE_HTTP_CONTRACT_SMOKE=1 to enforce).\n`,
    );
    return;
  }

  await assertContractMatchesGenerated(repoRoot, infraCliPath);
  await runLiveHttpSmoke(repoRoot, infraCliPath);
  process.stdout.write(`HTTP contract smoke passed against real solver binary: ${infraCliPath}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
