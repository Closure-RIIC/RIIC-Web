import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";
import test from "node:test";
import { setTimeout, clearTimeout } from "node:timers";
import { URL } from "node:url";

const repoRoot = new URL("../", import.meta.url);

async function readRepoFile(relativePath) {
  return readFile(new URL(relativePath, repoRoot), "utf8");
}

test("CI avoids duplicate installation audits without weakening its security gate", async () => {
  const workflow = (await readRepoFile(".github/workflows/frontend-quality.yml")).replaceAll("\r\n", "\n");
  const packageJson = JSON.parse(await readRepoFile("package.json"));
  for (const job of ["static_checks", "database_integration", "release_artifact", "browser_e2e", "browser_boundaries"]) {
    const section = workflow.split(`  ${job}:\n`)[1]?.split(/^ {2}\w+:/m)[0];
    assert.ok(section, job);
    assert.match(section, /run: npm ci --no-audit --no-fund/);
  }
  const scheduled = workflow.split("  webkit_e2e:\n")[1].split(/^ {2}\w+:/m)[0];
  assert.match(scheduled, /run: npm ci\s*$/m);
  assert.doesNotMatch(scheduled, /--no-audit/);
  assert.match(workflow, /name: Security audit\s+run: npm run audit:security/);
  assert.equal(packageJson.scripts["audit:security"], "npm audit --audit-level=high");
  assert.match(workflow, /verify_result "\$RUN_CHECKS" "\$STATIC_RESULT" static/);
});

test("batched deployment inspections make one SSH call and fail closed on invalid responses", async (t) => {
  const workflow = (await readRepoFile(".github/workflows/deploy.yml")).replaceAll("\r\n", "\n");
  const gitExecPath = process.platform === "win32"
    ? spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout?.trim()
    : null;
  const gitBash = gitExecPath ? resolve(gitExecPath, "../../../bin/bash.exe") : null;
  const bash = process.env.TEST_BASH_PATH
    ?? (gitBash && existsSync(gitBash) ? gitBash : "bash");
  assert.equal(spawnSync(bash, ["--version"], { encoding: "utf8" }).status, 0,
    "Bash is required for deployment behavior tests; set TEST_BASH_PATH on Windows.");
  const digest = "a".repeat(64);
  for (const [name, good, bad] of [
    ["verify_helper", `root:root:755|6|${digest}`, [
      `root:root:777|6|${digest}`, `root:root:755|5|${digest}`,
      "root:root:755|6", "root:root:755|6|invalid",
    ]],
    ["verify_remote_archive", `123|${digest}`, [
      `124|${digest}`, `123|${"b".repeat(64)}`, "123", "123|invalid",
    ]],
  ]) {
    const body = workflow.match(new RegExp(`^          ${name}\\(\\) \\{[\\s\\S]*?^          \\}`, "m"))?.[0];
    assert.ok(body, name);
    assert.equal((body.match(/30s ssh/g) ?? []).length, 1);
    assert.match(body, /test -f '[^']+'\s+test ! -L/);
    assert.match(body, /set -eu/);
    assert.match(body, /timeout --kill-after=5s 30s ssh/);
    if (name === "verify_helper") {
      const permissionsCheck = body.indexOf("'root:root:755'");
      assert.ok(permissionsCheck >= 0 && permissionsCheck < body.indexOf("--contract-version"));
    }
    const script = `set -euo pipefail
      timeout() { shift 2; "$@"; }
      ssh() {
        printf 'FAKE_SSH_CALL\\n' >&2
        if [[ -n "$REMOTE_TEST_FAILURE" ]]; then
          "$BASH" -c '
            test() {
              if [[ "$1" == "-f" ]]; then [[ "$REMOTE_TEST_FAILURE" != "regular" ]]; return; fi
              if [[ "$1" == "!" && "$2" == "-L" ]]; then [[ "$REMOTE_TEST_FAILURE" != "symlink" ]]; return; fi
              builtin test "$@"
            }
            stat() { printf "UNSAFE_STAT_REACHED\\n" >&2; return 1; }
          '"\${!#}"
          return
        fi
        printf '%s' "$INSPECTION_RESPONSE"
        return "$SSH_EXIT"
      }
      ssh_options=(-o BatchMode=yes -o ConnectTimeout=15 -o ConnectionAttempts=2 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)
      ssh_target=fixture@example.invalid
      remote_archive=/tmp/fixture.tar.gz
      ${body}
      ${name} deploy /usr/local/sbin/arknights-infra-deploy 6
    `;
    const run = (response, status = 0, remoteTestFailure = "") => spawnSync(bash, ["--noprofile", "--norc", "-c", script], {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, INSPECTION_RESPONSE: response, SSH_EXIT: String(status), REMOTE_TEST_FAILURE: remoteTestFailure,
        DEPLOY_SSH_USER: "fixture", DEPLOY_HOST: "example.invalid",
        GITHUB_STEP_SUMMARY: "/dev/null", DEPLOY_ARCHIVE_BYTES: "123", DEPLOY_ARCHIVE_SHA256: digest },
    });
    await t.test(`${name} accepts valid metadata in one request`, () => {
      const result = run(good);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr.trim(), "FAKE_SSH_CALL");
    });
    for (const response of [...bad, "", `${good}|extra`, `${good}|`, `${good}\nextra`]) {
      await t.test(`${name} rejects ${JSON.stringify(response)}`, () => {
        const result = run(response);
        assert.notEqual(result.status, 0, result.stdout);
      });
    }
    await t.test(`${name} propagates SSH failure even with valid output`, () => {
      assert.notEqual(run(good, 42).status, 0);
    });
    for (const failure of ["regular", "symlink"]) {
      await t.test(`${name} stops the remote script before stat when ${failure} check fails`, () => {
        const result = run("", 0, failure);
        assert.notEqual(result.status, 0);
        assert.equal(result.stderr.trim(), "FAKE_SSH_CALL");
      });
    }
  }
});

test("TanStack Start commands use Vite", async () => {
  const packageJson = JSON.parse(await readRepoFile("package.json"));
  const app = JSON.parse(await readRepoFile("apps/arknights/package.json"));
  assert.equal(packageJson.scripts.build, "npm run build --workspace @riic/arknights");
  assert.equal(packageJson.scripts.dev, "npm run dev --workspace @riic/arknights --");
  assert.equal(app.scripts.build, "node ../../scripts/build-app.mjs arknights");
  const builder = await readRepoFile("scripts/build-app.mjs");
  assert.match(builder, /run-vite\.mjs/);
  assert.match(builder, /typescript\/package\.json/);
  assert.match(builder, /\["--noEmit"\]/);
  assert.equal(app.dependencies.next, undefined);
  assert.equal(app.dependencies["next-intl"], undefined);
  assert.ok(app.dependencies["@tanstack/react-start"]);
  for (const config of ["playwright.config.ts", "playwright.production.config.ts"]) {
    assert.match(await readRepoFile(config), /npm run dev -- --host/);
  }
});

test("PostgreSQL integration tests register the TypeScript path alias loader", async () => {
  const packageJson = JSON.parse(await readRepoFile("package.json"));

  assert.match(packageJson.scripts["test:auth-integration"], /--import \.\/scripts\/register-hooks\.mjs/);
});

test("business backfill shares the 30-day retention constant for scanning and expiry", async () => {
  const source = await readRepoFile("scripts/backfill-business-data.mts");

  assert.match(source, /import \{ BUSINESS_DATA_TTL_MS \}/);
  assert.match(source, /const cutoff = Date\.now\(\) - BUSINESS_DATA_TTL_MS/);
  assert.equal((source.match(/\+ BUSINESS_DATA_TTL_MS/g) ?? []).length, 2);
  assert.doesNotMatch(source, /30 \* 24 \* 60 \* 60 \* 1000/);
});

test("standalone startup resolves the solver and fixtures from its runtime, regardless of caller cwd", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "riic-runtime-cwd-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const release = join(temporary, "release");
  const runtime = join(release, ".output");
  await Promise.all(["scripts", ".output/server", ".output/bin", ".output/fixtures"].map(
    (directory) => mkdir(join(release, directory), { recursive: true }),
  ));
  await writeFile(join(release, "scripts/start-standalone.mjs"), await readRepoFile("scripts/start-standalone.mjs"));
  await writeFile(join(release, "scripts/load-env.mjs"), "export function loadEnvConfig(directory) { process.env.TEST_RUNTIME_DIRECTORY = directory; }");
  await writeFile(join(runtime, "bin/solver.marker"), "solver available");
  await writeFile(join(runtime, "fixtures/box.json"), "{\"operators\":[]}");
  await writeFile(join(runtime, "server/index.mjs"), `
    import { readFileSync } from 'node:fs';
    console.log(JSON.stringify({
      cwd: process.cwd(), environmentDirectory: process.env.TEST_RUNTIME_DIRECTORY,
      solver: readFileSync('bin/solver.marker', 'utf8'),
      fixture: JSON.parse(readFileSync('fixtures/box.json', 'utf8')),
      host: process.env.NITRO_HOST, port: process.env.PORT,
    }));
  `);
  const result = spawnSync(process.execPath, [join(release, "scripts/start-standalone.mjs"), "--hostname", "127.0.0.1", "--port", "5199"], {
    cwd: temporary, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    cwd: runtime, environmentDirectory: runtime, solver: "solver available",
    fixture: { operators: [] }, host: "127.0.0.1", port: "5199",
  });
});

