import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { assertNoSolverJsonValue, validateCapabilitiesResponse } from "./http-contract-smoke.mjs";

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
