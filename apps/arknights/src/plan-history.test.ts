import assert from "node:assert/strict";
import test from "node:test";

import { parsePlanHistory } from "./plan-history.ts";
import { SESSION_TTL_MS } from "@riic/arknights-domain/persistence";

const now = Date.parse("2026-08-16T00:00:00.000Z");
const validResult = {
  contractVersion: 2,
  profile: {
    schema_version: 5,
    rotation_profile: "single_24",
    layout_label: "243",
    operbox_label: "示例",
    baseline_label: "基准",
    summary: { owned: 1, tier_up_owned: 1, trade_pool_ready: 1, manufacture_pool_ready: 1 },
    domains: [],
    rotation: { daily_manufacture_efficiency: 0, daily_power_efficiency: 0, daily_trade_efficiency: 0 },
    baseline_rotation: { daily_manufacture_efficiency: 0, daily_power_efficiency: 0, daily_trade_efficiency: 0 },
    actions: [],
    flags: [],
    narration_hints: [],
    repoRoot: "/secret",
  },
  schedule: {
    profile_key: "single_24",
    rotation_mode: "timed",
    execution_complete: true,
    daily_is_estimate: false,
    daily: {
      trade: 0,
      manufacture: 0,
      power: 0,
      production: { lmd: 0, pure_gold: 0, battle_records: 0, originium_shards: 0, orundum: 0 },
    },
    drone_accounting: {
      per_shift: [],
      total_battle_records_per_day: 0,
      total_lmd_per_day: 0,
      total_pure_gold_per_day: 0,
    },
    shifts: [{
      index: 0,
      duration_hours: 24,
      efficiencies: { trade_efficiency: 0, manufacture_efficiency: 0, power_efficiency: 0, weighted_trade: 0, weighted_manufacture: 0, weighted_power: 0 },
      events: { training_assist: "能天使" },
      rooms: [],
    }],
    stderr: "secret",
  },
  durationMs: 123,
  diagnosticId: "diagnostic-1",
  debug: { stdout: "secret" },
};

test("plan history rejects expired and malformed entries", () => {
  const entries = parsePlanHistory(JSON.stringify([
    { savedAt: new Date(now - SESSION_TTL_MS).toISOString(), result: validResult },
    { savedAt: "invalid", result: validResult },
  ]), now);
  assert.deepEqual(entries, []);
});

test("plan history normalizes public data and strips internal fields", () => {
  const [entry] = parsePlanHistory(JSON.stringify([
    { savedAt: new Date(now - 1_000).toISOString(), result: validResult },
  ]), now);
  assert.ok(entry);
  assert.equal("debug" in entry.result, false);
  assert.equal("repoRoot" in (entry.result.profile ?? {}), false);
  assert.equal("stderr" in entry.result.schedule, false);
  assert.equal(entry.result.schedule.shifts[0]?.events.training_assist, "能天使");
});
