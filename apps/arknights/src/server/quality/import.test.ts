import assert from "node:assert/strict";
import test from "node:test";
import { parseReproductionPackage } from "@riic/arknights-domain/reproduction-package";
import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type ContractSolveRotationInput,
  type SolveResponse,
  type TimedRotationProfile,
} from "@riic/contracts/solver-http";
import { previewImports, unzipReproductions } from "./import.ts";
import { prepareQualitySolve } from "./worker.ts";

test("preview keeps valid entries and reports each invalid JSON separately", () => {
  const files = ["{", "[]", "not json"].map((value, i) => ({ name: `${i}.json`, data: Buffer.from(value) }));
  const entries = previewImports(files);
  assert.equal(entries.length, 3);
  assert.ok(entries.every((entry) => entry.error && !entry.input));
  assert.throws(() => previewImports(Array.from({ length: 501 }, () => files[0])), /500/);
  assert.match(previewImports([{ name: "big.json", data: Buffer.alloc(2 * 1024 * 1024 + 1, 32) }])[0].error!, /2 MiB/);
});
// A standards-compliant empty stored member: CRC32 and compressed size are both zero.
function archive(name: string, size = 0, mode = 0) {
  const n = Buffer.from(name), local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(n.length, 26);
  central.writeUInt32LE(0x02014b50); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(size, 24); central.writeUInt32LE(mode >>> 0, 38);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + n.length, 12); end.writeUInt32LE(local.length + n.length, 16);
  return Buffer.concat([local, n, central, n, end]);
}
test("ZIP rejects traversal, symlinks, forged sizes and truncated directories", () => {
  assert.equal(unzipReproductions(archive("case.json"))[0].name, "case.json");
  for (const name of ["../case.json", "/case.json", "C:/case.json", "a\\case.json"]) assert.throws(() => unzipReproductions(archive(name)), /路径/);
  assert.throws(() => unzipReproductions(archive("link.json", 0, 0xa000 << 16)), /符号链接/);
  assert.throws(() => unzipReproductions(archive("bomb.json", 3 * 1024 * 1024)), /大小/);
  assert.throws(() => unzipReproductions(archive("bad.json", 1)), /校验/);
  assert.throws(() => unzipReproductions(Buffer.from("PK")), /目录/);
});

test("quality worker validates historical reproductions against the submitted rotation", () => {
  const mainBackup = { topology: "main_backup", shift_hours: [12, 12] } satisfies ContractSolveRotationInput;
  const cases: [TimedRotationProfile, ContractSolveRotationInput, TimedRotationProfile, number[]][] = [
    ["generic_single", "single_24", "single_24", [24]],
    ["generic_main_backup", mainBackup, "main_backup_12_12", [12, 12]],
    ["fiammetta_witch_12_12", mainBackup, "main_backup_12_12", [12, 12]],
    ["generic_abc", "abc_12_6_6", "abc_12_6_6", [12, 6, 6]],
  ];
  for (const [rotation, submittedRotation, profileKey, hours] of cases) {
    const input = parseReproductionPackage({
      rotation,
      fiammetta_enable: false,
      layout: {
        template: "243",
        drone_cap: 235,
        scenario: {},
        rooms: [
          { id: "control", kind: "control_center", level: 5 },
          { id: "power_1", kind: "power_plant", level: 3 },
        ],
      },
      operbox: [{ id: "char_test", name: "测试", elite: 2, level: 90, potential: 6, rarity: 6, own: true }],
    });
    const { solveRequest, validateResponse } = prepareQualitySolve(input);
    assert.deepEqual(solveRequest.options.rotation, submittedRotation, rotation);

    const rotationSnapshot = { daily_manufacture_efficiency: 0, daily_power_efficiency: 0, daily_trade_efficiency: 0 };
    const combo = { operators: [], final_efficiency: 0 };
    const response = {
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      profile: {
        schema_version: 5,
        rotation_profile: profileKey,
        rotation: rotationSnapshot,
        baseline_rotation: rotationSnapshot,
        baseline_label: "Quality baseline",
        layout_label: "Quality",
        operbox_label: "Quality reproduction",
        domains: [{ id: "trade", label: "Trade", current: combo, baseline: combo, gap_ratio: 0, severity: "ok" }],
        actions: [],
        flags: [],
        narration_hints: [],
        summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 0, manufacture_pool_ready: 0 },
      },
      schedule: {
        profile_key: profileKey,
        rotation_mode: "timed",
        execution_complete: true,
        daily_is_estimate: false,
        daily: {
          manufacture: 0, power: 0, trade: 0,
          production: { battle_records: 0, lmd: 0, originium_shards: 0, orundum: 0, pure_gold: 0 },
        },
        drone_accounting: { per_shift: [], total_battle_records_per_day: 0, total_lmd_per_day: 0, total_pure_gold_per_day: 0 },
        shifts: hours.map((duration_hours, index) => ({
          index,
          duration_hours,
          efficiencies: {
            manufacture_efficiency: 0, power_efficiency: 0, trade_efficiency: 0,
            weighted_manufacture: 0, weighted_power: 0, weighted_trade: 0,
          },
          events: {},
          rooms: [{ room_id: "control", facility: "control_center", level: 5, slots: [{ operator: "测试" }] }],
        })),
      },
      training_advice: {
        schema_version: 2, context: {}, newbie_section_status: "complete",
        combinations: [], incomplete_newbie: [], recommendations: [],
      },
    } satisfies SolveResponse;
    assert.equal(validateResponse(response), response, rotation);
    const mismatched = structuredClone(response);
    mismatched.schedule.shifts[0]!.duration_hours += 1;
    assert.throws(() => validateResponse(mismatched), /incomplete or mismatched schedule rotation/, rotation);
  }
});
