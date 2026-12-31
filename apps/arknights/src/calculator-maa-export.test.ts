import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { PRESETS } from "@riic/arknights-domain/blueprint";
import type {
  CapabilitiesResponse,
  ContractScheduleModel,
  ScheduleExportRequest,
  ScheduleExportResponse,
} from "@riic/contracts/solver-http";
import { ApiClientError } from "./api.ts";
import { POST } from "./app/api/schedule/export/route.ts";
import { canExportMaaPresets, requestCalculatorMaaDownload } from "./calculator-maa-export.ts";

const layout = PRESETS[0]!.layout;
const settings = { strictMaaOperatorOrder: false, allowReplacementOperatorSort: true };

function schedule(profile = "generic_main_backup", count = 2): ContractScheduleModel {
  return {
    profile_key: profile, rotation_mode: "timed", execution_complete: true,
    schedule_mode: "period", start_time: " 07:30 ", dorm_locks: ["0:芬"], warnings: [],
    daily_is_estimate: false,
    daily: {
      manufacture: 0, power: 0, trade: 0,
      production: { battle_records: 0, lmd: 0, originium_shards: 0, orundum: 0, pure_gold: 0 },
    },
    drone_accounting: {
      per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0,
    },
    shifts: Array.from({ length: count }, (_, index) => ({
      index, duration_hours: 24 / count,
      efficiencies: {
        manufacture_efficiency: 0, power_efficiency: 0, trade_efficiency: 0,
        weighted_manufacture: 0, weighted_power: 0, weighted_trade: 0,
      },
      events: {}, warnings: [],
      rooms: [{
        room_id: "control", facility: "control_center", level: 5,
        slots: [{ operator: index === 0 ? "阿米娅" : "香草" }],
      }],
    })),
  };
}

function response(withQueues: boolean): ScheduleExportResponse {
  return {
    target_format: "maa",
    lossy_notes: ["导出提示"],
    maa_document: {
      plans: ["阿米娅", "香草"].map((operator, index) => ({
        name: String(index + 1), Fiammetta: { enable: false, order: "pre", target: "" },
        rooms: {
          control: [{
            operators: [operator], skip: false, sort: true,
            ...(withQueues ? { preset_queue: index + 1 } : {}),
          }],
        },
      })),
    },
  };
}

// Run both HTTP adapters and the public route. Only the upstream transport is simulated.
function mockSolver(t: TestContext, name: string, features: string[], result: ScheduleExportResponse) {
  const base = `https://${name}.example`;
  const requests: ScheduleExportRequest[] = [];
  const paths: string[] = [];
  const statuses: number[] = [];
  const lane = { active: 0, capacity: 1, wait_limit: 1, waiting: 0 };
  const caps: CapabilitiesResponse = {
    contract_version: 2, http_api_version: "v1", schedule_model: "isomorphic_shifts_v1",
    solver_executable_sha256: "1".repeat(64), data_fingerprint: "test",
    features, lanes: { fast: lane, slow: lane },
  };
  const previous = process.env;
  process.env = { ...previous, INFRA_SOLVER_MODE: "http", INFRA_SOLVER_URL: base, BETA_STORAGE_DIR: "" };
  t.after(() => { process.env = previous; });
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (input === "/api/schedule/export") {
      const res = await POST(new Request(`https://web.example${input}`, init));
      statuses.push(res.status);
      return res;
    }
    paths.push(input);
    if (input === `${base}/v1/capabilities`) return Response.json(caps);
    assert.equal(input, `${base}/v1/schedule/export`);
    requests.push(JSON.parse(String(init?.body)));
    return Response.json(result);
  });
  return { requests, paths, statuses };
}

