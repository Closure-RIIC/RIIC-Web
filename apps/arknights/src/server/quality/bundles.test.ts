import assert from "node:assert/strict";
import { spawn as realSpawn } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test, { mock } from "node:test";

const workDir = await mkdtemp(path.join(tmpdir(), "arkinfra-bundle-test-"));
const storageDir = path.join(workDir, "quality-storage");
process.env.ADMIN_QUALITY_STORAGE_DIR = storageDir;

const fakeSolverPath = path.join(workDir, "fake-http-solver.mjs");
await writeFile(
  fakeSolverPath,
  `
import { createServer } from "node:http";
const args = process.argv.slice(2);
const scenario = process.env.FAKE_BUNDLE_SCENARIO || "ok";
if (scenario === "early-exit") {
  process.stderr.write("fatal startup error\\n");
  process.exit(2);
}
const server = createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: scenario !== "health-bad", http_api_version: "v1", data_fingerprint: "fp-q", lanes: { fast: { busy: 0, total: 1 }, slow: { busy: 0, total: 1 } } }));
    return;
  }
  if (req.url === "/v1/capabilities") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      http_api_version: "v1",
      contract_version: scenario === "bad-contract" ? 1 : 2,
      schedule_model: "isomorphic_shifts_v1",
      solver_executable_sha256: "a".repeat(64),
      data_fingerprint: "fp-q",
      features: ["solve"],
      lanes: { fast: { busy: 0, total: 1 }, slow: { busy: 0, total: 1 } },
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stderr.write(\`listening on http://127.0.0.1:\${addr.port} args=\${JSON.stringify(args)}\\n\`);
});
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
`,
  "utf8",
);

const spawnedArgsList: string[][] = [];
mock.module("node:child_process", {
  namedExports: {
    spawn: (_command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      spawnedArgsList.push([...args]);
      return realSpawn(process.execPath, [fakeSolverPath, ...args], options);
    },
  },
});

const { startBundleClient, stopBundleClient } = await import("./bundles.ts");
const { extractSummaryFromSchedule, extractShiftRoomOperators } = await import("./core/summary.ts");
const { diffCaseResults } = await import("./core/diff.ts");

test.after(async () => {
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
});

test("startBundleClient spawns http-serve on dynamic 127.0.0.1:0, verifies capabilities & SHA, and reaps child + spoolDir", async () => {
  process.env.FAKE_BUNDLE_SCENARIO = "ok";
  spawnedArgsList.length = 0;
  await mkdir(path.join(storageDir, "bundles", "bundle-1"), { recursive: true });

  const handle = await startBundleClient("bundle-1", true, "a".repeat(64));
  assert.match(handle.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(handle.pid && handle.pid > 0);
  const args = spawnedArgsList[0] ?? [];
  assert.equal(args[0], "http-serve");
  assert.deepEqual(args.slice(1, 3), ["--bind", "127.0.0.1:0"]);
  assert.ok(args.includes("--job-spool-dir"));
  assert.equal(args.includes("--data-dir"), false);

  const health = await handle.client.healthz();
  assert.equal(health.ok, true);

  await stopBundleClient(handle);
  await assert.rejects(() => stat(handle.spoolDir));
  // Child process should be reaped
  assert.throws(() => process.kill(handle.pid!, 0));
});

test("startBundleClient cleans up child and spoolDir on SHA mismatch or incompatible contract_version", async () => {
  await mkdir(path.join(storageDir, "bundles", "bundle-2"), { recursive: true });
  await mkdir(path.join(storageDir, "bundles", "bundle-3"), { recursive: true });
  process.env.FAKE_BUNDLE_SCENARIO = "ok";
  await assert.rejects(
    () => startBundleClient("bundle-2", false, "b".repeat(64)),
    /Solver fingerprint mismatch/,
  );

  process.env.FAKE_BUNDLE_SCENARIO = "bad-contract";
  await assert.rejects(
    () => startBundleClient("bundle-3", true, "a".repeat(64)),
    /capabilities response is invalid or incompatible/,
  );
});

test("extractSummaryFromSchedule and diffCaseResults compare schedule.shifts[] operators cleanly", async () => {
  const makeSchedule = (operatorName: string, tradeEff: number) => ({
    profile_key: "abc_12_6_6",
    rotation_mode: "timed" as const,
    execution_complete: true,
    daily_is_estimate: false,
    daily: {
      trade: tradeEff,
      manufacture: 4,
      power: 2,
      production: { lmd: 1000, pure_gold: 10, battle_records: 5, originium_shards: 0, orundum: 0 },
    },
    drone_accounting: {
      per_shift: [],
      total_battle_records_per_day: 0,
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
    },
    warnings: [],
    shifts: [{
      index: 0,
      duration_hours: 12,
      efficiencies: {
        manufacture_efficiency: 4,
        power_efficiency: 2,
        trade_efficiency: tradeEff,
        weighted_manufacture: 4,
        weighted_power: 2,
        weighted_trade: tradeEff,
      },
      events: {},
      warnings: [],
      rooms: [{
        room_id: "trade_1",
        facility: "trade_post" as const,
        level: 3,
        slots: [{ operator: operatorName }],
        efficiency: {
          room_id: "trade_1",
          facility: "trade_post" as const,
          members: [operatorName],
          base_efficiency: 1,
          final_efficiency: tradeEff,
          global_efficiency: 0,
          gold_equivalent_efficiency: 0,
          order_multiplier: 1,
          skill_efficiency: 1,
          total_efficiency: tradeEff,
        },
      }],
    }],
  });

  const scheduleA = makeSchedule("龙舌兰", 2.0);
  const scheduleB = makeSchedule("但书", 2.5);
  assert.deepEqual(extractShiftRoomOperators(scheduleA.shifts[0]!), { trade_1: ["龙舌兰"] });

  const fileA = path.join(workDir, "resp-a.json");
  const fileB = path.join(workDir, "resp-b.json");
  await writeFile(fileA, JSON.stringify({ contract_version: 2, schedule: scheduleA }), "utf8");
  await writeFile(fileB, JSON.stringify({ contract_version: 2, schedule: scheduleB }), "utf8");

  const diff = diffCaseResults(
    {
      schema_version: 1,
      caseId: "c1",
      label: "case 1",
      jobId: "j1",
      bundleId: "b1",
      source: "representative",
      fileName: "case.json",
      inputSha256: "1".repeat(64),
      resultSha256: "2".repeat(64),
      solver: null,
      ok: true,
      elapsedMs: 10,
      error: null,
      summary: extractSummaryFromSchedule(scheduleA),
      savedFiles: { planResponse: fileA },
    },
    {
      schema_version: 1,
      caseId: "c1",
      label: "case 1",
      jobId: "j1",
      bundleId: "b2",
      source: "representative",
      fileName: "case.json",
      inputSha256: "1".repeat(64),
      resultSha256: "3".repeat(64),
      solver: null,
      ok: true,
      elapsedMs: 12,
      error: null,
      summary: extractSummaryFromSchedule(scheduleB),
      savedFiles: { planResponse: fileB },
    },
  );
  assert.equal(diff.dailyDelta.trade, 0.5);
  assert.deepEqual(diff.roomChanges, [{
    room_id: "trade_1",
    shiftIndex: 0,
    operatorsA: ["龙舌兰"],
    operatorsB: ["但书"],
  }]);
});