test("production builds prepare a solver-free standalone runtime with static assets", async () => {
  const packageJson = JSON.parse(await readRepoFile("package.json"));
  const config = await readRepoFile("apps/arknights/vite.config.ts");
  const prepare = await readRepoFile("scripts/prepare-standalone.mjs");
  const start = await readRepoFile("scripts/start-standalone.mjs");
  const stage = await readRepoFile("scripts/stage-standalone-release.mjs");
  assert.match(config, /preset: "node-server"/);
  assert.match(config, /APP_CLIENT_BUILD_ID: environment.APP_BUILD_ID/);
  const app = JSON.parse(await readRepoFile("apps/arknights/package.json"));
  assert.equal(app.scripts.build, "node ../../scripts/build-app.mjs arknights");
  assert.match(await readRepoFile("scripts/build-app.mjs"), /if \(app === "arknights"\) await run\(path\.join\(root, "scripts\/prepare-standalone\.mjs"\)/);
  assert.equal(packageJson.scripts.start, "node scripts/start-standalone.mjs");
  assert.equal(packageJson.scripts["release:stage"], "node scripts/stage-standalone-release.mjs");
  for (const entry of ["bin/infra-cli", "bin/infra-cli.exe", ".env", ".env.production", ".env.local", ".env.production.local"]) assert.ok(prepare.includes('"' + entry + '"'));
  for (const entry of ["migrate-db", "backfill-business-data", "check-auth-readiness"]) {
    assert.ok(prepare.includes("scripts/" + entry + ".mts"));
    assert.ok(stage.includes(".output/scripts/" + entry + ".mjs"));
  }
  assert.match(prepare, /bundle: true, platform: "node"/);
  assert.match(start, /ARKNIGHTS_INFRA_HOSTNAME \|\| "0.0.0.0"/);
  assert.match(start, /process.env.PORT = String\(numericPort\)/);
  assert.match(start, /new URL\("server\/index.mjs", runtimeUrl\)/);
  assert.match(stage, /kind: "riic-web-tanstack-start"/);
  assert.match(stage, /standalone release root must not contain/);
  assert.match(stage, /dereference: true/);
  assert.match(stage, /release staging output must not already exist/);
});

test("plan-worker CLI process fails fast on invalid release sha and cleanly drains in-flight task & artifacts on SIGTERM", async () => {
  const { spawn } = await import("node:child_process");
  const badEnvResult = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--import", "./scripts/register-hooks.mjs", "scripts/plan-worker.mts"],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          DATABASE_URL: "",
          APP_RELEASE_SHA: "not-a-sha",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
  assert.notEqual(badEnvResult.code, 0);
  assert.match(badEnvResult.stderr, /\[plan-worker\] fatal:/);

  const pgDatabaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
  if (!pgDatabaseUrl) {
    return;
  }
  if (!/(?:test|integration)/i.test(new URL(pgDatabaseUrl).pathname)) {
    throw new Error("AUTH_INTEGRATION_DATABASE_URL must point to a dedicated test/integration database.");
  }

  const { Buffer } = await import("node:buffer");
  const { createServer } = await import("node:http");
  const { randomUUID } = await import("node:crypto");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { Pool } = await import("pg");
  const { encryptPlanTaskPayload } = await import("@riic/platform-server/workspace-crypto");
  const tempStorage = mkdtempSync(join(tmpdir(), "arkinfra-worker-proc-"));
  const testMasterKey = Buffer.alloc(32, 31);
  const testMasterKeysJson = JSON.stringify({ v1: `base64:${testMasterKey.toString("base64")}` });
  const testCacheHmacKey = `base64:${Buffer.alloc(32, 32).toString("base64")}`;
  const drainUserId = randomUUID();
  const drainTaskId = randomUUID();
  const drainPendingRunId = randomUUID();
  const drainPendingDir = join(tempStorage, "cli-runs", `pending-${drainPendingRunId}`);
  const pool = new Pool({ connectionString: pgDatabaseUrl, max: 2 });

  const makeDrainShift = (index, duration_hours) => ({
    index,
    duration_hours,
    efficiencies: {
      manufacture_efficiency: 1,
      power_efficiency: 1,
      trade_efficiency: 1,
      weighted_manufacture: duration_hours / 24,
      weighted_power: duration_hours / 24,
      weighted_trade: duration_hours / 24,
    },
    events: {},
    warnings: [],
    rooms: [{ room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] }],
  });

  const solveResultPayload = {
    contract_version: 2,
    profile: {
      schema_version: 5,
      rotation_profile: "abc_12_6_6",
      layout_label: "243",
      operbox_label: "drain-test",
      baseline_label: "产品推荐基准",
      summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1 },
      domains: [{
        id: "trade",
        label: "贸易",
        current: { operators: ["阿米娅"] },
        baseline: { operators: ["阿米娅"] },
        gap_ratio: 0,
        severity: "ok",
      }],
      rotation: {
        daily_trade_efficiency: 1,
        daily_manufacture_efficiency: 1,
        daily_power_efficiency: 1,
      },
      baseline_rotation: {
        daily_trade_efficiency: 0,
        daily_manufacture_efficiency: 0,
        daily_power_efficiency: 0,
      },
      actions: [],
      flags: [],
      narration_hints: [],
    },
    schedule: {
      profile_key: "abc_12_6_6",
      rotation_mode: "timed",
      execution_complete: true,
      daily_is_estimate: false,
      daily: { trade: 1, manufacture: 1, power: 1, production: { lmd: 100, pure_gold: 10, battle_records: 10, originium_shards: 0, orundum: 0 } },
      drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
      warnings: [],
      shifts: [makeDrainShift(0, 12), makeDrainShift(1, 6), makeDrainShift(2, 6)],
    },
    training_advice: { schema_version: 2, context: {}, newbie_section_status: "complete", incomplete_newbie: [], combinations: [], recommendations: [] },
  };

  let jobPollCount = 0;
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          http_api_version: "v1",
          data_fingerprint: "fp-proc-test",
          solver_executable_sha256: "a".repeat(64),
          lanes: { fast: { busy: 0, total: 1 }, slow: { busy: 0, total: 1 } },
        }),
      );
      return;
    }
    if (req.method === "GET" && url === "/v1/capabilities") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          http_api_version: "v1",
          contract_version: 2,
          schedule_model: "isomorphic_shifts_v1",
          solver_executable_sha256: "a".repeat(64),
          data_fingerprint: "fp-proc-test",
          features: ["solve"],
          lanes: { fast: { busy: 0, total: 1 }, slow: { busy: 0, total: 1 } },
        }),
      );
      return;
    }
    if (req.method === "POST" && url === "/v1/jobs") {
      req.resume();
      req.on("end", () => {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({
          job_id: "job-000000000001-1",
          client_job_key: `task:${drainTaskId}:attempt:1`,
          task_id: drainTaskId,
          attempt: 1,
          status: "pending",
        }));
      });
      return;
    }
    if (req.method === "GET" && url === "/v1/jobs/job-000000000001-1") {
      jobPollCount += 1;
      const delayMs = jobPollCount === 1 ? 150 : 0;
      setTimeout(() => {
        res.writeHead(200, {
          "content-type": "application/json",
          "x-solver-executable-sha256": "a".repeat(64),
          "x-solver-data-fingerprint": "fp-proc-test",
        });
        res.end(JSON.stringify({
          job_id: "job-000000000001-1",
          client_job_key: `task:${drainTaskId}:attempt:1`,
          task_id: drainTaskId,
          attempt: 1,
          status: "succeeded",
          elapsed_ms: 15,
          result: solveResultPayload,
        }));
      }, delayMs);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "NOT_FOUND", message: "not found", retryable: false }));
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    const workerExit = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--import", "./scripts/register-hooks.mjs", "scripts/plan-worker.mts"],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            NODE_ENV: "development",
            APP_RELEASE_SHA: "a".repeat(40),
            BETA_STORAGE_DIR: tempStorage,
            BETA_CLI_RUN_DIR: join(tempStorage, "cli-runs"),
            INFRA_SOLVER_MODE: "http",
            INFRA_SOLVER_URL: `http://127.0.0.1:${address.port}`,
            INFRA_CLI_EXPECTED_SHA256: "a".repeat(64),
            DATABASE_URL: pgDatabaseUrl,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      let signaled = false;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`plan-worker startup/shutdown test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 15_000);
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        if (
          !signaled
          && stdout.includes("[plan-worker] started")
          && stdout.includes("[plan-worker] artifact recovery queued=")
        ) {
          signaled = true;
          if (process.platform === "win32") {
            child.kill();
          } else {
            child.kill("SIGTERM");
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });

    assert.match(workerExit.stdout, /\[plan-worker\] started/);
    if (process.platform !== "win32") {
      assert.equal(workerExit.code, 0, `stderr=${workerExit.stderr}`);
      assert.match(workerExit.stdout, /\[plan-worker\] stopped/);
    }

    // Seed an active pending task AND a pending artifact envelope so SIGTERM drains real in-flight execution & artifact finalization.
    const layout = { template: "243", drone_cap: 0, scenario: {}, rooms: [{ id: "control_center", kind: "control_center", level: 5 }] };
    const operbox = [{ id: "char_002_amiya", name: "阿米娅", own: true, elite: 2, level: 80, potential: 6, rarity: 5 }];
    const taskPayload = {
      layout,
      operbox,
      sourceName: "drain-test",
      sourceType: "maa",
      rotation: "abc_12_6_6",
      fiammettaEnable: false,
      supportCombinationsEnable: false,
      layoutTemplate: "243",
      roomCount: 1,
      operatorCount: 1,
      dataOwnerTag: null,
      calculationContext: { presetLabel: "243", layout, rotationProfile: "abc_12_6_6", fiammettaEnabled: false },
      operboxContentHmac: null,
      operboxHmacKeyVersion: null,
      cacheReferenceUserId: drainUserId,
    };
    const envelope = encryptPlanTaskPayload({
      userId: drainUserId,
      taskId: drainTaskId,
      plaintext: JSON.stringify(taskPayload),
      activeVersion: "v1",
      masterKey: testMasterKey,
    });
    await pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
       VALUES ($1, 'Worker Drain Test', $2, true, now(), now())`,
      [drainUserId, `${drainUserId}@example.test`],
    );
    await pool.query(
      `INSERT INTO app.plan_task
       (id, user_id, account_class, request_ip_hmac, status, encrypted_payload, payload_iv, wrapped_data_key, wrapped_key_iv, key_version, schema_version, expires_at)
       VALUES ($1, $2, 'established', $3, 'pending', $4, $5, $6, $7, $8, $9, now() + interval '1 hour')`,
      [drainTaskId, drainUserId, "e".repeat(64), envelope.encryptedPayload, envelope.payloadIv, envelope.wrappedDataKey, envelope.wrappedKeyIv, envelope.keyVersion, envelope.schemaVersion],
    );
    await pool.query(
      `INSERT INTO app.plan_run
       (diagnostic_id, user_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, artifact_status, created_at, expires_at)
       VALUES ($1, $2, 'maa', 'success', '243', 1, 1, 'abc_12_6_6', false, 'pending', now(), now() + interval '1 hour')`,
      [drainPendingRunId, drainUserId],
    );
    await mkdir(drainPendingDir, { recursive: true });
    await writeFile(
      join(drainPendingDir, "run-envelope.json"),
      JSON.stringify({
        version: "plan-run-envelope-v1",
        diagnosticId: drainPendingRunId,
        dataOwnerTag: null,
        result: { success: true, runId: drainPendingRunId, startedAt: new Date().toISOString(), durationMs: 10, solverDurationMs: 8 },
      }),
    );

    const gracefulDrain = await new Promise((resolve, reject) => {
      const commonEnv = {
        ...process.env,
        NODE_ENV: "development",
        APP_RELEASE_SHA: "a".repeat(40),
        BETA_BUSINESS_DB_ENABLED: "1",
        BETA_BUSINESS_DB_READ_ENABLED: "1",
        BETA_STORAGE_DIR: tempStorage,
        BETA_CLI_RUN_DIR: join(tempStorage, "cli-runs"),
        BETA_FEEDBACK_DIR: join(tempStorage, "feedback"),
        WORKSPACE_ACTIVE_KEY_VERSION: "v1",
        WORKSPACE_MASTER_KEYS: testMasterKeysJson,
        PLAN_CACHE_HMAC_KEY: testCacheHmacKey,
        PLAN_CACHE_ENABLED: "0",
        INFRA_SOLVER_MODE: "http",
        INFRA_SOLVER_URL: `http://127.0.0.1:${address.port}`,
        INFRA_CLI_EXPECTED_SHA256: "a".repeat(64),
        DATABASE_URL: pgDatabaseUrl,
      };
      const args = process.platform === "win32"
        ? [
            "--experimental-strip-types",
            "--import",
            "./scripts/register-hooks.mjs",
            "--input-type=module",
            "-e",
            `import { runPlanWorker } from "./scripts/plan-worker-runtime.mts"; let buf = ""; let emitted = false; const origLog = console.log; console.log = (...a) => { origLog(...a); buf += String(a[0] ?? "") + "\\n"; if (!emitted && buf.includes("executing task ${drainTaskId}") && buf.includes("[plan-worker] artifact recovery queued=")) { emitted = true; setTimeout(() => process.emit("SIGTERM"), 20); } }; await runPlanWorker();`,
          ]
        : [
            "--experimental-strip-types",
            "--import",
            "./scripts/register-hooks.mjs",
            "scripts/plan-worker.mts",
          ];
      const child = spawn(process.execPath, args, {
        cwd: repoRoot,
        env: commonEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let triggered = false;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`graceful SIGTERM drain test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 15_000);
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        if (
          process.platform !== "win32"
          && !triggered
          && stdout.includes(`executing task ${drainTaskId}`)
          && stdout.includes("[plan-worker] artifact recovery queued=")
        ) {
          triggered = true;
          child.kill("SIGTERM");
        }
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(gracefulDrain.code, 0, `stderr=${gracefulDrain.stderr}`);
    assert.match(gracefulDrain.stdout, /\[plan-worker\] executing task|executing task/);
    assert.match(gracefulDrain.stdout, /\[plan-worker\] shutting down/);
    assert.match(gracefulDrain.stdout, /\[plan-worker\] stopped/);

    const drainedTask = await pool.query("SELECT status FROM app.plan_task WHERE id = $1", [drainTaskId]);
    assert.equal(drainedTask.rows[0]?.status, "done", "in-flight task must finish before SIGTERM exit");
    const drainedRun = await pool.query("SELECT artifact_status FROM app.plan_run WHERE diagnostic_id = $1", [drainPendingRunId]);
    assert.equal(drainedRun.rows[0]?.artifact_status, "complete", "pending artifact must finalize before SIGTERM exit");
    assert.equal(existsSync(join(drainPendingDir, "artifact-finalized.json")), true);
  } finally {
    await pool.query("DELETE FROM app.plan_run WHERE user_id = $1", [drainUserId]).catch(() => undefined);
    await pool.query('DELETE FROM "user" WHERE id = $1', [drainUserId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tempStorage, { recursive: true, force: true });
  }
});

test("plan-worker awaits an in-flight artifact recovery scan on SIGTERM before draining finalizers and ending PG pool", async (t) => {
  const pgDatabaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
  if (!pgDatabaseUrl) {
    t.skip("AUTH_INTEGRATION_DATABASE_URL not set");
    return;
  }
  if (!/(?:test|integration)/i.test(new URL(pgDatabaseUrl).pathname)) {
    throw new Error("AUTH_INTEGRATION_DATABASE_URL must point to a dedicated test/integration database.");
  }

  const { Buffer } = await import("node:buffer");
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const { randomUUID } = await import("node:crypto");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { Pool } = await import("pg");
  const tempStorage = mkdtempSync(join(tmpdir(), "arkinfra-worker-inflight-scan-"));
  const testMasterKey = Buffer.alloc(32, 33);
  const testMasterKeysJson = JSON.stringify({ v1: `base64:${testMasterKey.toString("base64")}` });
  const testCacheHmacKey = `base64:${Buffer.alloc(32, 34).toString("base64")}`;
  const scanUserId = randomUUID();
  const scanPendingRunId = randomUUID();
  const scanPendingDir = join(tempStorage, "cli-runs", `pending-inflight-${scanPendingRunId}`);
  const pool = new Pool({ connectionString: pgDatabaseUrl, max: 2 });

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, http_api_version: "v1", data_fingerprint: "fp-scan-test", solver_executable_sha256: "a".repeat(64) }));
      return;
    }
    if (req.method === "GET" && url === "/v1/capabilities") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        http_api_version: "v1",
        contract_version: 2,
        schedule_model: "isomorphic_shifts_v1",
        solver_executable_sha256: "a".repeat(64),
        data_fingerprint: "fp-scan-test",
        features: ["solve"],
        lanes: { fast: { busy: 0, total: 1 }, slow: { busy: 0, total: 1 } },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  try {
    await pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
       VALUES ($1, 'Inflight Scan Test', $2, true, now(), now())`,
      [scanUserId, `${scanUserId}@example.test`],
    );
    await pool.query(
      `INSERT INTO app.plan_run
       (diagnostic_id, user_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, artifact_status, created_at, expires_at)
       VALUES ($1, $2, 'maa', 'success', '243', 1, 1, 'abc_12_6_6', false, 'pending', now(), now() + interval '1 hour')`,
      [scanPendingRunId, scanUserId],
    );
    await mkdir(scanPendingDir, { recursive: true });
    await writeFile(
      join(scanPendingDir, "run-envelope.json"),
      JSON.stringify({
        version: "plan-run-envelope-v1",
        diagnosticId: scanPendingRunId,
        dataOwnerTag: null,
        result: { success: true, runId: scanPendingRunId, startedAt: new Date().toISOString(), durationMs: 10, solverDurationMs: 8 },
      }),
    );

    const outcome = await new Promise((resolve, reject) => {
      const commonEnv = {
        ...process.env,
        NODE_ENV: "development",
        APP_RELEASE_SHA: "a".repeat(40),
        BETA_BUSINESS_DB_ENABLED: "1",
        BETA_BUSINESS_DB_READ_ENABLED: "1",
        BETA_STORAGE_DIR: tempStorage,
        BETA_CLI_RUN_DIR: join(tempStorage, "cli-runs"),
        BETA_FEEDBACK_DIR: join(tempStorage, "feedback"),
        WORKSPACE_ACTIVE_KEY_VERSION: "v1",
        WORKSPACE_MASTER_KEYS: testMasterKeysJson,
        PLAN_CACHE_HMAC_KEY: testCacheHmacKey,
        PLAN_CACHE_ENABLED: "0",
        INFRA_SOLVER_MODE: "http",
        INFRA_SOLVER_URL: `http://127.0.0.1:${address.port}`,
        INFRA_CLI_EXPECTED_SHA256: "a".repeat(64),
        DATABASE_URL: pgDatabaseUrl,
      };
      const script = [
        'import { resumePendingPlanArtifactFinalizations } from "@riic/platform-server/infra";',
        'import { runPlanWorker } from "./scripts/plan-worker-runtime.mts";',
        "await runPlanWorker({",
        "  resumePendingArtifacts: async (opts) => {",
        '    console.log("[test] recovery-scan-started");',
        "    setTimeout(() => process.emit(\"SIGTERM\"), 20);",
        "    await new Promise((r) => setTimeout(r, 200));",
        "    const count = await resumePendingPlanArtifactFinalizations(opts);",
        '    console.log("[test] recovery-scan-finished=" + count);',
        "    return count;",
        "  },",
        "});",
      ].join("\n");
      const child = spawn(process.execPath, [
        "--experimental-strip-types",
        "--import",
        "./scripts/register-hooks.mjs",
        "--input-type=module",
        "-e",
        script,
      ], {
        cwd: repoRoot,
        env: commonEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`in-flight recovery scan SIGTERM test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 15_000);
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(outcome.code, 0, `stderr=${outcome.stderr}`);
    const scanStartedAt = outcome.stdout.indexOf("[test] recovery-scan-started");
    const shuttingDownAt = outcome.stdout.indexOf("[plan-worker] shutting down");
    const scanFinishedAt = outcome.stdout.indexOf("[test] recovery-scan-finished=1");
    const queuedAt = outcome.stdout.indexOf("[plan-worker] artifact recovery queued=1");
    const stoppedAt = outcome.stdout.indexOf("[plan-worker] stopped");
    assert.ok(scanStartedAt >= 0, outcome.stdout);
    assert.ok(shuttingDownAt > scanStartedAt, outcome.stdout);
    assert.ok(scanFinishedAt > shuttingDownAt, outcome.stdout);
    assert.ok(queuedAt > scanFinishedAt, outcome.stdout);
    assert.ok(stoppedAt > queuedAt, outcome.stdout);

    const drainedRun = await pool.query("SELECT artifact_status FROM app.plan_run WHERE diagnostic_id = $1", [scanPendingRunId]);
    assert.equal(drainedRun.rows[0]?.artifact_status, "complete", "in-flight scan must enqueue and finalize before PG pool closes");
    assert.equal(existsSync(join(scanPendingDir, "artifact-finalized.json")), true);
  } finally {
    await pool.query("DELETE FROM app.plan_run WHERE user_id = $1", [scanUserId]).catch(() => undefined);
    await pool.query('DELETE FROM "user" WHERE id = $1', [scanUserId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tempStorage, { recursive: true, force: true });
  }
});

test("plan-worker registers SIGTERM before recovery/LISTEN and cancels overdue recovery scan when shutdown budget expires", async (t) => {
  const pgDatabaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
  if (!pgDatabaseUrl) {
    t.skip("AUTH_INTEGRATION_DATABASE_URL not set");
    return;
  }
  if (!/(?:test|integration)/i.test(new URL(pgDatabaseUrl).pathname)) {
    throw new Error("AUTH_INTEGRATION_DATABASE_URL must point to a dedicated test/integration database.");
  }

  const { Buffer } = await import("node:buffer");
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const { randomUUID } = await import("node:crypto");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { Pool } = await import("pg");
  const tempStorage = mkdtempSync(join(tmpdir(), "arkinfra-worker-budget-cancel-"));
  const testMasterKey = Buffer.alloc(32, 35);
  const testMasterKeysJson = JSON.stringify({ v1: `base64:${testMasterKey.toString("base64")}` });
  const testCacheHmacKey = `base64:${Buffer.alloc(32, 36).toString("base64")}`;
  const scanUserId = randomUUID();
  const stagedRunId = randomUUID();
  const stagedTaskId = randomUUID();
  const stagedDir = join(tempStorage, "cli-runs", `staged-budget-${stagedRunId}`);
  const pool = new Pool({ connectionString: pgDatabaseUrl, max: 2 });

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, http_api_version: "v1", data_fingerprint: "fp-budget-test", solver_executable_sha256: "a".repeat(64) }));
      return;
    }
    if (req.method === "GET" && url === "/v1/capabilities") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        http_api_version: "v1",
        contract_version: 2,
        schedule_model: "isomorphic_shifts_v1",
        solver_executable_sha256: "a".repeat(64),
        data_fingerprint: "fp-budget-test",
        features: ["solve"],
        lanes: { fast: { busy: 0, total: 1 }, slow: { busy: 0, total: 1 } },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  try {
    await pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
       VALUES ($1, 'Budget Cancel Test', $2, true, now(), now())`,
      [scanUserId, `${scanUserId}@example.test`],
    );
    await pool.query(
      `INSERT INTO app.plan_run
       (diagnostic_id, user_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, artifact_status, created_at, expires_at)
       VALUES ($1, $2, 'maa', 'success', '243', 1, 1, 'abc_12_6_6', false, 'pending', now(), now() + interval '1 hour')`,
      [stagedRunId, scanUserId],
    );
    await mkdir(stagedDir, { recursive: true });
    await writeFile(
      join(stagedDir, "run-envelope.staged.json"),
      JSON.stringify({
        version: "plan-run-envelope-v1",
        diagnosticId: stagedRunId,
        taskId: stagedTaskId,
        attempt: 1,
        dataOwnerTag: null,
        result: { success: true, runId: stagedRunId, startedAt: new Date().toISOString(), durationMs: 10, solverDurationMs: 8 },
      }),
    );

    const outcome = await new Promise((resolve, reject) => {
      const commonEnv = {
        ...process.env,
        NODE_ENV: "development",
        APP_RELEASE_SHA: "a".repeat(40),
        BETA_BUSINESS_DB_ENABLED: "1",
        BETA_BUSINESS_DB_READ_ENABLED: "1",
        BETA_STORAGE_DIR: tempStorage,
        BETA_CLI_RUN_DIR: join(tempStorage, "cli-runs"),
        BETA_FEEDBACK_DIR: join(tempStorage, "feedback"),
        WORKSPACE_ACTIVE_KEY_VERSION: "v1",
        WORKSPACE_MASTER_KEYS: testMasterKeysJson,
        PLAN_CACHE_HMAC_KEY: testCacheHmacKey,
        PLAN_CACHE_ENABLED: "0",
        INFRA_SOLVER_MODE: "http",
        INFRA_SOLVER_URL: `http://127.0.0.1:${address.port}`,
        INFRA_CLI_EXPECTED_SHA256: "a".repeat(64),
        DATABASE_URL: pgDatabaseUrl,
      };
      const script = [
        'import { resumePendingPlanArtifactFinalizations } from "@riic/platform-server/infra";',
        'import { runPlanWorker } from "./scripts/plan-worker-runtime.mts";',
        "let unblockAfterBudget;",
        "const lateResolution = new Promise((resolve) => { unblockAfterBudget = resolve; });",
        "await runPlanWorker({",
        "  shutdownBudgetMs: 80,",
        "  resumePendingArtifacts: async (opts) => {",
        '    console.log("[test] immediate-sigterm-at-scan-start");',
        '    process.emit("SIGTERM");',
        "    return await resumePendingPlanArtifactFinalizations({",
        "      ...opts,",
        "      inspectTaskAttempt: async () => {",
        "        await new Promise((r) => setTimeout(r, 250));",
        '        console.log("[test] inspect-settled-aborted=" + Boolean(opts?.signal?.aborted));',
        "        setTimeout(unblockAfterBudget, 30);",
        '        return "committed_run";',
        "      },",
        "    });",
        "  },",
        "});",
        "await lateResolution;",
      ].join("\n");
      const child = spawn(process.execPath, [
        "--experimental-strip-types",
        "--import",
        "./scripts/register-hooks.mjs",
        "--input-type=module",
        "-e",
        script,
      ], {
        cwd: repoRoot,
        env: commonEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`budget-cancel SIGTERM test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 15_000);
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(outcome.code, 0, `stderr=${outcome.stderr}`);
    assert.ok(outcome.stdout.includes("[test] immediate-sigterm-at-scan-start"), outcome.stdout);
    assert.ok(outcome.stdout.includes("[plan-worker] shutting down"), outcome.stdout);
    assert.ok(outcome.stdout.includes("[plan-worker] stopped"), outcome.stdout);
    assert.ok(outcome.stderr.includes("exceeded the 30s shutdown budget"), outcome.stderr);
    assert.ok(outcome.stdout.includes("[test] inspect-settled-aborted=true"), outcome.stdout);
    assert.equal(outcome.stdout.includes("[plan-worker] artifact recovery queued="), false, outcome.stdout);
    assert.equal(existsSync(join(stagedDir, "run-envelope.staged.json")), true, "cancelled scan must not promote staged envelope");
    assert.equal(existsSync(join(stagedDir, "run-envelope.json")), false, "cancelled scan must not promote staged envelope");
    assert.equal(existsSync(join(stagedDir, "artifact-finalized.json")), false, "cancelled scan must not enqueue finalizer");
    const runAfterCancel = await pool.query("SELECT artifact_status FROM app.plan_run WHERE diagnostic_id = $1", [stagedRunId]);
    assert.equal(runAfterCancel.rows[0]?.artifact_status, "pending");
  } finally {
    await pool.query("DELETE FROM app.plan_run WHERE user_id = $1", [scanUserId]).catch(() => undefined);
    await pool.query('DELETE FROM "user" WHERE id = $1', [scanUserId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tempStorage, { recursive: true, force: true });
  }
});

test("plan-worker starts recovery shutdown budget on first SIGTERM even while LISTEN is still pending", async (t) => {
  const pgDatabaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
  if (!pgDatabaseUrl) {
    t.skip("AUTH_INTEGRATION_DATABASE_URL not set");
    return;
  }
  if (!/(?:test|integration)/i.test(new URL(pgDatabaseUrl).pathname)) {
    throw new Error("AUTH_INTEGRATION_DATABASE_URL must point to a dedicated test/integration database.");
  }

  const { Buffer } = await import("node:buffer");
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const { randomUUID } = await import("node:crypto");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { Pool } = await import("pg");
  const tempStorage = mkdtempSync(join(tmpdir(), "arkinfra-worker-slow-listen-"));
  const testMasterKey = Buffer.alloc(32, 37);
  const testMasterKeysJson = JSON.stringify({ v1: `base64:${testMasterKey.toString("base64")}` });
  const testCacheHmacKey = `base64:${Buffer.alloc(32, 38).toString("base64")}`;
  const scanUserId = randomUUID();
  const stagedRunId = randomUUID();
  const stagedTaskId = randomUUID();
  const stagedDir = join(tempStorage, "cli-runs", `slow-listen-${stagedRunId}`);
  const pool = new Pool({ connectionString: pgDatabaseUrl, max: 2 });

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, http_api_version: "v1", data_fingerprint: "fp-slow-listen", solver_executable_sha256: "a".repeat(64) }));
      return;
    }
    if (req.method === "GET" && url === "/v1/capabilities") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        http_api_version: "v1",
        contract_version: 2,
        schedule_model: "isomorphic_shifts_v1",
        solver_executable_sha256: "a".repeat(64),
        data_fingerprint: "fp-slow-listen",
        features: ["solve"],
        lanes: { fast: { busy: 0, total: 1 }, slow: { busy: 0, total: 1 } },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  try {
    await pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
       VALUES ($1, 'Slow Listen Budget Test', $2, true, now(), now())`,
      [scanUserId, `${scanUserId}@example.test`],
    );
    await pool.query(
      `INSERT INTO app.plan_run
       (diagnostic_id, user_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, artifact_status, created_at, expires_at)
       VALUES ($1, $2, 'maa', 'success', '243', 1, 1, 'abc_12_6_6', false, 'pending', now(), now() + interval '1 hour')`,
      [stagedRunId, scanUserId],
    );
    await mkdir(stagedDir, { recursive: true });
    await writeFile(
      join(stagedDir, "run-envelope.staged.json"),
      JSON.stringify({
        version: "plan-run-envelope-v1",
        diagnosticId: stagedRunId,
        taskId: stagedTaskId,
        attempt: 1,
        dataOwnerTag: null,
        result: { success: true, runId: stagedRunId, startedAt: new Date().toISOString(), durationMs: 10, solverDurationMs: 8 },
      }),
    );

    const outcome = await new Promise((resolve, reject) => {
      const commonEnv = {
        ...process.env,
        NODE_ENV: "development",
        APP_RELEASE_SHA: "a".repeat(40),
        BETA_BUSINESS_DB_ENABLED: "1",
        BETA_BUSINESS_DB_READ_ENABLED: "1",
        BETA_STORAGE_DIR: tempStorage,
        BETA_CLI_RUN_DIR: join(tempStorage, "cli-runs"),
        BETA_FEEDBACK_DIR: join(tempStorage, "feedback"),
        WORKSPACE_ACTIVE_KEY_VERSION: "v1",
        WORKSPACE_MASTER_KEYS: testMasterKeysJson,
        PLAN_CACHE_HMAC_KEY: testCacheHmacKey,
        PLAN_CACHE_ENABLED: "0",
        INFRA_SOLVER_MODE: "http",
        INFRA_SOLVER_URL: `http://127.0.0.1:${address.port}`,
        INFRA_CLI_EXPECTED_SHA256: "a".repeat(64),
        DATABASE_URL: pgDatabaseUrl,
      };
      const script = [
        'import { resumePendingPlanArtifactFinalizations } from "@riic/platform-server/infra";',
        'import { runPlanWorker } from "./scripts/plan-worker-runtime.mts";',
        "let listenResolved = false;",
        "let unblockAfterBudget;",
        "const lateResolution = new Promise((resolve) => { unblockAfterBudget = resolve; });",
        "await runPlanWorker({",
        "  shutdownBudgetMs: 80,",
        "  listenForTasks: async () => {",
        "    setTimeout(() => {",
        '      console.log("[test] sigterm-while-listen-pending");',
        '      process.emit("SIGTERM");',
        "    }, 20);",
        "    await new Promise((r) => setTimeout(r, 350));",
        "    listenResolved = true;",
        '    console.log("[test] listen-resolved");',
        "    return async () => {};",
        "  },",
        "  resumePendingArtifacts: async (opts) => {",
        "    opts?.signal?.addEventListener('abort', () => {",
        '      console.log("[test] scan-aborted-before-listen=" + String(!listenResolved));',
        "    }, { once: true });",
        "    return await resumePendingPlanArtifactFinalizations({",
        "      ...opts,",
        "      inspectTaskAttempt: async () => {",
        "        await new Promise((r) => setTimeout(r, 220));",
        '        console.log("[test] inspect-settled-aborted=" + Boolean(opts?.signal?.aborted));',
        "        setTimeout(unblockAfterBudget, 30);",
        '        return "committed_run";',
        "      },",
        "    });",
        "  },",
        "});",
        "await lateResolution;",
      ].join("\n");
      const child = spawn(process.execPath, [
        "--experimental-strip-types",
        "--import",
        "./scripts/register-hooks.mjs",
        "--input-type=module",
        "-e",
        script,
      ], {
        cwd: repoRoot,
        env: commonEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`slow-listen budget test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 15_000);
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(outcome.code, 0, `stderr=${outcome.stderr}`);
    assert.ok(outcome.stdout.includes("[test] sigterm-while-listen-pending"), outcome.stdout);
    assert.ok(outcome.stdout.includes("[test] scan-aborted-before-listen=true"), outcome.stdout);
    assert.ok(outcome.stdout.includes("[test] inspect-settled-aborted=true"), outcome.stdout);
    assert.ok(outcome.stdout.includes("[test] listen-resolved"), outcome.stdout);
    assert.ok(outcome.stdout.includes("[plan-worker] stopped"), outcome.stdout);
    assert.ok(outcome.stderr.includes("exceeded the 30s shutdown budget"), outcome.stderr);
    assert.equal(outcome.stdout.includes("[plan-worker] artifact recovery queued="), false, outcome.stdout);
    assert.equal(existsSync(join(stagedDir, "run-envelope.staged.json")), true);
    assert.equal(existsSync(join(stagedDir, "run-envelope.json")), false);
    assert.equal(existsSync(join(stagedDir, "artifact-finalized.json")), false);
    const runAfterCancel = await pool.query("SELECT artifact_status FROM app.plan_run WHERE diagnostic_id = $1", [stagedRunId]);
    assert.equal(runAfterCancel.rows[0]?.artifact_status, "pending");
  } finally {
    await pool.query("DELETE FROM app.plan_run WHERE user_id = $1", [scanUserId]).catch(() => undefined);
    await pool.query('DELETE FROM "user" WHERE id = $1', [scanUserId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(tempStorage, { recursive: true, force: true });
  }
});

test("inspectTaskAttempt checks AbortSignal inside PG transaction and stops issuing subsequent queries before pool.end()", async (t) => {
  const pgDatabaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
  if (!pgDatabaseUrl) {
    t.skip("AUTH_INTEGRATION_DATABASE_URL not set");
    return;
  }
  if (!/(?:test|integration)/i.test(new URL(pgDatabaseUrl).pathname)) {
    throw new Error("AUTH_INTEGRATION_DATABASE_URL must point to a dedicated test/integration database.");
  }

  const { Buffer } = await import("node:buffer");
  const { spawn } = await import("node:child_process");
  const { randomUUID } = await import("node:crypto");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { Pool } = await import("pg");
  const tempStorage = mkdtempSync(join(tmpdir(), "arkinfra-tx-abort-inspect-"));
  const testMasterKey = Buffer.alloc(32, 39);
  const testMasterKeysJson = JSON.stringify({ v1: `base64:${testMasterKey.toString("base64")}` });
  const testCacheHmacKey = `base64:${Buffer.alloc(32, 40).toString("base64")}`;
  const scanUserId = randomUUID();
  const stagedRunId = randomUUID();
  const stagedTaskId = randomUUID();
  const stagedDir = join(tempStorage, "cli-runs", `tx-abort-${stagedRunId}`);
  const pool = new Pool({ connectionString: pgDatabaseUrl, max: 2 });

  try {
    await pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
       VALUES ($1, 'Tx Abort Inspect Test', $2, true, now(), now())`,
      [scanUserId, `${scanUserId}@example.test`],
    );
    await pool.query(
      `INSERT INTO app.plan_run
       (diagnostic_id, user_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, artifact_status, created_at, expires_at)
       VALUES ($1, $2, 'maa', 'success', '243', 1, 1, 'abc_12_6_6', false, 'pending', now(), now() + interval '1 hour')`,
      [stagedRunId, scanUserId],
    );
    await mkdir(stagedDir, { recursive: true });
    await writeFile(
      join(stagedDir, "run-envelope.staged.json"),
      JSON.stringify({
        version: "plan-run-envelope-v1",
        diagnosticId: stagedRunId,
        taskId: stagedTaskId,
        attempt: 1,
        dataOwnerTag: null,
        result: { success: true, runId: stagedRunId, startedAt: new Date().toISOString(), durationMs: 10, solverDurationMs: 8 },
      }),
    );

    const outcome = await new Promise((resolve, reject) => {
      const commonEnv = {
        ...process.env,
        NODE_ENV: "development",
        BETA_BUSINESS_DB_ENABLED: "1",
        BETA_BUSINESS_DB_READ_ENABLED: "1",
        BETA_STORAGE_DIR: tempStorage,
        BETA_CLI_RUN_DIR: join(tempStorage, "cli-runs"),
        BETA_FEEDBACK_DIR: join(tempStorage, "feedback"),
        WORKSPACE_ACTIVE_KEY_VERSION: "v1",
        WORKSPACE_MASTER_KEYS: testMasterKeysJson,
        PLAN_CACHE_HMAC_KEY: testCacheHmacKey,
        DATABASE_URL: pgDatabaseUrl,
      };
      const script = [
        'import { getDatabasePool } from "@riic/platform-server/db";',
        'import { resumePendingPlanArtifactFinalizations } from "@riic/platform-server/infra";',
        "const pool = getDatabasePool();",
        "const origConnect = pool.connect.bind(pool);",
        "const queries = [];",
        "const controller = new AbortController();",
        "const wrapped = new WeakSet();",
        "pool.connect = async (...args) => {",
        "  const client = await origConnect(...args);",
        "  if (!wrapped.has(client)) {",
        "    wrapped.add(client);",
        "    const origQuery = client.query.bind(client);",
        "    client.query = async (...qArgs) => {",
        '      const text = typeof qArgs[0] === "string" ? qArgs[0] : String(qArgs[0]?.text ?? "");',
        "      queries.push(text.replace(/\\s+/g, ' ').trim());",
        "      if (/FOR UPDATE SKIP LOCKED/i.test(text)) {",
        "        const res = await origQuery(...qArgs);",
        "        controller.abort(new Error('budget-expired-after-first-query'));",
        "        return res;",
        "      }",
        "      return await origQuery(...qArgs);",
        "    };",
        "  }",
        "  return client;",
        "};",
        "const resumed = await resumePendingPlanArtifactFinalizations({ signal: controller.signal });",
        "await pool.end();",
        "console.log(JSON.stringify({ resumed, queries }));",
      ].join("\n");
      const child = spawn(process.execPath, [
        "--experimental-strip-types",
        "--import",
        "./scripts/register-hooks.mjs",
        "--input-type=module",
        "-e",
        script,
      ], {
        cwd: repoRoot,
        env: commonEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`tx-abort-inspect test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 15_000);
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(outcome.code, 0, `stderr=${outcome.stderr}`);
    const parsed = JSON.parse(outcome.stdout.trim().split(/\r?\n/).pop() ?? "{}");
    assert.equal(parsed.resumed, 0);
    assert.equal(parsed.queries.some((sqlText) => /FOR UPDATE SKIP LOCKED/i.test(sqlText)), true);
    assert.equal(
      parsed.queries.some((sqlText) => /SELECT\s+id\s+FROM\s+app\.plan_task/i.test(sqlText)),
      false,
      `aborted tx must not issue second plan_task existence query: ${JSON.stringify(parsed.queries)}`,
    );
    assert.equal(
      parsed.queries.some((sqlText) => /FROM\s+app\.plan_run/i.test(sqlText)),
      false,
      `aborted tx must not issue plan_run query: ${JSON.stringify(parsed.queries)}`,
    );
    assert.equal(existsSync(join(stagedDir, "run-envelope.staged.json")), true);
    assert.equal(existsSync(join(stagedDir, "run-envelope.json")), false);
  } finally {
    await pool.query("DELETE FROM app.plan_run WHERE user_id = $1", [scanUserId]).catch(() => undefined);
    await pool.query('DELETE FROM "user" WHERE id = $1', [scanUserId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    rmSync(tempStorage, { recursive: true, force: true });
  }
});

test("findPlanRunRecord issues only 1 SQL when aborted under real PG table lock and destroys client so pool.end() completes", async (t) => {
  const pgDatabaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
  if (!pgDatabaseUrl) {
    t.skip("AUTH_INTEGRATION_DATABASE_URL is not configured");
    return;
  }
  if (!/(?:test|integration)/i.test(new URL(pgDatabaseUrl).pathname)) {
    throw new Error("AUTH_INTEGRATION_DATABASE_URL must point to a dedicated test/integration database.");
  }

  const { Buffer } = await import("node:buffer");
  const { spawn } = await import("node:child_process");
  const { randomUUID } = await import("node:crypto");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { Pool } = await import("pg");
  const tempStorage = mkdtempSync(join(tmpdir(), "arkinfra-unlabelled-lock-abort-"));
  const testMasterKey = Buffer.alloc(32, 41);
  const testMasterKeysJson = JSON.stringify({ v1: `base64:${testMasterKey.toString("base64")}` });
  const testCacheHmacKey = `base64:${Buffer.alloc(32, 42).toString("base64")}`;
  const scanUserId = randomUUID();
  const stagedRunId = randomUUID();
  const stagedDir = join(tempStorage, "cli-runs", `unlabelled-lock-${stagedRunId}`);
  const pool = new Pool({ connectionString: pgDatabaseUrl, max: 2 });
  const lockClient = await pool.connect();

  try {
    await pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
       VALUES ($1, 'Unlabelled Staged Lock Test', $2, true, now(), now())`,
      [scanUserId, `${scanUserId}@example.test`],
    );
    await pool.query(
      `INSERT INTO app.plan_run
       (diagnostic_id, user_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, artifact_status, created_at, expires_at)
       VALUES ($1, $2, 'maa', 'success', '243', 1, 1, 'abc_12_6_6', false, 'pending', now(), now() + interval '1 hour')`,
      [stagedRunId, scanUserId],
    );
    await mkdir(stagedDir, { recursive: true });
    await writeFile(
      join(stagedDir, "run-envelope.staged.json"),
      JSON.stringify({
        version: "plan-run-envelope-v1",
        diagnosticId: stagedRunId,
        dataOwnerTag: null,
        result: { success: true, runId: stagedRunId, startedAt: new Date().toISOString(), durationMs: 10, solverDurationMs: 8 },
      }),
    );

    await lockClient.query("BEGIN");
    await lockClient.query("LOCK TABLE app.plan_run IN ACCESS EXCLUSIVE MODE");

    const outcome = await new Promise((resolve, reject) => {
      const commonEnv = {
        ...process.env,
        NODE_ENV: "development",
        BETA_BUSINESS_DB_ENABLED: "1",
        BETA_BUSINESS_DB_READ_ENABLED: "1",
        BETA_STORAGE_DIR: tempStorage,
        BETA_CLI_RUN_DIR: join(tempStorage, "cli-runs"),
        BETA_FEEDBACK_DIR: join(tempStorage, "feedback"),
        WORKSPACE_ACTIVE_KEY_VERSION: "v1",
        WORKSPACE_MASTER_KEYS: testMasterKeysJson,
        PLAN_CACHE_HMAC_KEY: testCacheHmacKey,
        DATABASE_URL: pgDatabaseUrl,
      };
      const script = [
        'import { getDatabasePool } from "@riic/platform-server/db";',
        'import { resumePendingPlanArtifactFinalizations } from "@riic/platform-server/infra";',
        "const pool = getDatabasePool();",
        "const origConnect = pool.connect.bind(pool);",
        "const queries = [];",
        "const releaseFlags = [];",
        "const controller = new AbortController();",
        "const wrapped = new WeakSet();",
        "pool.connect = async (...args) => {",
        "  const client = await origConnect(...args);",
        "  if (!wrapped.has(client)) {",
        "    wrapped.add(client);",
        "    const origQuery = client.query.bind(client);",
        "    const origRelease = client.release.bind(client);",
        "    client.query = async (...qArgs) => {",
        '      const text = typeof qArgs[0] === "string" ? qArgs[0] : String(qArgs[0]?.text ?? "");',
        "      queries.push(text.replace(/\\s+/g, ' ').trim());",
        "      if (/FROM\\s+app\\.plan_run/i.test(text)) {",
        "        setTimeout(() => controller.abort(new Error('lock-wait-aborted')), 80);",
        "      }",
        "      return await origQuery(...qArgs);",
        "    };",
        "    client.release = (destroy) => {",
        "      releaseFlags.push(Boolean(destroy));",
        "      return origRelease(destroy);",
        "    };",
        "  }",
        "  return client;",
        "};",
        "const startedAt = Date.now();",
        "const resumed = await resumePendingPlanArtifactFinalizations({ signal: controller.signal });",
        "await pool.end();",
        "const elapsedMs = Date.now() - startedAt;",
        "console.log(JSON.stringify({ resumed, queries, releaseFlags, elapsedMs }));",
      ].join("\n");
      const child = spawn(process.execPath, [
        "--experimental-strip-types",
        "--import",
        "./scripts/register-hooks.mjs",
        "--input-type=module",
        "-e",
        script,
      ], {
        cwd: repoRoot,
        env: commonEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`unlabelled lock abort test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 6_000);
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(outcome.code, 0, `stderr=${outcome.stderr}`);
    const parsed = JSON.parse(outcome.stdout.trim().split(/\r?\n/).pop() ?? "{}");
    assert.equal(parsed.resumed, 0);
    const planRunQueries = parsed.queries.filter((sqlText) => /FROM\s+app\.plan_run/i.test(sqlText));
    assert.equal(planRunQueries.length, 1, `expected exactly 1 plan_run query, got: ${JSON.stringify(parsed.queries)}`);
    assert.deepEqual(parsed.releaseFlags, [true]);
    assert.ok(parsed.elapsedMs < 3_000, `pool.end() took too long (${parsed.elapsedMs}ms)`);
    assert.equal(existsSync(join(stagedDir, "run-envelope.staged.json")), true);
    assert.equal(existsSync(join(stagedDir, "run-envelope.json")), false);
  } finally {
    await lockClient.query("ROLLBACK").catch(() => undefined);
    lockClient.release();
    await pool.query("DELETE FROM app.plan_run WHERE user_id = $1", [scanUserId]).catch(() => undefined);
    await pool.query('DELETE FROM "user" WHERE id = $1', [scanUserId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    rmSync(tempStorage, { recursive: true, force: true });
  }
});

test("inspectPlanTaskAttemptForStagedCleanup destroys PoolClient and returns unknown on BEGIN timeout and COMMIT/ROLLBACK cancellation", async (t) => {
  const pgDatabaseUrl = process.env.AUTH_INTEGRATION_DATABASE_URL?.trim();
  if (!pgDatabaseUrl) {
    t.skip("AUTH_INTEGRATION_DATABASE_URL is not configured");
    return;
  }
  if (!/(?:test|integration)/i.test(new URL(pgDatabaseUrl).pathname)) {
    throw new Error("AUTH_INTEGRATION_DATABASE_URL must point to a dedicated test/integration database.");
  }

  const { Buffer } = await import("node:buffer");
  const { spawn } = await import("node:child_process");
  const { randomUUID } = await import("node:crypto");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { Pool } = await import("pg");
  const tempStorage = mkdtempSync(join(tmpdir(), "arkinfra-tx-commit-abort-"));
  const testMasterKey = Buffer.alloc(32, 43);
  const testMasterKeysJson = JSON.stringify({ v1: `base64:${testMasterKey.toString("base64")}` });
  const testCacheHmacKey = `base64:${Buffer.alloc(32, 44).toString("base64")}`;
  const scanUserId = randomUUID();
  const lockedTaskId = randomUUID();
  const lockedDiagId = randomUUID();
  const committedRunId = randomUUID();
  const missingTaskId = randomUUID();
  const pool = new Pool({ connectionString: pgDatabaseUrl, max: 2 });
  const lockClient = await pool.connect();

  try {
    await pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
       VALUES ($1, 'Tx Commit Abort Test', $2, true, now(), now())`,
      [scanUserId, `${scanUserId}@example.test`],
    );
    await pool.query(
      `INSERT INTO app.plan_task
       (id, user_id, account_class, request_ip_hmac, status, attempts, created_at, finished_at, expires_at)
       VALUES ($1, $2, 'established', $3, 'done', 1, now(), now(), now() + interval '1 hour')`,
      [lockedTaskId, scanUserId, "e".repeat(64)],
    );
    await pool.query(
      `INSERT INTO app.plan_run
       (diagnostic_id, user_id, source_type, status, layout_template, room_count, operator_count, rotation, fiammetta_enable, artifact_status, created_at, expires_at)
       VALUES ($1, $2, 'maa', 'success', '243', 1, 1, 'abc_12_6_6', false, 'pending', now(), now() + interval '1 hour')`,
      [committedRunId, scanUserId],
    );

    await lockClient.query("BEGIN");
    await lockClient.query(`SELECT id FROM app.plan_task WHERE id = $1 FOR UPDATE`, [lockedTaskId]);

    const outcome = await new Promise((resolve, reject) => {
      const commonEnv = {
        ...process.env,
        NODE_ENV: "development",
        BETA_BUSINESS_DB_ENABLED: "1",
        BETA_BUSINESS_DB_READ_ENABLED: "1",
        BETA_STORAGE_DIR: tempStorage,
        BETA_CLI_RUN_DIR: join(tempStorage, "cli-runs"),
        BETA_FEEDBACK_DIR: join(tempStorage, "feedback"),
        WORKSPACE_ACTIVE_KEY_VERSION: "v1",
        WORKSPACE_MASTER_KEYS: testMasterKeysJson,
        PLAN_CACHE_HMAC_KEY: testCacheHmacKey,
        DATABASE_URL: pgDatabaseUrl,
      };
      const script = [
        'import { getDatabasePool } from "@riic/platform-server/db";',
        'import { inspectPlanTaskAttemptForStagedCleanup } from "@riic/platform-server/business-records";',
        `const lockedTaskId = ${JSON.stringify(lockedTaskId)};`,
        `const lockedDiagId = ${JSON.stringify(lockedDiagId)};`,
        `const missingTaskId = ${JSON.stringify(missingTaskId)};`,
        `const committedRunId = ${JSON.stringify(committedRunId)};`,
        "const pool = getDatabasePool();",
        "const origConnect = pool.connect.bind(pool);",
        "let mode = 'begin-timeout';",
        "let activeController = null;",
        "const records = [];",
        "let currentRecord = null;",
        "pool.connect = async (...args) => {",
        "  const client = await origConnect(...args);",
        "  const origQuery = client.query.bind(client);",
        "  const origRelease = client.release.bind(client);",
        "  client.query = async (...qArgs) => {",
        '    const text = typeof qArgs[0] === "string" ? qArgs[0] : String(qArgs[0]?.text ?? "");',
        "    const norm = text.replace(/\\s+/g, ' ').trim();",
        "    currentRecord.queries.push(norm);",
        "    if (mode === 'begin-timeout' && norm === 'BEGIN') {",
        "      throw new Error('Query read timeout');",
        "    }",
        "    if ((mode === 'commit-abort-active' || mode === 'commit-abort-committed') && norm === 'COMMIT') {",
        "      return await new Promise((resolve, reject) => {",
        "        setTimeout(() => activeController?.abort(new Error('commit-wait-aborted')), 30);",
        "        setTimeout(() => origQuery(...qArgs).then(resolve, reject), 150);",
        "      });",
        "    }",
        "    if (mode === 'rollback-abort' && /FROM\\s+app\\.plan_run/i.test(norm)) {",
        "      throw new Error('simulated select failure');",
        "    }",
        "    if (mode === 'rollback-abort' && norm === 'ROLLBACK') {",
        "      return await new Promise((resolve, reject) => {",
        "        setTimeout(() => activeController?.abort(new Error('rollback-wait-aborted')), 30);",
        "        setTimeout(() => origQuery(...qArgs).then(resolve, reject), 150);",
        "      });",
        "    }",
        "    return await origQuery(...qArgs);",
        "  };",
        "  client.release = (destroy) => {",
        "    currentRecord.releasedWithDestroy = Boolean(destroy);",
        "    return origRelease(destroy);",
        "  };",
        "  return client;",
        "};",
        "// 1. BEGIN query_timeout without AbortSignal -> unknown + release(true), no ROLLBACK",
        "currentRecord = { case: 'begin-timeout', queries: [], releasedWithDestroy: null };",
        "records.push(currentRecord);",
        "const r1 = await inspectPlanTaskAttemptForStagedCleanup({ taskId: lockedTaskId, attempt: 1, diagnosticId: lockedDiagId });",
        "// 2. active_or_committed COMMIT branch aborted while waiting -> unknown + release(true)",
        "mode = 'commit-abort-active';",
        "activeController = new AbortController();",
        "currentRecord = { case: 'commit-abort-active', queries: [], releasedWithDestroy: null };",
        "records.push(currentRecord);",
        "const r2 = await inspectPlanTaskAttemptForStagedCleanup({ taskId: lockedTaskId, attempt: 1, diagnosticId: lockedDiagId, signal: activeController.signal });",
        "// 3. committed_run COMMIT branch aborted while waiting -> unknown + release(true)",
        "mode = 'commit-abort-committed';",
        "activeController = new AbortController();",
        "currentRecord = { case: 'commit-abort-committed', queries: [], releasedWithDestroy: null };",
        "records.push(currentRecord);",
        "const r3 = await inspectPlanTaskAttemptForStagedCleanup({ taskId: missingTaskId, attempt: 1, diagnosticId: committedRunId, signal: activeController.signal });",
        "// 4. ROLLBACK aborted after SELECT error -> unknown + release(true)",
        "mode = 'rollback-abort';",
        "activeController = new AbortController();",
        "currentRecord = { case: 'rollback-abort', queries: [], releasedWithDestroy: null };",
        "records.push(currentRecord);",
        "const r4 = await inspectPlanTaskAttemptForStagedCleanup({ taskId: missingTaskId, attempt: 1, diagnosticId: committedRunId, signal: activeController.signal });",
        "await pool.end();",
        "console.log(JSON.stringify({ results: [r1, r2, r3, r4], records }));",
      ].join("\n");
      const child = spawn(process.execPath, [
        "--experimental-strip-types",
        "--import",
        "./scripts/register-hooks.mjs",
        "--input-type=module",
        "-e",
        script,
      ], {
        cwd: repoRoot,
        env: commonEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`tx commit abort test timed out.\nstdout=${stdout}\nstderr=${stderr}`));
      }, 10_000);
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(outcome.code, 0, `stderr=${outcome.stderr}`);
    const parsed = JSON.parse(outcome.stdout.trim().split(/\r?\n/).pop() ?? "{}");
    assert.deepEqual(parsed.results, ["unknown", "unknown", "unknown", "unknown"]);
    assert.equal(parsed.records[0].releasedWithDestroy, true);
    assert.equal(parsed.records[0].queries.includes("ROLLBACK"), false);
    assert.equal(parsed.records[1].queries.includes("COMMIT"), true);
    assert.equal(parsed.records[1].releasedWithDestroy, true);
    assert.equal(parsed.records[2].queries.includes("COMMIT"), true);
    assert.equal(parsed.records[2].releasedWithDestroy, true);
    assert.equal(parsed.records[3].queries.includes("ROLLBACK"), true);
    assert.equal(parsed.records[3].releasedWithDestroy, true);
  } finally {
    await lockClient.query("ROLLBACK").catch(() => undefined);
    lockClient.release();
    await pool.query("DELETE FROM app.plan_run WHERE user_id = $1", [scanUserId]).catch(() => undefined);
    await pool.query("DELETE FROM app.plan_task WHERE user_id = $1", [scanUserId]).catch(() => undefined);
    await pool.query('DELETE FROM "user" WHERE id = $1', [scanUserId]).catch(() => undefined);
    await pool.end().catch(() => undefined);
    rmSync(tempStorage, { recursive: true, force: true });
  }
});

test("database migrations build queue indexes online after additive schema changes", async () => {
  const [migration, migrateScript, schema] = await Promise.all([
    readRepoFile("drizzle/0012_public_cardiac.sql"),
    readRepoFile("scripts/migrate-db.mts"),
    readRepoFile("packages/platform-server/src/db/schema.ts"),
  ]);

  assert.doesNotMatch(migration, /(?:DROP|CREATE) INDEX/);
  assert.match(migrateScript, /ONLINE_PLAN_TASK_INDEX_MANIFEST_VERSION = 1/);
  assert.match(migrateScript, /name: "plan_task_active_expires_idx"/);
  assert.match(migrateScript, /name: "plan_task_account_active_idx"/);
  assert.match(migrateScript, /name: "plan_task_ip_active_idx"/);
  assert.match(migrateScript, /CREATE INDEX CONCURRENTLY IF NOT EXISTS/);
  assert.match(migrateScript, /pg_index\.indisvalid/);
  assert.match(migrateScript, /pg_get_indexdef/);
  assert.match(migrateScript, /normalizeIndexDefinition\(installed\.definition\) !== sql\.expected/);
  assert.match(migrateScript, /SET lock_timeout = '5s'/);
  assert.match(migrateScript, /pg_advisory_lock\(hashtext\(\$1\)\)/);
  assert.match(migrateScript, /await migrate\(drizzle\(\{ client \}\)[\s\S]+ensureOnlinePlanTaskIndexes\(client\)/);
  assert.match(migrateScript, /pg_advisory_unlock\(hashtext\(\$1\)\)/);
  assert.match(schema, /plan_task_active_expires_idx[\s\S]+\.concurrently\(\)/);
});

test("Nitro owns graceful shutdown while systemd accepts its signal exit statuses", async () => {
  const processCleanup = await readRepoFile("packages/platform-server/src/process-cleanup.ts");
  const systemdDropIn = await readRepoFile("deploy/node-graceful-exit.conf");
  const systemdGuide = await readRepoFile("deploy/SYSTEMD.md");

  assert.doesNotMatch(processCleanup, /SIGINT|SIGTERM/);
  assert.match(processCleanup, /target\.once\("exit", onExit\)/);
  assert.equal(systemdDropIn, "[Service]\nSuccessExitStatus=130 143\n");
  assert.match(systemdGuide, /drain in-flight requests/);
  assert.match(systemdGuide, /systemctl daemon-reload/);
});

test("CI enforces route and document preload JavaScript budgets after building", async () => {
  const packageJson = JSON.parse(await readRepoFile("package.json"));
  const workflow = await readRepoFile(".github/workflows/frontend-quality.yml");
  const budgetCheck = await readRepoFile("scripts/check-bundle-budget.mjs");

  assert.equal(packageJson.scripts["check:bundle-budget"], "node scripts/check-bundle-budget.mjs");
  assert.match(workflow, /Build standalone application and worker[\s\S]+Release output checks[\s\S]+npm run check:bundle-budget/);
  assert.match(budgetCheck, /MAX_SKLAND_DISABLED_ROUTE_INITIAL_JS_BYTES = 1_257_000/);
  assert.match(budgetCheck, /MAX_SKLAND_ENABLED_ROUTE_INITIAL_JS_BYTES = 1_293_000/);
  assert.match(budgetCheck, /MAX_SKLAND_ROUTE_INITIAL_JS_BYTES = 1_732_000/);
  assert.match(budgetCheck, /MAX_SKLAND_DISABLED_DOCUMENT_INITIAL_JS_BYTES = 1_370_000/);
  assert.match(budgetCheck, /MAX_SKLAND_ENABLED_DOCUMENT_INITIAL_JS_BYTES = 1_406_000/);
  assert.match(budgetCheck, /MAX_SKLAND_DISABLED_DOCUMENT_INITIAL_GZIP_JS_BYTES = 442_000/);
  assert.match(budgetCheck, /MAX_SKLAND_ENABLED_DOCUMENT_INITIAL_GZIP_JS_BYTES = 448_000/);
  assert.match(budgetCheck, /const sklandEnabled = buildMetadata.sklandEnabled/);
  assert.match(budgetCheck, /MAX_SECONDARY_ROUTE_INITIAL_JS_BYTES = 1_672_000/);
  assert.match(budgetCheck, /MAX_MANUAL_ROUTE_INITIAL_JS_BYTES = 1_692_000/);
  assert.match(budgetCheck, /MAX_DOCUMENT_INITIAL_JS_FILES = 18/);
  assert.match(budgetCheck, /WORKBENCH_ROUTES = \["\/", "\/manual", "\/training", "\/mastery", "\/recruitment", "\/skills", "\/skland", "\/settings"\]/);
  assert.match(budgetCheck, /firstLoadUncompressedJsBytes/);
  assert.match(budgetCheck, /\.output\/public/);
  assert.match(budgetCheck, /await renderBuildDocument\(\)/);
  assert.match(budgetCheck, /gzipSync/);
  assert.match(budgetCheck, /COMPACT_SCHEDULE_MARKER = "data-compact-schedule-view"/);
  assert.match(budgetCheck, /compact schedule code leaked into the initially loaded application chunk/);
});

test("Start and Nitro preserve compression and private document caching", async () => {
  const config = await readRepoFile("apps/arknights/vite.config.ts");
  const server = await readRepoFile("apps/arknights/src/server.ts");
  const endfieldServer = await readRepoFile("apps/endfield/src/server.ts");
  const compression = await readRepoFile("packages/platform-server/src/html-compression.ts");
  const policy = await readRepoFile("apps/arknights/src/server/http-cache-policy.ts");
  const root = await readRepoFile("apps/arknights/src/routes/__root.tsx");
  const verify = await readRepoFile("scripts/verify-public-compression.mjs");
  assert.match(config, /compressPublicAssets: true/);
  for (const entry of [server, endfieldServer]) {
    assert.match(entry, /import \{ compressHtmlResponse \} from "@riic\/platform-server\/html-compression"/);
    assert.match(entry, /return compressHtmlResponse\(request, response\)/);
  }
  assert.match(compression, /new CompressionStream\("gzip"\)/);
  assert.match(server, /Cache-Control.*, DOCUMENT_CACHE_CONTROL/);
  assert.match(policy, /private, no-cache, no-store, max-age=0, must-revalidate/);
  assert.match(root, /"riic-build-id", content: process.env.APP_CLIENT_BUILD_ID/);
  assert.match(verify, /public HTML build ID is/);
  assert.match(verify, /public HTML must not be stored by a shared cache/);
  assert.match(await readRepoFile(".github/workflows/deploy.yml"), /node scripts\/verify-public-compression.mjs\s*$/m);
});

test("CI gates releases on Chromium and a WebKit Skland smoke test, then schedules the full WebKit suite", async () => {
  const packageJson = JSON.parse(await readRepoFile("package.json"));
  const workflow = await readRepoFile(".github/workflows/frontend-quality.yml");
  const playwrightConfig = await readRepoFile("playwright.config.ts");
  const e2eFiles = await readdir(new URL("../e2e/", import.meta.url));
  const readinessSpecs = e2eFiles.filter((file) => /^production-readiness-.+\.spec\.ts$/.test(file));
  const readinessTestCount = (await Promise.all(readinessSpecs.map((file) => readRepoFile(`e2e/${file}`))))
    .reduce((count, source) => count + (source.match(/^test\(/gm)?.length ?? 0), 0);

  assert.equal(
    packageJson.scripts["test:e2e:webkit:skland-qr"],
    "playwright test e2e/production-readiness-skland.spec.ts --project=webkit --grep \"Skland login exposes both methods\"",
  );
  assert.match(workflow, /browser_e2e:[\s\S]+project: \[chromium\][\s\S]+shard: \[1\/8, 2\/8, 3\/8, 4\/8, 5\/8, 6\/8, 7\/8, 8\/8\]/);
  for (const [suite, count] of [["agent", 4], ["plush", 6]]) {
    for (let shard = 1; shard <= count; shard += 1) {
      assert.ok(workflow.includes("project: chromium-plush, suite: " + suite + ", filter: '" + suite + "-.*[.]spec[.]ts', shard: " + shard + "/" + count));
    }
  }
  assert.match(workflow, /args=\(test --project="\$TEST_PROJECT" --shard="\$TEST_SHARD"\)/);
  assert.match(workflow, /npx playwright "\$\{args\[@\]\}"/);
  assert.match(playwrightConfig, /const softwareGpuSpecs = \["plush-\*\.spec\.ts", "agent-motion\.spec\.ts", "agent-personas\.spec\.ts", "agent-workbench\.spec\.ts"\]/);
  assert.match(playwrightConfig, /name: "chromium",[\s\S]+testIgnore: \[[^\]]*\.\.\.softwareGpuSpecs\]/);
  assert.match(playwrightConfig, /name: "chromium-plush",\s+testMatch: softwareGpuSpecs,[\s\S]+workers: 1/);
  assert.match(workflow, /browser_boundaries:[\s\S]+npm run test:e2e:webkit:skland-qr[\s\S]+npm run test:e2e:production-profile/);
  assert.match(workflow, /webkit_e2e:[\s\S]+github\.event_name == 'schedule'[\s\S]+npm run test:e2e:webkit/);
  assert.match(workflow, /quality:[\s\S]+needs: \[changes, repository_hygiene, static_checks, lint_checks, type_checks, database_checks, release_artifact, browser_e2e, browser_boundaries, http_contract_smoke, resource_publication\]/);
  assert.doesNotMatch(workflow, /quality:[\s\S]+needs: \[[^\]]*webkit_e2e/);
  assert.match(workflow, /deploy:[\s\S]+needs: \[changes, quality, release_artifact\]/);
  assert.doesNotMatch(workflow, /^\s*pull_request\s*:/m);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.equal(readinessSpecs.length, 4);
  assert.equal(readinessTestCount, 125);
  assert.equal(e2eFiles.includes("production-readiness.spec.ts"), false);
  assert.match(playwrightConfig, /fullyParallel: true/);
  assert.match(playwrightConfig, /workers: process\.env\.CI \? 2 : undefined/);
  assert.match(playwrightConfig, /timeout: process\.env\.CI \? 10_000 : 5_000/);
});

test("CI change scope keeps one required quality gate and fails closed", async () => {
  const workflow = await readRepoFile(".github/workflows/frontend-quality.yml");
  const classifier = await readRepoFile("scripts/ci-change-scope.mjs");
  const planner = await readRepoFile("scripts/app-release-plan.mjs");

  assert.match(workflow, /push:\s+branches: \[main, develop\]\s+paths-ignore: \["docs\/\*\*", "\*\.md"\]/);
  assert.match(workflow, /changes:[\s\S]+name: Change scope/);
  assert.match(workflow, /repository_hygiene:[\s\S]+npm run check:public-repository/);
  assert.match(workflow, /fetch-depth: 0/);
  assert.match(workflow, /node scripts\/app-release-plan\.mjs/);
  assert.doesNotMatch(workflow, /PR_BASE_SHA|PR_HEAD_SHA/);
  assert.match(planner, /for \(const app of APPLICATIONS\)[\s\S]+deploymentBaseline\([\s\S]+application: app/);
  assert.match(planner, /git\("merge-base", "--is-ancestor", base, head\)/);
  assert.match(planner, /git\("diff", "--name-only", "--no-renames", "-z"/);
  assert.match(planner, /catch \{ full = true; \}/);
  assert.match(planner, /classifyChanges\(operatorPaths\)\.scope, "operator-data"/);
  assert.match(planner, /validationPaths\.every\(\(file\) => operatorPaths\.includes\(file\)\)/);
  assert.match(workflow, /static_checks:[\s\S]+needs: changes[\s\S]+needs\.changes\.outputs\.run_core == 'true'/);
  assert.match(workflow, /database_checks:[\s\S]+needs: \[changes, database_integration\][\s\S]+needs\.changes\.outputs\.run_core == 'true'/);
  assert.match(workflow, /database_integration:[\s\S]+needs: changes[\s\S]+needs\.changes\.outputs\.run_database == 'true'/);
  assert.match(workflow, /release_artifact:[\s\S]+needs: changes[\s\S]+needs\.changes\.outputs\.run_core == 'true'/);
  assert.match(workflow, /browser_e2e:[\s\S]+needs: \[changes, release_artifact\][\s\S]+needs\.changes\.outputs\.run_browser == 'true'/);
  assert.match(workflow, /quality:[\s\S]+test "\$CHANGES_RESULT" = "success"[\s\S]+test "\$HYGIENE_RESULT" = "success"[\s\S]+"\$DEPLOY_REQUIRED" == "true"[\s\S]+"\$required" == "true"[\s\S]+verify_result "\$RUN_CHECKS" "\$STATIC_RESULT"[\s\S]+verify_result "\$RUN_BROWSER" "\$BROWSER_E2E_RESULT"/);
  assert.match(workflow, /deploy:[\s\S]+needs\.changes\.outputs\.deploy_required == 'true'/);

  assert.match(classifier, /fullScope\(paths, "empty-change-set"\)/);
  assert.match(classifier, /fullScope\(paths, "runtime-or-unclassified-change"\)/);
  assert.match(classifier, /runCore: true,[\s\S]+runBrowser: true,[\s\S]+deployRequired: true/);
});

test("public deployment automation is repository-bound, opt-in, and secret-safe", async () => {
  const qualityWorkflow = await readRepoFile(".github/workflows/frontend-quality.yml");
  const policyWorkflow = await readRepoFile(".github/workflows/main-release-policy.yml");
  const deployWorkflow = await readRepoFile(".github/workflows/deploy.yml");
  const preflightWorkflow = await readRepoFile(".github/workflows/deployment-preflight.yml");
  const assetWorkflow = await readRepoFile(".github/workflows/sync-arkntools-assets.yml");
  const workflows = [qualityWorkflow, policyWorkflow, deployWorkflow, preflightWorkflow, assetWorkflow];
  const deployJobEnvironment = deployWorkflow.slice(
    deployWorkflow.indexOf("    env:"),
    deployWorkflow.indexOf("    steps:"),
  );
  const preflightJobEnvironment = preflightWorkflow.slice(
    preflightWorkflow.indexOf("    env:"),
    preflightWorkflow.indexOf("    steps:"),
  );
  const runtimeDiagnostics = preflightWorkflow.slice(
    preflightWorkflow.indexOf("      - name: Read-only incident diagnostics"),
    preflightWorkflow.indexOf("      - name: Remove SSH credentials from the runner"),
  );

  assert.doesNotMatch(qualityWorkflow, /^\s*pull_request\s*:/m);
  assert.match(policyWorkflow, /pull_request:[\s\S]+branches: \[main\]/);
  assert.match(policyWorkflow, /HEAD_REPOSITORY[\s\S]+EXPECTED_REPOSITORY: Closure-RIIC\/RIIC-Web[\s\S]+"\$HEAD_REF" == release\/\*/);
  assert.match(policyWorkflow, /types: \[opened, synchronize, reopened, labeled, unlabeled\]/);
  assert.match(policyWorkflow, /DIRECT_MAIN_RELEASE: \$\{\{ contains\(github\.event\.pull_request\.labels\.\*\.name, 'direct-main-release'\)[\s\S]+"\$DIRECT_MAIN_RELEASE" == "1"[\s\S]+develop ancestry is intentionally skipped/);
  assert.match(policyWorkflow, /git merge-base --is-ancestor refs\/remotes\/origin\/develop "\$HEAD_SHA"/);
  assert.match(qualityWorkflow, /workflow_dispatch:[\s\S]+deploy:[\s\S]+expected_sha:[\s\S]+type: string/);
  assert.match(qualityWorkflow, /deployment_authorized: \$\{\{ steps\.deploy_authorization\.outputs\.authorized \}\}/);
  assert.match(qualityWorkflow, /Authorize deployment trigger[\s\S]+EVENT_NAME: \$\{\{ github\.event_name \}\}[\s\S]+DEPLOY_REQUESTED: \$\{\{ inputs\.deploy \}\}[\s\S]+test "\$GITHUB_SHA" = "\$EXPECTED_SHA"[\s\S]+authorized=true[\s\S]+printf 'authorized=%s\\n'/);
  assert.match(qualityWorkflow, /Upload release for deployment[\s\S]+needs\.changes\.outputs\.deployment_authorized == 'true'/);
  assert.match(qualityWorkflow, /Upload release for deployment[\s\S]+needs\.changes\.outputs\.run_core == 'true'[\s\S]+retention-days: 7/);
  assert.match(qualityWorkflow, /deploy:\r?\n {4}needs: \[changes, quality, release_artifact\][\s\S]+always\(\) &&[\s\S]+needs\.changes\.result == 'success'[\s\S]+needs\.quality\.result == 'success'[\s\S]+needs\.release_artifact\.result == 'success'[\s\S]+needs\.changes\.outputs\.deployment_authorized == 'true'[\s\S]+needs\.changes\.outputs\.deploy_required == 'true'[\s\S]+uses: \.\/\.github\/workflows\/deploy\.yml[\s\S]+deployment_authorized: \$\{\{ needs\.changes\.outputs\.deployment_authorized == 'true' \}\}[\s\S]+deploy_required: \$\{\{ needs\.changes\.outputs\.deploy_required == 'true' \}\}/);
  assert.match(deployWorkflow, /^on:\r?\n {2}workflow_call:/m);
  assert.doesNotMatch(deployWorkflow, /^ {2}(?:push|workflow_dispatch):/m);
  assert.doesNotMatch(deployWorkflow, /allow_workflow_dispatch|github\.event_name/);
  assert.match(deployWorkflow, /deployment_authorized:[\s\S]+type: boolean[\s\S]+deploy_required:[\s\S]+type: boolean/);
  assert.match(deployWorkflow, /inputs\.deployment_authorized &&[\s\S]+inputs\.deploy_required &&[\s\S]+github\.ref_name == 'main'[\s\S]+vars\.DEPLOY_AUTOMATION_ENABLED == '1'[\s\S]+github\.repository == 'Closure-RIIC\/RIIC-Web'/);
  assert.match(deployWorkflow, /DEPLOY_APPROVED_SOLVER_SHA256: \$\{\{ github\.ref_name == 'develop' && vars\.DEPLOY_APPROVED_SOLVER_SHA256 \|\| '' \}\}[\s\S]+DEPLOY_EXPECTED_REPOSITORY: Closure-RIIC\/RIIC-Web[\s\S]+DEPLOY_RELEASE_HELPER_CONTRACT: "7"/);
  assert.doesNotMatch(deployWorkflow, /DEPLOY_PREPARE_HELPER_CONTRACT|arknights-infra-prepare-release/);
  assert.match(deployWorkflow, /DEPLOY_PUBLIC_HEALTH_URL: \$\{\{ secrets\.DEPLOY_PUBLIC_HEALTH_URL \}\}/);
  assert.doesNotMatch(deployWorkflow, /DEPLOY_PUBLIC_HEALTH_URL: \$\{\{ vars\./);
  assert.doesNotMatch(deployJobEnvironment, /\$\{\{ secrets\./);
  assert.doesNotMatch(preflightJobEnvironment, /\$\{\{ secrets\./);
  assert.match(preflightWorkflow, /Preflight is read-only: no archive, release directory, symlink switch, or service restart was requested/);
  assert.match(preflightWorkflow, /mode:[\s\S]+baseline[\s\S]+cutover-ready/);
  assert.match(preflightWorkflow, /PREFLIGHT_MODE: \$\{\{ inputs\.mode \}\}/);
  assert.match(preflightWorkflow, /DEPLOY_ENVIRONMENT: \$\{\{ inputs\.environment \}\}/);
  assert.match(preflightWorkflow, /if \[\[ "\$PREFLIGHT_MODE" == "cutover-ready" \]\][\s\S]+test "\$actual_contract" = "\$expected_contract"/);
  assert.match(preflightWorkflow, /DEPLOY_APPROVED_SOLVER_SHA256: \$\{\{ inputs\.environment == 'development' && vars\.DEPLOY_APPROVED_SOLVER_SHA256 \|\| '' \}\}[\s\S]+DEPLOY_RELEASE_HELPER_CONTRACT: "7"/);
  assert.match(preflightWorkflow, /"\$PREFLIGHT_MODE" == "cutover-ready" && "\$DEPLOY_ENVIRONMENT" == "production"[\s\S]+cat '\$DEPLOY_APP_ROOT\/shared\/bin\/infra-cli\.sha256'[\s\S]+sudo -n \/usr\/local\/sbin\/arknights-infra-deploy/);
  assert.match(preflightWorkflow, /Inspect deploy helper, solver, and disk[\s\S]+verify_helper deploy \/usr\/local\/sbin\/arknights-infra-deploy/);
  assert.match(preflightWorkflow, /sudo -n \/usr\/local\/sbin\/arknights-infra-deploy[\s\S]+--preflight "\$deployment_environment" "\$app_root"[\s\S]+"\$expected_repository" "\$approved_solver_sha256"/);
  assert.match(preflightWorkflow, /solver_source=not-inspected-root-only/);
  assert.doesNotMatch(preflightWorkflow, /DEPLOY_PREPARE_HELPER_CONTRACT|arknights-infra-prepare-release|cache_repository|expected_origin|public_cache_ready|cache_public_origin_ready|repository\.git|git --git-dir/);
  assert.doesNotMatch(preflightWorkflow, /current_release\/\.env\.production\.local|current_release="\$\(readlink/);
  assert.match(runtimeDiagnostics, /if: inputs\.mode == 'baseline'/);
  assert.match(runtimeDiagnostics, /ps -u "\$run_user" -o pid=,ppid=,etimes=,rss=,comm=/);
  assert.match(runtimeDiagnostics, /awk -F: '\$1 == "0" \{ print \$3 \}' "\/proc\/\$pid\/cgroup"/);
  assert.match(runtimeDiagnostics, /grep -v '@\\\.service\$'/);
  assert.match(runtimeDiagnostics, /systemctl show --no-pager[\s\S]+journalctl --no-pager/);
  assert.doesNotMatch(
    runtimeDiagnostics,
    /^\s+(?:sudo|systemctl (?:start|stop|restart)|kill |rm )/m,
  );
  assert.match(preflightWorkflow, /Remove SSH credentials from the runner[\s\S]+rm -f -- "\$HOME\/\.ssh\/id_ed25519" "\$HOME\/\.ssh\/known_hosts"/);
  assert.match(deployWorkflow, /printf '%s\\n' "\$DEPLOY_PUBLIC_HEALTH_URL" \| ssh[\s\S]+'\$public_health_argument'/);
  assert.match(deployWorkflow, /'\$DEPLOY_EXPECTED_REPOSITORY'[\s\S]+'\$DEPLOY_SOLVER_SHA256'[\s\S]+'\$DEPLOY_TREE_SHA'/);
  assert.doesNotMatch(deployWorkflow, /'\$DEPLOY_PUBLIC_HEALTH_URL'/);
  assert.match(deployWorkflow, /Remove SSH credentials from the runner[\s\S]+rm -f -- "\$HOME\/\.ssh\/id_ed25519" "\$HOME\/\.ssh\/known_hosts"/);
  assert.match(deployWorkflow, /Verify public response compression[\s\S]+DEPLOY_PUBLIC_HEALTH_URL: \$\{\{ secrets\.DEPLOY_PUBLIC_HEALTH_URL \}\}[\s\S]+node scripts\/verify-public-compression\.mjs/);
  assert.match(assetWorkflow, /BASE_BRANCH: main/);
  assert.match(assetWorkflow, /UPDATE_BRANCH: release\/automation\/arkntools-assets/);
  assert.match(assetWorkflow, /gh pr (?:list|create)[\s\S]+--base "\$BASE_BRANCH"/);
  assert.match(assetWorkflow, /--label "direct-main-release"/);
  assert.match(assetWorkflow, /gh pr merge "\$PR_NUMBER"[\s\S]+--auto --merge --match-head-commit "\$EXPECTED_HEAD_SHA"/);
  assert.doesNotMatch(assetWorkflow, /gh api --method PUT|gh workflow run|--force|--admin/);
  assert.match(assetWorkflow, /develop_parity:[\s\S]+BASE_BRANCH: develop[\s\S]+SOURCE_BRANCH: main/);

  for (const workflow of workflows) {
    assert.doesNotMatch(workflow, /^\s*pull_request_target\s*:/m);
    for (const match of workflow.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
      assert.ok(match[1].startsWith("./") || /@[0-9a-f]{40}$/.test(match[1]));
    }
  }
});

test("CI builds once and deploy transfers the verified solver-free standalone artifact", async () => {
  const deployWorkflow = await readRepoFile(".github/workflows/deploy.yml");
  const qualityWorkflow = await readRepoFile(".github/workflows/frontend-quality.yml");

  assert.match(deployWorkflow, /Use Node\.js 22[\s\S]+actions\/setup-node@[0-9a-f]{40}[\s\S]+node-version: 22/);
  assert.match(deployWorkflow, /Resolve verified release identity[\s\S]+git rev-parse 'HEAD\^\{tree\}'[\s\S]+DEPLOY_TREE_SHA=%s/);
  assert.match(deployWorkflow, /Validate deployment configuration[\s\S]+\[\[ "\$DEPLOY_TREE_SHA" =~ \^\[0-9a-f\]\{40\}\$ \]\]/);
  assert.match(qualityWorkflow, /Build standalone application and worker[\s\S]+APP_BUILD_ID: \$\{\{ github\.sha \}\}[\s\S]+APP_DEPLOYMENT_ENV:[\s\S]+SKLAND_FEATURE_ENABLED: "1"[\s\S]+ACCOUNT_CLOUD_SYNC_ENABLED: "1"[\s\S]+npm run build:ci:arknights && npm run worker:build && node --check dist\/plan-worker\.cjs/);
  assert.match(qualityWorkflow, /RELEASE_SHA="\$GITHUB_SHA" RELEASE_TREE_SHA="\$release_tree_sha"[\s\S]+npm run release:stage -- --output "\$release_root"/);
  assert.match(qualityWorkflow, /tar --sort=name[\s\S]+--mtime="@\$source_date_epoch"[\s\S]+--mode='u\+rwX,go\+rX,go-w'[\s\S]+gzip --best --no-name --rsyncable[\s\S]+gzip -t "\$archive"/);
  assert.match(qualityWorkflow, /actions\/upload-artifact@[0-9a-f]{40}[\s\S]+name: riic-web-release-\$\{\{ github\.sha \}\}[\s\S]+compression-level: 0/);
  assert.match(deployWorkflow, /actions\/download-artifact@[0-9a-f]{40}[\s\S]+name: \$\{\{ inputs\.artifact_name \}\}/);
  assert.match(deployWorkflow, /Validate and extract release artifact[\s\S]+sha256sum --check --strict SHA256SUMS[\s\S]+metadata\.releaseSha, expectedSha[\s\S]+metadata\.releaseTreeSha, expectedTree/);
  assert.doesNotMatch(deployWorkflow, /npm ci|npm run build|npm run worker:build|npm run release:stage/);
  assert.match(deployWorkflow, /archive_sha256="\$\(sha256sum "\$local_archive"[\s\S]+DEPLOY_ARCHIVE_SHA256=%s/);
  assert.match(
    deployWorkflow,
    /Sync standalone release tree[\s\S]+release_tree_cache="\.cache\/riic-web\/\$\{DEPLOYMENT_ENV\}-standalone-tree"[\s\S]+--recursive[\s\S]+--times[\s\S]+--perms[\s\S]+--checksum[\s\S]+--compress[\s\S]+--fuzzy[\s\S]+--delete-delay[\s\S]+--partial[\s\S]+"\$DEPLOY_ARTIFACT_ROOT\/"[\s\S]+"\$ssh_target:\$release_tree_cache\/"/,
  );
  assert.match(deployWorkflow, /find "\$DEPLOY_ARTIFACT_ROOT"[\s\S]+! -type f ! -type d[\s\S]+release tree contains unsupported filesystem entries/);
  assert.match(deployWorkflow, /remote_cache_path=\\"\\\$HOME\/\$release_tree_cache\\"[\s\S]+test ! -L \\"\\\$remote_cache_path\\"[\s\S]+stat -c '%U:%a'/);
  assert.match(deployWorkflow, /tar --sort=name[\s\S]+--mtime='@\$SOURCE_DATE_EPOCH'[\s\S]+--mode='u\+rwX,go\+rX,go-w'[\s\S]+-C \\"\\\$remote_cache_path\\" \.[\s\S]+gzip --best --no-name --rsyncable[\s\S]+test \\"\\\$remote_sha256\\" = '\$DEPLOY_ARCHIVE_SHA256'[\s\S]+mv -fT/);
  assert.doesNotMatch(deployWorkflow, /archive_cache=|remote_prefix_sha256|upload_chunk_bytes/);
  assert.doesNotMatch(deployWorkflow, /\bscp\b/);
  assert.match(deployWorkflow, /DEPLOY_RELEASE_HELPER_CONTRACT: "7"/);
  assert.match(deployWorkflow, /'\$DEPLOY_SOLVER_SHA256' \\\n\s+'\$DEPLOY_TREE_SHA'/);
  assert.match(deployWorkflow, /Remove staged release artifacts from the runner[\s\S]+if: always\(\)[\s\S]+"\$RUNNER_TEMP"\/riic-web-release-\[0-9\]\*-\[0-9\]\*/);
  assert.doesNotMatch(deployWorkflow, /git (?:archive|bundle)|repository\.git|DEPLOY_PREVIOUS_SHA|remote_bundle/);
  const transfer = deployWorkflow.slice(deployWorkflow.indexOf("      - name: Sync standalone release tree"));
  assert.doesNotMatch(transfer, /bin\/infra-cli/);
  assert.doesNotMatch(transfer, /--inplace/);
});

test("verified release reuse preserves provenance and normal deployment gates", async () => {
  const workflow = await readRepoFile(".github/workflows/deploy-verified.yml");
  const deploy = await readRepoFile(".github/workflows/deploy.yml");
  const quality = await readRepoFile(".github/workflows/frontend-quality.yml");
  assert.match(workflow, /workflow_dispatch:[\s\S]+verified_run_id:[\s\S]+expected_sha:/);
  assert.match(workflow, /github\.repository == 'Closure-RIIC\/RIIC-Web'[\s\S]+github\.ref_name == 'main' \|\| github\.ref_name == 'develop'/);
  assert.match(workflow, /EXPECTED_SHA: \$\{\{ inputs\.expected_sha \}\}[\s\S]+VERIFIED_RUN_ID: \$\{\{ inputs\.verified_run_id \}\}[\s\S]+node scripts\/release-provenance\.mjs verify/);
  assert.match(workflow, /deploy:[\s\S]+needs: verify[\s\S]+uses: \.\/\.github\/workflows\/deploy\.yml/);
  assert.match(workflow, /artifact_run_id: \$\{\{ needs\.verify\.outputs\.artifact_run_id \}\}/);
  assert.match(deploy, /run-id: \$\{\{ inputs\.artifact_run_id \|\| github\.run_id \}\}[\s\S]+github-token: \$\{\{ github\.token \}\}/);
  assert.match(quality, /Release provenance tests[\s\S]+node --test scripts\/release-provenance\.test\.mjs/);
  assert.doesNotMatch(workflow, /npm ci|npm run build|npm test|rsync|ssh /);
});

test("deployment resumes an interrupted cache without accepting symlinks or non-directories", { skip: process.platform === "win32" }, async () => {
  const workflow = (await readRepoFile(".github/workflows/deploy.yml")).replaceAll("\r\n", "\n");
  const section = workflow.split("      - name: Sync standalone release tree")[1].split("\n      - name:")[0];
  const body = section.split("        run: |\n")[1].replace(/^ {10}/gm, "");
  // Exercise only remote cache setup: later timing assignments would hide its
  // exit status in the conditional rejection checks below (where errexit is off).
  const setup = body.slice(body.indexOf("timeout --kill-after=5s 30s ssh"), body.indexOf("\ntransfer_started="));
  assert.ok(setup);
  const script = [
    "set -euo pipefail",
    'export REVIEWER_CACHE_HOME="$(mktemp -d)"',
    'trap \'rm -rf -- "$REVIEWER_CACHE_HOME"\' EXIT',
    'release_tree_cache=".cache/riic-web/production-standalone-tree"',
    'cache="$REVIEWER_CACHE_HOME/$release_tree_cache"',
    'mkdir -p "$cache"',
    'chmod 700 "$(dirname "$cache")"',
    // rsync --perms can copy the source root's 755 mode before cancellation.
    'chmod 755 "$cache"',
    'printf partial > "$cache/retained-file"',
    'rsync() { :; }; export -f rsync',
    'timeout() { shift 2; "$@"; }',
    'ssh_options=(); ssh_target=fixture',
    'ssh() { local remote; for remote; do :; done; printf "%s" "$remote" | sed \'s/\\$HOME/\\$REVIEWER_CACHE_HOME/g\' | bash; }',
    setup,
    'test "$(stat -c %a "$cache")" = 700',
    'test "$(cat "$cache/retained-file")" = partial',
    'mv "$cache" "${cache}-saved"',
    'ln -s "${cache}-saved" "$cache"',
    'if ( set -e; ' + setup + ' ); then echo "Accepted symlink" >&2; exit 1; fi',
    'rm "$cache"; touch "$cache"',
    'if ( set -e; ' + setup + ' ); then echo "Accepted regular file" >&2; exit 1; fi',
  ].join("\n");
  const result = spawnSync("bash", ["--noprofile", "--norc", "-c", script], { encoding: "utf8", timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
});

test("production pins the server solver only after preflight and development retains its approved digest", async () => {
  const workflow = (await readRepoFile(".github/workflows/deploy.yml")).replaceAll("\r\n", "\n");
  const section = workflow.split("      - name: Resolve solver for deployment\n")[1]?.split("\n      - name:")[0];
  const body = section?.split("        run: |\n")[1]?.replace(/^ {10}/gm, "");
  assert.ok(body);
  const gitExecPath = process.platform === "win32"
    ? spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout?.trim()
    : null;
  const gitBash = gitExecPath ? resolve(gitExecPath, "../../../bin/bash.exe") : null;
  const bash = process.env.TEST_BASH_PATH ?? (gitBash && existsSync(gitBash) ? gitBash : "bash");
  const script = [
    "set -euo pipefail",
    'GITHUB_ENV="$(mktemp)"',
    'trap \'cat "$GITHUB_ENV"; rm -f -- "$GITHUB_ENV"\' EXIT',
    'timeout() { shift 2; "$@"; }',
    "ssh() {",
    "  printf 'SSH_CALL\\n' >&2",
    "  local remote_command; for remote_command; do :; done",
    '  if [[ "$remote_command" == *"--preflight"* ]]; then',
    "    printf 'PREFLIGHT_CALL\\n' >&2",
    '    return "$PREFLIGHT_EXIT"',
    "  fi",
    '  printf "%s" "$SERVER_DIGEST"',
    '  return "$SSH_EXIT"',
    "}",
    body,
  ].join("\n");
  const serverDigest = "a".repeat(64);
  const approvedDigest = "b".repeat(64);
  const run = (overrides = {}) => spawnSync(bash, ["--noprofile", "--norc", "-c", script], {
    encoding: "utf8", timeout: 10_000,
    env: {
      ...process.env, DEPLOYMENT_ENV: "production", DEPLOY_APP_ROOT: "/opt/arknights-infra",
      DEPLOY_EXPECTED_REPOSITORY: "Closure-RIIC/RIIC-Web",
      DEPLOY_APPROVED_SOLVER_SHA256: "", DEPLOY_HOST: "example.invalid", DEPLOY_SSH_USER: "fixture",
      DEPLOY_SSH_CONTROL_SOCKET: "/tmp/fixture/control",
      SERVER_DIGEST: serverDigest, SSH_EXIT: "0", PREFLIGHT_EXIT: "0",
      GITHUB_STEP_SUMMARY: "/dev/null", ...overrides,
    },
  });
  for (const configured of ["", approvedDigest]) {
    const result = run({ DEPLOY_APPROVED_SOLVER_SHA256: configured });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "DEPLOY_SOLVER_SHA256=" + serverDigest);
    assert.match(result.stderr, /PREFLIGHT_CALL/);
  }
  for (const overrides of [
    { SERVER_DIGEST: "" }, { SERVER_DIGEST: "invalid" },
    { SERVER_DIGEST: serverDigest + "\n" + approvedDigest }, { SSH_EXIT: "1" },
    { DEPLOY_APP_ROOT: "/opt/arknights-infra-dev" },
  ]) {
    const result = run(overrides);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /DEPLOY_SOLVER_SHA256=/);
    assert.doesNotMatch(result.stderr, /PREFLIGHT_CALL/);
  }
  const rejected = run({ PREFLIGHT_EXIT: "1" });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /PREFLIGHT_CALL/);
  assert.doesNotMatch(rejected.stdout, /DEPLOY_SOLVER_SHA256=/);
  const development = run({ DEPLOYMENT_ENV: "development", DEPLOY_APPROVED_SOLVER_SHA256: approvedDigest });
  assert.equal(development.status, 0, development.stderr);
  assert.equal(development.stdout.trim(), "DEPLOY_SOLVER_SHA256=" + approvedDigest);
  assert.doesNotMatch(development.stderr, /SSH_CALL/);
  assert.notEqual(run({ DEPLOYMENT_ENV: "development" }).status, 0);
});

test("asset synchronization isolates untrusted generation from repository write credentials", async () => {
  const workflow = await readRepoFile(".github/workflows/sync-arkntools-assets.yml");
  const generate = workflow.slice(workflow.indexOf("  generate:"), workflow.indexOf("  publish:"));
  const publish = workflow.slice(workflow.indexOf("  publish:"));

  assert.match(workflow, /schedule:\n {4}# 02:00 UTC = 10:00 Asia\/Shanghai \(UTC\+8\)\.\n {4}- cron: "0 2 \* \* \*"/);
  assert.match(workflow, /^permissions:\n {2}contents: read$/m);
  assert.match(generate, /persist-credentials: false/);
  assert.doesNotMatch(generate, /contents: write|pull-requests: write|actions: write|GH_TOKEN:/);
  assert.match(generate, /actions\/upload-artifact@[0-9a-f]{40}/);
  assert.doesNotMatch(publish, /GH_TOKEN: \$\{\{ github\.token \}\}|^ {6}(?:contents|pull-requests|actions): write/m);
  assert.equal((publish.match(/actions\/create-github-app-token@[0-9a-f]{40}/g) ?? []).length, 2);
  assert.equal((publish.match(/repositories: RIIC-Web/g) ?? []).length, 2);
  assert.match(publish, /GH_TOKEN: \$\{\{ steps\.app\.outputs\.token \}\}/);
  assert.match(publish, /permission-contents: write\n {10}permission-pull-requests: write/);
  assert.match(publish, /actions\/download-artifact@[0-9a-f]{40}/);
  assert.match(publish, /git apply --check --index "\$publication\/managed\.patch"/);
  assert.match(publish, /patch_bytes > 0 && patch_bytes <= 104857600/);
  assert.match(publish, /awk '\$1 != "100644"/);
  assert.match(publish, /Publication artifact changed a forbidden path/);
  assert.match(publish, /Resource pull request changed a forbidden path/);
  assert.match(publish, /git restore --source "refs\/remotes\/origin\/\$SOURCE_BRANCH" --staged --worktree --/);
  assert.doesNotMatch(publish, /npm (?:ci|run)|node scripts\//);
});

test("resource publication waits for native gates and parity starts only after a trusted merge", async () => {
  const workflow = await readRepoFile(".github/workflows/sync-arkntools-assets.yml");
  const pending = workflow.slice(workflow.indexOf("  prepare:"), workflow.indexOf("  generate:"));
  const parity = workflow.slice(workflow.indexOf("  develop_parity:"));
  assert.match(workflow, /pull_request:\n {4}branches: \[main\]\n {4}types: \[closed\]/);
  assert.match(pending, /if \[\[ -n "\$pending" \]\]; then[\s\S]+Their commits are unchanged/);
  assert.doesNotMatch(pending, /secrets\.|create-github-app-token|gh pr (?:merge|close)/);
  assert.match(workflow, /generate:\n {4}needs: prepare\n {4}if: needs\.prepare\.outputs\.mode == .publish. \|\| needs\.prepare\.outputs\.mode == .preview./);
  assert.match(pending, /workflow_dispatch:refs\/heads\/develop\)[\s\S]+mode=preview/);
  assert.equal((workflow.match(/if \[\[ "\$PR_AUTOMATION_ENABLED" == '1' \]\]; then\n {12}gh pr merge[^\n]+--auto --merge --match-head-commit "\$EXPECTED_HEAD_SHA"/g) ?? []).length, 2);
  assert.match(parity, /github\.event\.pull_request\.merged == true/);
  assert.match(parity, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(parity, /test "\$\(jq -r '\.user\.login' <<< "\$pr_json"\)" = "\$APP_BOT"/);
  assert.match(parity, /test "\$\(jq -r '\.merge_commit_sha' <<< "\$pr_json"\)" = "\$MERGED_SHA"/);
  assert.ok(parity.indexOf("Merged resource PR changed a forbidden path") < parity.indexOf("Checkout development branch"));
  assert.doesNotMatch(parity, /needs: publish/);
});

test("resource PR file validation fails closed on a partial GitHub API response", async () => {
  const workflow = (await readRepoFile(".github/workflows/sync-arkntools-assets.yml")).replaceAll("\r\n", "\n");
  const guards = [...workflow.matchAll(/^ {10}changed_paths="\$\(gh api --paginate[^\n]+\n[\s\S]*?^ {10}\(\( changed_count > 0 \)\)/gm)].map((match) => match[0]);
  assert.equal(guards.length, 3, "Publication, merged-resource and parity metadata must all be complete");
  const gitExecPath = process.platform === "win32" ? spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout?.trim() : null;
  const gitBash = gitExecPath ? resolve(gitExecPath, "../../../bin/bash.exe") : null;
  const bash = process.env.TEST_BASH_PATH ?? (gitBash && existsSync(gitBash) ? gitBash : "bash");
  for (const guard of guards) {
    const script = `set -euo pipefail
      gh() { printf '%s\\n' "$RESPONSE_PATHS"; return "$RESPONSE_EXIT"; }
      ${guard}
      echo VALIDATED
    `;
    const run = (paths, code = 0) => spawnSync(bash, ["--noprofile", "--norc", "-c", script], {
      encoding: "utf8", timeout: 10_000,
      env: { ...process.env, GITHUB_REPOSITORY: "Closure-RIIC/RIIC-Web", PR_NUMBER: "9", RESPONSE_PATHS: paths, RESPONSE_EXIT: String(code) },
    });
    const safe = run("packages/arknights-domain/src/generated/gacha-up.json");
    assert.equal(safe.status, 0, safe.stderr);
    assert.match(safe.stdout, /VALIDATED/);
    for (const [paths, code] of [
      ["packages/arknights-domain/src/generated/gacha-up.json", 42],
      ["packages/arknights-domain/src/generated/gacha-up.json\n.github/workflows/deploy.yml", 0],
      ["", 0],
    ]) {
      const result = run(paths, code);
      assert.notEqual(result.status, 0, result.stdout);
      assert.doesNotMatch(result.stdout, /VALIDATED/);
    }
  }
});

test("mastery, training costs, gacha UP data and the full fixture follow every managed-resource publication and parity gate", async () => {
  const workflow = await readRepoFile(".github/workflows/sync-arkntools-assets.yml");
  assert.match(workflow, /npm run assets:mastery -- \.tmp\/arknights-game-data\/zh_CN\/gamedata\/excel\/character_table\.json --game-source-sha=/);
  assert.match(workflow, /game_sha=\$\(git -C \.tmp\/arknights-game-data rev-parse HEAD\)/);
  for (const table of ["character_table.json", "uniequip_table.json", "building_data.json", "item_table.json"]) {
    assert.match(workflow, new RegExp(`/${table.replaceAll(".", "\\.")}`));
  }
  assert.match(workflow, /npm run assets:training-planner -- "\$\{planner_arguments\[@\]\}"/);
  assert.match(workflow, /planner_arguments=\(--source-sha "\$\{\{ steps\.upstream\.outputs\.game_sha \}\}"\)/);
  assert.match(workflow, /--before-training-planner "\$RUNNER_TEMP\/training-planner-before\.json"/);
  assert.match(workflow, /apps\/arknights\/src\/generated\/training-planner-data\.json/);
  assert.match(workflow, /\/assets\/img\/avatar/);
  assert.match(workflow, /\/item\/AP_BASE\.png/);
  assert.equal((workflow.match(/test "\$pull_request_base_sha" = "\$remote_base_sha"/g) ?? []).length, 1);
  assert.match(workflow, /cat "\$publication\/base-sha"\)" != "\$GITHUB_SHA"/);
  assert.match(workflow, /"\$pull_request_base_sha" != "\$GITHUB_SHA" \|\| "\$remote_base_sha" != "\$GITHUB_SHA"/);
  const guards = workflow.match(/apps\/arknights\/public\/images\/operator-portraits\/\*\|[^\n]+;;/g) ?? [];
  assert.equal(guards.length, 5);
  const translations = [
    "apps/arknights/src/generated/i18n/zh-CN/ArknightsGameData.json",
    "apps/arknights/src/generated/i18n/zh-TW/ArknightsGameData.json",
    "apps/arknights/src/generated/i18n/en/ArknightsGameData.json",
    "apps/arknights/src/generated/i18n/operator-aliases.json",
    "apps/arknights/src/generated/i18n/sources.json",
  ];
  const managedFiles = [...translations, "apps/arknights/src/generated/recruitment-data.json"];
  for (const guard of guards) {
    for (const file of managedFiles) assert.ok(guard.includes(`${file}|`));
  }
  const staged = workflow.match(/git add --[^\n]+/)?.[0] ?? "";
  const restored = workflow.match(/git restore --source(?:[^\n]*\\\n)*[^\n]*/)?.[0] ?? "";
  for (const file of managedFiles) {
    assert.ok(staged.includes(file));
    assert.ok(restored.includes(file));
  }
  for (const guard of guards) assert.match(guard, /\|apps\/arknights\/src\/generated\/mastery-data\.json\|apps\/arknights\/src\/generated\/training-planner-data\.json\|apps\/arknights\/src\/generated\/recruitment-data\.json\|packages\/arknights-domain\/src\/generated\/gacha-up\.json\|fixtures\/operbox_full_e2\.json\) ;;/);
  const regularFileChecks = workflow.match(/git ls-files -s --[^\n]+/g) ?? [];
  assert.equal(regularFileChecks.length, 3);
  for (const check of regularFileChecks) {
    for (const file of managedFiles) assert.ok(check.includes(file));
    assert.ok(check.includes("apps/arknights/src/generated/mastery-data.json"));
    assert.ok(check.includes("apps/arknights/src/generated/training-planner-data.json"));
    assert.ok(check.includes("packages/arknights-domain/src/generated/gacha-up.json"));
    assert.ok(check.includes("fixtures/operbox_full_e2.json"));
  }
  assert.match(workflow, /git restore --source[^\n]+[\s\S]*?packages\/arknights-domain\/src\/generated\/arkntools \\\n\s+apps\/arknights\/src\/generated\/mastery-data\.json/);
  const generateStep = workflow.slice(workflow.indexOf("      - name: Generate and validate assets"), workflow.indexOf("      - name: Detect generated changes"));
  assert.doesNotMatch(generateStep, /npm run check|npm run build|npm test/);
  assert.ok(generateStep.indexOf("npm run assets:gacha-up") > generateStep.indexOf("npm run assets:sync:arkntools"));
  assert.ok(generateStep.indexOf("node scripts/sync-arknights-i18n-data.mjs") > generateStep.indexOf("npm run assets:gacha-up"));
  assert.match(workflow, /id: changes[\s\S]+node scripts\/arkntools-sync-changes\.mjs/);
  assert.match(generateStep, /npm run assets:recruitment -- "\$\{recruitment_arguments\[@\]\}" --check/);
  assert.match(generateStep, /node scripts\/sync-arknights-i18n-data\.mjs --source \.tmp\/arkntools-data/);
  assert.match(workflow, /--before-recruitment "\$RUNNER_TEMP\/recruitment-before\.json"/);
  assert.match(workflow, /git add --[^\n]*packages\/arknights-domain\/src\/generated\/gacha-up\.json/);
  assert.match(workflow, /packages\/arknights-domain\/src\/generated\/gacha-up\.json \\\n\s+fixtures\/operbox_full_e2\.json/);
  assert.match(workflow, /git show HEAD:packages\/arknights-domain\/src\/generated\/gacha-up\.json/);
  assert.match(workflow, /--before-gacha-up "\$RUNNER_TEMP\/gacha-up-before\.json"/);
});

test("CI browser jobs use the matching pinned Playwright image without runtime apt installs", async () => {
  const packageLock = JSON.parse(await readRepoFile("package-lock.json"));
  const workflow = await readRepoFile(".github/workflows/frontend-quality.yml");
  const playwrightVersion = packageLock.packages["node_modules/@playwright/test"].version;
  const escapedVersion = playwrightVersion.replaceAll(".", "\\.");
  const pinnedImage = new RegExp(`image: mcr\\.microsoft\\.com/playwright:v${escapedVersion}-noble@sha256:[a-f0-9]{64}`, "g");
  const browserJobs = workflow.slice(workflow.indexOf("  browser_e2e:"), workflow.indexOf("  quality:"));

  assert.equal(workflow.match(pinnedImage)?.length, 3);
  assert.equal(browserJobs.match(/@postgres:5432\/arknights_auth_test/g)?.length, 9);
  assert.doesNotMatch(browserJobs, /playwright install(?:-deps)?/);
  assert.doesNotMatch(browserJobs, /Initialize limited database roles/);
  assert.equal(browserJobs.match(/options: --user 1001/g)?.length, 3);
});

test("production injects the client feature flag at every browser boundary", async () => {
  const nextConfig = await readRepoFile("apps/arknights/vite.config.ts");
  const app = await readRepoFile("apps/arknights/src/App.tsx");
  const sklandPage = await readRepoFile("apps/arknights/src/app/(workbench)/skland/page.tsx");
  const developmentSklandCenter = await readRepoFile("apps/arknights/src/components/pages/DevelopmentSklandStatusCenter.tsx");
  const setupDialog = await readRepoFile("apps/arknights/src/setup-dialog.tsx");
  const workflow = await readRepoFile(".github/workflows/frontend-quality.yml");

  assert.match(nextConfig, /APP_CLIENT_SKLAND_ENABLED: sklandEnabled \? "1" : "0"/);
  assert.match(nextConfig, /APP_CLIENT_SKLAND_API_PREFIX: sklandEnabled \? "\/api\/skland" : ""/);
  assert.match(nextConfig, /environment.ACCOUNT_CLOUD_SYNC_ENABLED === "1"/);
  assert.match(nextConfig, /useAccountCloudWorkspace\.disabled\.ts/);
  assert.match(nextConfig, /"workbench-skland-route":[\s\S]+new URL\(sklandEnabled/);
  assert.match(nextConfig, /SklandRoute\.disabled\.tsx/);
  assert.match(app, /process\.env\.APP_CLIENT_SKLAND_ENABLED === "1"/);
  assert.match(sklandPage, /process\.env\.APP_CLIENT_SKLAND_ENABLED !== "1"/);
  assert.match(setupDialog, /process\.env\.APP_CLIENT_SKLAND_ENABLED === "1"/);
  assert.match(developmentSklandCenter, /SklandStatus/);
  assert.match(workflow, /Build standalone application and worker[\s\S]+APP_DEPLOYMENT_ENV: \$\{\{ env\.DEPLOYMENT_ENV \}\}[\s\S]+SKLAND_FEATURE_ENABLED: "1"/);
  assert.match(workflow, /Release output checks[\s\S]+APP_DEPLOYMENT_ENV: production[\s\S]+SKLAND_FEATURE_ENABLED: "1"[\s\S]+npm run check:production-client/);
});

test("workbench views use intent-only code preloading under one persistent layout", async () => {
  const layout = await readRepoFile("apps/arknights/src/app/(workbench)/layout.tsx");
  const app = await readRepoFile("apps/arknights/src/App.tsx");
  const sidebar = await readRepoFile("apps/arknights/src/components/layout/AppSidebar.tsx");
  const routeMap = await readRepoFile("apps/arknights/src/workbench-routes.ts");
  const pages = await Promise.all([
    "apps/arknights/src/app/(workbench)/page.tsx",
    "apps/arknights/src/app/(workbench)/training/page.tsx",
    "apps/arknights/src/app/(workbench)/skills/page.tsx",
    "apps/arknights/src/app/(workbench)/skland/page.tsx",
    "apps/arknights/src/app/(workbench)/settings/page.tsx",
  ].map(readRepoFile));
  const loadingPages = await Promise.all([
    "apps/arknights/src/app/(workbench)/training/loading.tsx",
    "apps/arknights/src/app/(workbench)/skills/loading.tsx",
  ].map(readRepoFile));

  assert.match(layout, /import WorkbenchApp from "@\/App"/);
  assert.match(layout, /<WorkbenchApp>\{children\}<\/WorkbenchApp>/);
  assert.ok(pages.every((page) => !page.includes("dynamic(")));
  assert.ok(loadingPages.every((loadingPage) => loadingPage.includes("RouteSkeleton")));
  assert.match(await readRepoFile("apps/arknights/src/routes/_workbench.account.tsx"), /redirect\(\{ href: "\/settings\?auth=signin"/);
  assert.doesNotMatch(app, /components\/pages\/(?:InfraCalculator|TrainingAdvice|SkillQuery|AccountStatusCenter|DevelopmentSklandStatusCenter)/);
  assert.match(routeMap, /training: "\/training"/);
  assert.match(routeMap, /"skill-query": "\/skills"/);
  assert.match(routeMap, /skland: "\/skland"/);
  assert.match(routeMap, /account: "\/account"/);
  assert.match(sidebar, /import \{[^}]*\bLink\b[^}]*\} from "@tanstack\/react-router"/);
  assert.doesNotMatch(sidebar, /useLinkStatus|data-navigation-pending/);
  assert.match(sidebar, /data-primary-navigation-prefetch="intent-code"/);
  assert.match(sidebar, /preload=\{false\}/);
  assert.doesNotMatch(app, /router\.prefetch/);
  assert.match(await readRepoFile("apps/arknights/src/navigation.ts"), /router\.loadRouteChunk\(route\)/);
  assert.doesNotMatch(await readRepoFile("apps/arknights/src/navigation.ts"), /router\.preloadRoute/);
  assert.doesNotMatch(app, /betaRequested|showBetaPanels|DebugActions|IssuePanel/);
  assert.doesNotMatch(routeMap, /\?beta|betaRequested/);
  assert.doesNotMatch(sidebar, /\?beta|betaRequested/);
});

test("Skland entries check the shared build feature gate and documents remain uncached", async () => {
  for (const page of ["skland", "inventory", "gacha"]) {
    assert.match(await readRepoFile(`apps/arknights/src/routes/_workbench.${page}.tsx`), /beforeLoad:[\s\S]+process\.env\.APP_CLIENT_SKLAND_ENABLED !== "1"[\s\S]+throw notFound/);
  }
  assert.match(await readRepoFile("apps/arknights/src/server.ts"), /DOCUMENT_CACHE_CONTROL/);
  assert.doesNotMatch(await readRepoFile("apps/arknights/vite.config.ts"), /prerender:\s*true/);
});

test("the critical calculator board stays initial while the compact view loads on demand", async () => {
  const calculator = await readRepoFile("apps/arknights/src/components/pages/InfraCalculator.tsx");
  const calculatorRoute = await readRepoFile("apps/arknights/src/components/workbench/CalculatorRoute.tsx");
  const app = await readRepoFile("apps/arknights/src/App.tsx");

  assert.match(calculator, /import \{ ScheduleBoard, ShiftTabs \} from "@\/components"/);
  assert.doesNotMatch(calculator, /const (?:ScheduleBoard|ShiftTabs) = lazy\(/);
  assert.doesNotMatch(calculator, /const (?:ScheduleBoard|ShiftTabs) = dynamic\(/);
  assert.doesNotMatch(calculator, /<Suspense fallback=\{<DeferredResultLoading \/>\}><ScheduleBoard/);
  assert.match(calculatorRoute, /import \{ InfraCalculator \} from "@\/components\/pages\/InfraCalculator"/);
  assert.doesNotMatch(app, /PageScrollbar/);
  const components = await readRepoFile("apps/arknights/src/components.tsx");
  assert.match(components, /useState<ScheduleViewMode \| null>\(null\)/);
  assert.match(components, /useState<boolean \| null>\(null\)/);
  assert.match(components, /window\.matchMedia\("\(min-width: 1024px\)"\)/);
  assert.match(components, /viewMode !== "compact"[\s\S]{0,300}import\("@\/components\/CompactScheduleView"\)/);
  assert.doesNotMatch(components, /import \{ CompactScheduleView \} from "@\/components\/CompactScheduleView"/);
  assert.doesNotMatch(calculator, /onViewModeChange|showBetaSidebar|showBetaPanels/);
  assert.match(app, /const hasRenderedCalculator = useRef\(false\)/);
  assert.match(calculator, /animateInitialView=\{!scheduleResult && animateEmptyScheduleEntrance\}/);
  assert.doesNotMatch(calculator, /animateInitialView=\{!scheduleResult\}/);
});

test("heavy account, operator, and scrollbar modules stay behind runtime boundaries", async () => {
  const app = await readRepoFile("apps/arknights/src/App.tsx");
  const schedule = await readRepoFile("apps/arknights/src/schedule.ts");
  const components = await readRepoFile("apps/arknights/src/components.tsx");
  const scrollbar = await readRepoFile("packages/ui-primitives/page-scrollbar.tsx");

  assert.match(app, /useWebsiteSession/);
  assert.doesNotMatch(app, /authClient\.useSession/);
  assert.match(app, /await import\("\.\/manual-schedule"\)/);
  assert.match(app, /from "\.\/manual-schedule-config"/);
  assert.doesNotMatch(app, /import \{\s*createManualScheduleDraftFromCalculator/);
  assert.doesNotMatch(schedule, /operatorPresentationFor/);
  assert.doesNotMatch(components, /from "@\/operatorPortraits"/);
  assert.match(app, /const loadWebsiteAccountDialog = \(\) => import\("@\/components\/auth\/WebsiteAccountDialog"\)/);
  assert.match(scrollbar, /import\("overlayscrollbars"\)/);
});

test("versioned product assets receive immutable cache headers", async () => {
  const { assetCacheControl } = await import("../apps/arknights/src/server/http-cache-policy.ts");
  assert.equal(assetCacheControl(new URL("https://test.invalid/images/products/item.png?v=123-abcdef123456")), "public, max-age=31536000, immutable");
  assert.equal(assetCacheControl(new URL("https://test.invalid/images/products/item.png")), "public, max-age=0");
});

test("building skill immutable cache headers require an asset version", async () => {
  const { assetCacheControl } = await import("../apps/arknights/src/server/http-cache-policy.ts");
  assert.equal(assetCacheControl(new URL("https://test.invalid/images/building-skills/item.png?v=123-abcdef123456")), "public, max-age=31536000, immutable");
  for (const suffix of ["", "?v=123", "?v=bad-abcdef123456"]) assert.equal(assetCacheControl(new URL("https://test.invalid/images/building-skills/item.png" + suffix)), "public, max-age=0");
});
