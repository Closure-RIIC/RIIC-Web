import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function runProbe(scriptSource: string, extraEnv: Record<string, string | undefined>) {
  const workDir = await mkdtemp(path.join(tmpdir(), "arkinfra-schedule-probe-"));
  const entryPath = path.join(workDir, "entry.mts");
  const bundlePath = path.join(workDir, "bundle.mjs");
  const arknightsSrcRoot = path.resolve(import.meta.dirname, "..");
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const env: Record<string, string | undefined> = {
    ...process.env,
    BETA_STORAGE_DIR: workDir,
    BETA_CLI_RUN_DIR: path.join(workDir, "cli-runs"),
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  try {
    await writeFile(entryPath, scriptSource, "utf8");
    const esbuild = await import("esbuild");
    const repoPkgUrl = pathToFileURL(path.join(repoRoot, "package.json")).href;
    await esbuild.build({
      entryPoints: [entryPath],
      outfile: bundlePath,
      bundle: true,
      format: "esm",
      platform: "node",
      absWorkingDir: repoRoot,
      external: ["node:*", "pg-native", "@node-rs/*"],
      banner: {
        js: `import { createRequire as __createRouteRequire } from "node:module";\nconst require = __createRouteRequire(${JSON.stringify(repoPkgUrl)});\n`,
      },
      plugins: [{
        name: "route-probe-resolver",
        setup(build) {
          build.onResolve({ filter: /^@\// }, async (args) => {
            const base = path.join(arknightsSrcRoot, args.path.slice(2));
            for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.js`, path.join(base, "index.ts"), base]) {
              if (await stat(candidate).then((s) => s.isFile()).catch(() => false)) {
                return { path: candidate };
              }
            }
            return undefined;
          });
        },
      }],
    });
    const { stdout } = await execFileAsync(process.execPath, [bundlePath], {
      cwd: repoRoot,
      env: env as NodeJS.ProcessEnv,
      timeout: 20_000,
    });
    return JSON.parse(stdout.trim()) as Record<string, unknown>;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function loadSample() {
  const [layoutRaw, operboxRaw] = await Promise.all([
    readFile(path.resolve(import.meta.dirname, "../../../../packages/arknights-domain/src/layouts/243.json"), "utf8"),
    readFile(path.resolve(import.meta.dirname, "../../../../fixtures/operbox_full_e2.json"), "utf8"),
  ]);
  const layout = JSON.parse(layoutRaw);
  const parsedOperbox = JSON.parse(operboxRaw);
  const operbox = Array.isArray(parsedOperbox) ? parsedOperbox : (parsedOperbox.operbox ?? []);
  return { layout, operbox };
}

test("schedule import/export/manual/mood/plan/tasks routes enforce size limits, Mower/efficiency DTOs, duplicate operator rules, and TanStack registration", async () => {
  const { layout, operbox } = await loadSample();
  const captured: {
    importRequests: Array<Record<string, unknown>>;
    manualEvaluateRequest?: Record<string, unknown>;
    solveRequest?: Record<string, unknown>;
    exportRequests: Array<Record<string, unknown>>;
  } = { importRequests: [], exportRequests: [] };

  const server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    const rawBody = req.method === "POST" ? await readBody(req) : "";
    const parsedBody = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : null;
    if (req.method === "GET" && url === "/healthz") {
      return sendJson(res, 200, { ok: true, http_api_version: "v1", data_fingerprint: "fp-routes" });
    }
    if (req.method === "GET" && url === "/v1/capabilities") {
      return sendJson(res, 200, {
        http_api_version: "v1",
        contract_version: 2,
        schedule_model: "isomorphic_shifts_v1",
        solver_executable_sha256: "a".repeat(64),
        data_fingerprint: "fp-routes",
        features: ["solve", "manual_evaluate", "mood_simulate", "schedule_import", "schedule_export"],
        lanes: { fast: { busy: 0, total: 1 }, slow: { busy: 0, total: 1 } },
      });
    }
    if (req.method === "POST" && url === "/v1/schedule/import") {
      if (parsedBody) captured.importRequests.push(parsedBody);
      return sendJson(res, 200, {
        detected_format: "maa",
        layout: {
          ...layout,
          scenario: {
            elite_facility_count: 4,
            stderr: "leak-scenario-stderr",
            access_token: "leak-scenario-token",
          },
        },
        schedule: { schedule_mode: "period", shifts: [{ duration_hours: 12, periods: [["08:00", "20:00"]], rooms: [] }] },
        lossy_notes: [],
      });
    }
    if (req.method === "POST" && url === "/v1/schedule/export") {
      if (parsedBody) captured.exportRequests.push(parsedBody);
      if (parsedBody?.target_format === "mower") {
        return sendJson(res, 200, {
          target_format: "mower",
          mower_document: {
            conf: {
              exhaust_require: "",
              ling_xi: 1,
              ope_resting_priority: "",
              refresh_drained: "",
              refresh_trading: "",
              rest_in_full: "",
              resting_priority: "",
              workaholic: "",
            },
            plan1: {
              room_1: {
                name: "control",
                plans: [{ agent: "阿米娅", group: "core" }],
              },
            },
          },
          lossy_notes: [],
        });
      }
      return sendJson(res, 200, {
        target_format: "maa",
        maa_document: {
          title: "exported",
          description: "desc",
          plans: [{
            name: "B1",
            period: [["00:00", "23:59"]],
            Fiammetta: { enable: false, target: "", order: "pre" },
            rooms: { control: [{ operators: ["阿米娅"], sort: true, skip: false }] },
          }],
        },
        lossy_notes: [],
      });
    }
    if (req.method === "POST" && url === "/v1/manual/evaluate") {
      captured.manualEvaluateRequest = parsedBody ?? undefined;
      return sendJson(res, 200, {
        contract_version: 2,
        mode: "efficiency",
        elapsed_ms: 5,
        warnings: [],
        effective_dorm_locks: [],
        schedule: {
          profile_key: "manual",
          rotation_mode: "manual",
          execution_complete: true,
          daily_is_estimate: false,
          daily: {
            trade: 1,
            manufacture: 2,
            power: 1,
            production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 24 },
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
              manufacture_efficiency: 2,
              power_efficiency: 1,
              trade_efficiency: 1,
              weighted_manufacture: 2,
              weighted_power: 1,
              weighted_trade: 1,
            },
            events: {},
            warnings: [],
            rooms: [
              { room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅", is_locked: true }] },
              {
                room_id: "factory_1",
                facility: "factory",
                level: 3,
                product: { factory: { recipe: "originium" } },
                slots: [{ operator: "迷迭香" }],
                efficiency: {
                  base_efficiency: 1,
                  skill_efficiency: 0.4,
                  global_efficiency: 0.05,
                  total_efficiency: 1.45,
                  order_multiplier: 1,
                  final_efficiency: 1.45,
                  gold_equivalent_efficiency: 0,
                  daily_output: 24,
                  output_kind: "orundum",
                  rule_id: "rosmontis_rule",
                },
              },
            ],
          }],
        },
      });
    }
    if (req.method === "POST" && url === "/v1/mood/simulate") {
      return sendJson(res, 200, {
        breakpoints: [0, 24],
        cycle_ends: [{ 阿米娅: 24 }],
        effective_dorm_locks: [],
        elapsed_ms: 4,
        events: [],
        idle_candidates: [],
        input_version: "1",
        names: ["阿米娅"],
        points: [],
        segments: [],
        total_hours: 24,
        warnings: [],
      });
    }
    if (req.method === "POST" && url === "/v1/solve") {
      captured.solveRequest = parsedBody ?? undefined;
      return sendJson(res, 200, {
        contract_version: 2,
        profile: {
          schema_version: 5,
          rotation_profile: "abc_12_6_6",
          layout_label: "243",
          operbox_label: "森空岛同步",
          baseline_label: "产品推荐基准",
          summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1 },
          domains: [{ id: "trade", label: "贸易", current: { operators: ["阿米娅"], final_efficiency: 1 }, baseline: { operators: ["阿米娅"], final_efficiency: 1 }, gap_ratio: 0, severity: "ok" }],
          rotation: { daily_manufacture_efficiency: 1, daily_power_efficiency: 1, daily_trade_efficiency: 1 },
          baseline_rotation: { daily_manufacture_efficiency: 1, daily_power_efficiency: 1, daily_trade_efficiency: 1 },
          actions: [],
          flags: [],
          narration_hints: [],
        },
        schedule: {
          profile_key: "abc_12_6_6",
          rotation_mode: "timed",
          execution_complete: true,
          daily_is_estimate: false,
          daily: { trade: 1, manufacture: 2, power: 1, production: { lmd: 100, pure_gold: 10, battle_records: 5, originium_shards: 0, orundum: 0 } },
          drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
          warnings: [],
          shifts: [12, 6, 6].map((duration_hours, index) => ({
            index,
            duration_hours,
            efficiencies: { manufacture_efficiency: 2, power_efficiency: 1, trade_efficiency: 1, weighted_manufacture: 2, weighted_power: 1, weighted_trade: 1 },
            events: {},
            warnings: [],
            rooms: [{ room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "阿米娅" }] }],
          })),
        },
        training_advice: {
          schema_version: 2,
          context: {},
          newbie_section_status: "complete",
          incomplete_newbie: [],
          combinations: [],
          recommendations: [],
        },
      }, {
        "x-solver-executable-sha256": "a".repeat(64),
        "x-solver-data-fingerprint": "fp-routes",
      });
    }
    return sendJson(res, 404, { code: "NOT_FOUND", message: "missing", retryable: false });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  try {
    const apiRoot = path.resolve(import.meta.dirname, "../app/api");
    const routesRoot = path.resolve(import.meta.dirname, "../routes");
    const outcome = await runProbe(
      `
      import * as importRoute from ${JSON.stringify(path.join(apiRoot, "schedule/import/route.ts"))};
      import * as exportRoute from ${JSON.stringify(path.join(apiRoot, "schedule/export/route.ts"))};
      import * as manualRoute from ${JSON.stringify(path.join(apiRoot, "manual/evaluate/route.ts"))};
      import * as moodRoute from ${JSON.stringify(path.join(apiRoot, "mood/simulate/route.ts"))};
      import * as planRoute from ${JSON.stringify(path.join(apiRoot, "plan/route.ts"))};
      import * as tasksRoute from ${JSON.stringify(path.join(apiRoot, "tasks/route.ts"))};
      import { Route as tanstackImportRoute } from ${JSON.stringify(path.join(routesRoot, "api.schedule.import.ts"))};
      import { Route as tanstackExportRoute } from ${JSON.stringify(path.join(routesRoot, "api.schedule.export.ts"))};

      const layout = ${JSON.stringify(layout)};
      const operbox = ${JSON.stringify(operbox.slice(0, 5))};
      const duplicateNameBox = [
        { id: "char_dup_1", name: "阿米娅", own: true, elite: 2, level: 80, potential: 6, rarity: 5 },
        { id: "char_dup_2", name: "阿米娅", own: true, elite: 2, level: 80, potential: 6, rarity: 5 },
      ];
      const sklandMergeBox = [
        { id: "char_002_amiya", name: "阿米娅", own: true, elite: 2, level: 80, potential: 6, rarity: 5 },
        { id: "char_1001_amiya2", name: "阿米娅（近卫）", own: true, elite: 2, level: 80, potential: 6, rarity: 5 },
        { id: "char_dup_skland", name: "阿米娅", own: true, elite: 2, level: 80, potential: 6, rarity: 5 },
      ];

      const post = (url, body, opts = {}) => {
        const headers = {
          host: "127.0.0.1:5174",
          "content-type": "application/json",
          ...(opts.origin !== undefined ? (opts.origin ? { origin: opts.origin } : {}) : { origin: "http://127.0.0.1:5174" }),
          ...(opts.cookie ? { cookie: opts.cookie } : {}),
          ...(opts.ip ? { "x-forwarded-for": opts.ip } : {}),
        };
        return new Request(url, {
          method: "POST",
          headers,
          body: typeof body === "string" ? body : JSON.stringify(body),
        });
      };

      // Verify TanStack createFileRoute registration & 405 GET guard
      const tanstackGetImport = await tanstackImportRoute.options.server.handlers.ANY({ request: new Request("http://127.0.0.1:5174/api/schedule/import", { method: "GET" }) });
      const tanstackGetExport = await tanstackExportRoute.options.server.handlers.ANY({ request: new Request("http://127.0.0.1:5174/api/schedule/export", { method: "GET" }) });

      // 1. /api/schedule/import
      const importAnon = await importRoute.POST(post("http://127.0.0.1:5174/api/schedule/import", { raw_text: "{\\"plans\\":[]}" }, { origin: null, ip: "198.51.100.1" }));
      const importAnonBody = await importAnon.json();
      const importEmptyBox = await importRoute.POST(post("http://127.0.0.1:5174/api/schedule/import", { raw_text: "{\\"plans\\":[]}", operbox: [] }, { origin: null, ip: "198.51.100.1" }));
      const importCross = await importRoute.POST(post("http://127.0.0.1:5174/api/schedule/import", { raw_text: "{}" }, { origin: "https://evil.example" }));
      const importTooBigRaw = await importRoute.POST(post("http://127.0.0.1:5174/api/schedule/import", { raw_text: "a".repeat(5 * 1024 * 1024 + 1) }, { ip: "198.51.100.2" }));
      const importTooBigBody = await importRoute.POST(post("http://127.0.0.1:5174/api/schedule/import", JSON.stringify({ raw_text: "ok", pad: "x".repeat(8 * 1024 * 1024 + 100) }), { ip: "198.51.100.3" }));
      const importLegacy = await importRoute.POST(post("http://127.0.0.1:5174/api/schedule/import", { method: "plan.compute", raw_text: "{}" }, { ip: "198.51.100.4" }));
      const importDupName = await importRoute.POST(post("http://127.0.0.1:5174/api/schedule/import", { raw_text: "{}", operbox: duplicateNameBox }, { ip: "198.51.100.5" }));

      let importRateLimited = null;
      for (let i = 0; i < 65; i += 1) {
        const res = await importRoute.POST(post("http://127.0.0.1:5174/api/schedule/import", { raw_text: "{}" }, { origin: null, ip: "198.51.100.99" }));
        if (res.status === 429) {
          importRateLimited = { status: res.status, retryAfter: res.headers.get("retry-after") };
          break;
        }
      }

      // 2. /api/schedule/export: MAA + Mower + execution_complete:null + type guards
      const exportOk = await exportRoute.POST(post("http://127.0.0.1:5174/api/schedule/export", { target_format: "maa", layout, shifts: [{ duration_hours: 12, rooms: [] }], cycles: 7, execution_complete: null }, { origin: null, ip: "198.51.100.10" }));
      const exportOkBody = await exportOk.json();
      const exportMowerOk = await exportRoute.POST(post("http://127.0.0.1:5174/api/schedule/export", { target_format: "mower", layout, shifts: [{ duration_hours: 12, rooms: [] }], cycles: 1 }, { origin: null, ip: "198.51.100.10" }));
      const exportMowerBody = await exportMowerOk.json();
      const exportBadCycles = await exportRoute.POST(post("http://127.0.0.1:5174/api/schedule/export", { target_format: "maa", layout, shifts: [{ duration_hours: 12, rooms: [] }], cycles: 8 }, { ip: "198.51.100.11" }));
      const exportBadOptions = await exportRoute.POST(post("http://127.0.0.1:5174/api/schedule/export", { target_format: "maa", layout, shifts: [{ duration_hours: 12, rooms: [] }], options: "bad" }, { ip: "198.51.100.11" }));
      const exportBadProfileKey = await exportRoute.POST(post("http://127.0.0.1:5174/api/schedule/export", { target_format: "maa", layout, shifts: [{ duration_hours: 12, rooms: [] }], profile_key: 123 }, { ip: "198.51.100.11" }));
      const exportBadStartTime = await exportRoute.POST(post("http://127.0.0.1:5174/api/schedule/export", { target_format: "maa", layout, shifts: [{ duration_hours: 12, rooms: [] }], start_time: 123 }, { ip: "198.51.100.11" }));
      const exportLegacy = await exportRoute.POST(post("http://127.0.0.1:5174/api/schedule/export", { target_format: "maa", layout, shifts: [{ duration_hours: 12, rooms: [] }], schema_version: 7 }, { ip: "198.51.100.12" }));

      // 3. /api/manual/evaluate & /api/mood/simulate
      const manualUnauth = await manualRoute.POST(post("http://127.0.0.1:5174/api/manual/evaluate", { mode: "efficiency", layout, operbox, shifts: [{ duration_hours: 12, rooms: [] }] }));
      const manualBadCycles = await manualRoute.POST(post("http://127.0.0.1:5174/api/manual/evaluate", { mode: "efficiency", layout, operbox, shifts: [{ duration_hours: 12, rooms: [] }], cycles: 8 }, { cookie: "aic_local_test_account=enabled" }));
      const manualLegacy = await manualRoute.POST(post("http://127.0.0.1:5174/api/manual/evaluate", { mode: "efficiency", layout, operbox, shifts: [{ duration_hours: 12, rooms: [] }], maa_import: {} }, { cookie: "aic_local_test_account=enabled" }));
      const manualDupName = await manualRoute.POST(post("http://127.0.0.1:5174/api/manual/evaluate", { mode: "efficiency", layout, operbox: duplicateNameBox, shifts: [{ duration_hours: 12, rooms: [] }] }, { cookie: "aic_local_test_account=enabled" }));
      const manualOk = await manualRoute.POST(post("http://127.0.0.1:5174/api/manual/evaluate", {
        mode: "efficiency",
        layout,
        operbox,
        shifts: [{
          duration_hours: 12,
          rooms: [{ room_id: "control", slots: [{ operator: "阿米娅", is_locked: true }] }],
        }],
        cycles: 7,
      }, { cookie: "aic_local_test_account=enabled" }));
      const manualOkBody = await manualOk.json();

      const moodUnauth = await moodRoute.POST(post("http://127.0.0.1:5174/api/mood/simulate", { input_version: "1", layout, operbox, shifts: [{ duration_hours: 12, rooms: [] }] }));
      const moodBadCycles = await moodRoute.POST(post("http://127.0.0.1:5174/api/mood/simulate", { input_version: "1", layout, operbox, shifts: [{ duration_hours: 12, rooms: [] }], cycles: 8 }, { cookie: "aic_local_test_account=enabled" }));
      const moodLegacy = await moodRoute.POST(post("http://127.0.0.1:5174/api/mood/simulate", { input_version: "1", layout, operbox, shifts: [{ duration_hours: 12, rooms: [] }], method: "plan.compute" }, { cookie: "aic_local_test_account=enabled" }));
      const moodDupName = await moodRoute.POST(post("http://127.0.0.1:5174/api/mood/simulate", { input_version: "1", layout, operbox: duplicateNameBox, shifts: [{ duration_hours: 12, rooms: [] }] }, { cookie: "aic_local_test_account=enabled" }));
      const moodOk = await moodRoute.POST(post("http://127.0.0.1:5174/api/mood/simulate", { input_version: "1", layout, operbox, shifts: [{ duration_hours: 12, rooms: [] }], cycles: 7 }, { cookie: "aic_local_test_account=enabled" }));

      // 4. /api/plan & /api/tasks: duplicate operator policy + Skland merge + legacy rejection
      const planLegacy = await planRoute.POST(post("http://127.0.0.1:5174/api/plan", { layout, boxSource: "sample", method: "plan.compute" }));
      const tasksLegacy = await tasksRoute.POST(post("http://127.0.0.1:5174/api/tasks", { layout, boxSource: "sample", schema_version: 7 }));
      const planMaaDupName = await planRoute.POST(post("http://127.0.0.1:5174/api/plan", { layout, boxSource: "maa", operbox: duplicateNameBox }, { cookie: "aic_local_test_account=enabled" }));
      const planSklandMerge = await planRoute.POST(post("http://127.0.0.1:5174/api/plan", { layout, boxSource: "skland", operbox: sklandMergeBox }, { cookie: "aic_local_test_account=enabled" }));

      console.log(JSON.stringify({
        tanstackImportPath: tanstackImportRoute.options?.id ?? tanstackImportRoute.id ?? null,
        tanstackExportPath: tanstackExportRoute.options?.id ?? tanstackExportRoute.id ?? null,
        tanstackGetImport: tanstackGetImport.status,
        tanstackGetExport: tanstackGetExport.status,
        importAnon: importAnon.status,
        importAnonBody,
        importEmptyBox: importEmptyBox.status,
        importCross: importCross.status,
        importTooBigRaw: importTooBigRaw.status,
        importTooBigBody: importTooBigBody.status,
        importLegacy: importLegacy.status,
        importDupName: importDupName.status,
        importRateLimited,
        exportOk: exportOk.status,
        exportControlSlot: exportOkBody?.data?.maa_document?.plans?.[0]?.rooms?.control?.[0] ?? null,
        exportMowerOk: exportMowerOk.status,
        exportMowerRoom: exportMowerBody?.data?.mower_document?.plan1?.room_1 ?? null,
        exportBadCycles: exportBadCycles.status,
        exportBadOptions: exportBadOptions.status,
        exportBadProfileKey: exportBadProfileKey.status,
        exportBadStartTime: exportBadStartTime.status,
        exportLegacy: exportLegacy.status,
        manualUnauth: manualUnauth.status,
        manualBadCycles: manualBadCycles.status,
        manualLegacy: manualLegacy.status,
        manualDupName: manualDupName.status,
        manualOk: manualOk.status,
        manualFactoryEff: manualOkBody?.data?.schedule?.shifts?.[0]?.rooms?.[1]?.efficiency ?? null,
        moodUnauth: moodUnauth.status,
        moodBadCycles: moodBadCycles.status,
        moodLegacy: moodLegacy.status,
        moodDupName: moodDupName.status,
        moodOk: moodOk.status,
        moodSchemaVersion: (await moodOk.json()).data?.schema_version,
        planLegacy: planLegacy.status,
        tasksLegacy: tasksLegacy.status,
        planMaaDupName: planMaaDupName.status,
        planSklandMerge: planSklandMerge.status,
      }));
      setTimeout(() => process.exit(0), 25).unref();
      `,
      {
        INFRA_SOLVER_URL: `http://127.0.0.1:${addr.port}`,
        APP_DEPLOYMENT_ENV: "local",
        LOCAL_TEST_AUTO_SIGN_IN: "0",
        BETA_RATE_LIMIT_ENABLED: "1",
        BETA_TRUSTED_PROXY_CIDRS: "127.0.0.1/32",
        BETA_BUSINESS_DB_ENABLED: "0",
        BETTER_AUTH_URL: "http://127.0.0.1:5174",
        BETTER_AUTH_SECRET: "schedule-route-probe-secret-not-for-production",
        DATABASE_URL: "postgres://invalid:invalid@127.0.0.1:1/nonexistent",
      },
    );

    assert.equal(outcome.tanstackGetImport, 405);
    assert.equal(outcome.tanstackGetExport, 405);
    assert.equal(outcome.importAnon, 200);
    assert.equal(outcome.importEmptyBox, 200);
    assert.equal("operbox" in (captured.importRequests[1] ?? {}), false);
    const importAnonData = (outcome.importAnonBody as { data?: { layout?: { scenario?: Record<string, unknown> }; schedule?: { shifts?: Array<{ periods?: unknown }> } } }).data;
    assert.equal(importAnonData?.layout?.scenario?.elite_facility_count, 4);
    assert.equal("stderr" in (importAnonData?.layout?.scenario ?? {}), false);
    assert.equal("access_token" in (importAnonData?.layout?.scenario ?? {}), false);
    assert.deepEqual(importAnonData?.schedule?.shifts?.[0]?.periods, [["08:00", "20:00"]]);

    assert.equal(outcome.importCross, 403);
    assert.equal(outcome.importTooBigRaw, 413);
    assert.equal(outcome.importTooBigBody, 413);
    assert.equal(outcome.importLegacy, 400);
    assert.equal(outcome.importDupName, 422);
    assert.deepEqual((outcome.importRateLimited as { status?: number })?.status, 429);
    assert.ok(Number((outcome.importRateLimited as { retryAfter?: string })?.retryAfter) >= 1);

    assert.equal(outcome.exportOk, 200);
    const controlSlot = outcome.exportControlSlot as { operators?: string[]; [k: string]: unknown } | null;
    assert.deepEqual(controlSlot?.operators, ["阿米娅"]);
    assert.equal(Object.prototype.hasOwnProperty.call(controlSlot ?? {}, "autofill"), false);

    assert.equal(outcome.exportMowerOk, 200);
    assert.deepEqual(outcome.exportMowerRoom, { name: "control", plans: [{ agent: "阿米娅", group: "core" }] });

    assert.equal(outcome.exportBadCycles, 400);
    assert.equal(outcome.exportBadOptions, 400);
    assert.equal(outcome.exportBadProfileKey, 400);
    assert.equal(outcome.exportBadStartTime, 400);
    assert.equal(outcome.exportLegacy, 400);

    assert.equal(outcome.manualUnauth, 401);
    assert.equal(outcome.manualBadCycles, 400);
    assert.equal(outcome.manualLegacy, 400);
    assert.equal(outcome.manualDupName, 422);
    assert.equal(outcome.manualOk, 200);
    assert.deepEqual(
      (captured.manualEvaluateRequest?.shifts as Array<{ rooms?: Array<{ slots?: unknown[] }> }>)?.[0]?.rooms?.[0]?.slots,
      [{ operator: "阿米娅", is_locked: true }],
    );
    assert.equal((outcome.manualFactoryEff as { output_kind?: string })?.output_kind, "orundum");

    assert.equal(outcome.moodUnauth, 401);
    assert.equal(outcome.moodBadCycles, 400);
    assert.equal(outcome.moodLegacy, 400);
    assert.equal(outcome.moodDupName, 422);
    assert.equal(outcome.moodOk, 200);
  assert.equal(outcome.moodSchemaVersion, 2);

    assert.equal(outcome.planLegacy, 400);
    assert.equal(outcome.tasksLegacy, 400);
    assert.equal(outcome.planMaaDupName, 422);
    assert.equal(outcome.planSklandMerge, 200);
    assert.deepEqual(
      (captured.solveRequest?.operbox as Array<{ name: string }>).map((entry) => entry.name),
      ["阿米娅"],
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