test("only complete timed main/backup and ABC schedules offer presets, including custom durations", async (t) => {
  for (const key of ["main_backup_12_12", "main_backup_24_24", "generic_main_backup"]) {
    assert.equal(canExportMaaPresets(schedule(key, 2)), true);
    assert.equal(canExportMaaPresets(schedule(key, 3)), false);
  }
  for (const key of ["abc_12_6_6", "abc_12_12_12", "generic_abc"]) {
    assert.equal(canExportMaaPresets(schedule(key, 3)), true);
    assert.equal(canExportMaaPresets(schedule(key, 2)), false);
  }
  const { paths } = mockSolver(t, "disabled", [], response(false));
  for (const invalid of [
    schedule("single_24", 1), schedule("generic_single", 1), schedule("abyssal_7_5_7_5", 4),
    schedule("fiammetta_8_8_4_4", 4), schedule("fiammetta_witch_12_12", 2),
    { ...schedule(), execution_complete: false },
    { ...schedule("main_backup_24_24"), rotation_mode: "auto_rotation" as const },
    { ...schedule(), rotation_mode: "manual" as const },
  ]) {
    assert.equal(canExportMaaPresets(invalid), false);
    await assert.rejects(requestCalculatorMaaDownload(invalid, layout, settings, "preset"), /Unsupported/);
  }
  assert.deepEqual(paths, []);
});

test("default and preset downloads preserve settings, field projection and distinct filenames", async (t) => {
  const { requests, paths, statuses } = mockSolver(t, "supported", ["maa_preset_queue_export_v1"], response(true));
  const standard = await requestCalculatorMaaDownload(schedule(), layout, settings);
  assert.equal(standard.fileName, "arknights-infra-schedule-maa.json");
  assert.deepEqual(standard.document, response(false).maa_document);
  assert.deepEqual(paths, ["https://supported.example/v1/schedule/export"]);
  const preset = await requestCalculatorMaaDownload(schedule(), layout, settings, "preset");
  assert.equal(preset.fileName, "arknights-infra-schedule-maa-preset.json");
  assert.deepEqual(preset.document, response(true).maa_document);
  assert.deepEqual(preset.notes, ["导出提示"]);
  assert.deepEqual(statuses, [200, 200]);
  assert.equal(requests[0]?.contract_version, 2);
  assert.equal(requests[0]?.source_kind, "calculator");
  assert.equal(requests[0]?.start_time, "07:30");
  assert.deepEqual(requests[0]?.dorm_locks, ["0:芬"]);
  assert.deepEqual(requests[0]?.options, { strict_operator_order: false, allow_replacement_sort: true });
  assert.deepEqual(requests[1], { ...requests[0], options: { ...requests[0]?.options, include_preset_queue: true } });
});

test("old solver refuses preset before export, while standard download remains usable", async (t) => {
  const { requests, statuses } = mockSolver(t, "old", ["schedule_export"], response(false));
  await assert.rejects(requestCalculatorMaaDownload(schedule(), layout, settings, "preset"),
    (error) => error instanceof ApiClientError && error.code === "AIC-REQ-1001" && /预设队列/.test(error.message));
  assert.deepEqual(statuses, [422]);
  assert.deepEqual(requests, []);
  assert.equal((await requestCalculatorMaaDownload(schedule(), layout, settings)).fileName, "arknights-infra-schedule-maa.json");
  assert.deepEqual(statuses, [422, 200]);
});

test("missing queues from an advertising solver or an older Web API never produce a preset file", async (t) => {
  const { statuses } = mockSolver(t, "missing", ["maa_preset_queue_export_v1"], response(false));
  await assert.rejects(requestCalculatorMaaDownload(schedule(), layout, settings, "preset"),
    (error) => error instanceof ApiClientError && error.code === "AIC-PLAN-3004");
  assert.deepEqual(statuses, [502]);
  t.mock.method(globalThis, "fetch", async () => Response.json({
    success: true, requestId: "test-older-api", data: response(false),
  }));
  await assert.rejects(requestCalculatorMaaDownload(schedule(), layout, settings, "preset"), /invalid MAA document/);
});

test("malformed preset opt-in is a 400 before any solver call", async (t) => {
  const { paths } = mockSolver(t, "invalid", [], response(false));
  const res = await POST(new Request("https://web.example/api/schedule/export", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contract_version: 2, layout, source_kind: "calculator", target_format: "maa",
      shifts: [{ duration_hours: 12 }, { duration_hours: 12 }], options: { include_preset_queue: "true" },
    }),
  }));
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.fieldErrors[0].path, "options.include_preset_queue");
  assert.deepEqual(paths, []);
});
