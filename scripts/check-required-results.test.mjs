import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { parseTestReport, runCli, verifyRequiredResults } from "./check-required-results.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

test("verifyRequiredResults passes a green structured summary matching candidate_sha", () => {
  const report = parseTestReport(JSON.stringify({
    status: "PASSED",
    candidate_sha: SHA_A,
    executed: 2,
    passed: 2,
    failed: 0,
    skipped: 0,
    cases: [
      { id: "consumer:solve-valid", status: "passed" },
      { id: "consumer:solve-invalid-rejected", status: "passed" },
    ],
  }));
  const result = verifyRequiredResults({
    report,
    requiredIds: ["consumer:solve-valid", "consumer:solve-invalid-rejected"],
    expectedCandidateSha: SHA_A,
  });
  assert.equal(result.ok, true);
  assert.equal(result.executed, 2);
  assert.equal(result.passed, 2);
  assert.equal(result.skipped, 0);
});

test("verifyRequiredResults rejects skipped, empty, missing-id, and sha-mismatched reports", () => {
  const skippedReport = parseTestReport(JSON.stringify({
    status: "SKIPPED",
    candidate_sha: SHA_A,
    executed: 0,
    passed: 0,
    skipped: 1,
    cases: [],
  }));
  assert.equal(verifyRequiredResults({ report: skippedReport, requiredIds: ["a"], expectedCandidateSha: SHA_A }).ok, false);

  const partialSkip = parseTestReport(JSON.stringify({
    status: "PASSED",
    candidate_sha: SHA_A,
    cases: [
      { id: "req-1", status: "passed" },
      { id: "req-2", status: "skipped" },
    ],
  }));
  const skipCheck = verifyRequiredResults({ report: partialSkip, requiredIds: ["req-1", "req-2"] });
  assert.equal(skipCheck.ok, false);
  assert.equal(skipCheck.skipped, 1);

  const shaMismatch = verifyRequiredResults({
    report: parseTestReport(JSON.stringify({
      status: "PASSED",
      candidate_sha: SHA_B,
      cases: [{ id: "req-1", status: "passed" }],
    })),
    requiredIds: ["req-1"],
    expectedCandidateSha: SHA_A,
  });
  assert.equal(shaMismatch.ok, false);
});

test("parseTestReport supports Playwright JSON and TAP reports and CLI exits appropriately", async () => {
  const pw = parseTestReport(JSON.stringify({
    suites: [{
      title: "smoke",
      specs: [{
        id: "spec-1",
        title: "valid solve",
        ok: true,
        tests: [{ results: [{ status: "passed" }] }],
      }],
    }],
  }));
  assert.equal(verifyRequiredResults({ report: pw, requiredIds: ["spec-1"] }).ok, true);

  const tap = parseTestReport("TAP version 13\nok 1 - alpha\nok 2 - beta # SKIP no db\n");
  assert.equal(verifyRequiredResults({ report: tap, requiredIds: ["alpha"] }).ok, true);
  assert.equal(verifyRequiredResults({ report: tap, requiredIds: ["alpha", "beta"] }).ok, false);

  const dir = await mkdtemp(path.join(tmpdir(), "check-required-results-"));
  try {
    const emptyFile = path.join(dir, "empty.json");
    const skipFile = path.join(dir, "skip.json");
    const passFile = path.join(dir, "pass.json");
    await writeFile(emptyFile, "", "utf8");
    await writeFile(skipFile, JSON.stringify({ status: "SKIPPED", executed: 0, skipped: 1, passed: 0, cases: [] }), "utf8");
    await writeFile(passFile, JSON.stringify({
      status: "PASSED",
      candidate_sha: SHA_A,
      executed: 1,
      passed: 1,
      skipped: 0,
      cases: [{ id: "req-1", status: "passed" }],
    }), "utf8");

    assert.equal(await runCli(["--report", emptyFile, "--require", "req-1"]), 1);
    assert.equal(await runCli(["--report", skipFile, "--require", "req-1"]), 1);
    assert.equal(await runCli(["--report", passFile, "--candidate-sha", SHA_A, "--require", "req-1"]), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Playwright report with ok:true but tests:[] or results:[] fails closed with exit 1", async () => {
  const zeroTestsPayload = JSON.stringify({
    suites: [{
      title: "smoke",
      specs: [{
        id: "spec-zero-tests",
        title: "never ran",
        ok: true,
        tests: [],
      }],
    }],
  });
  const zeroResultsPayload = JSON.stringify({
    suites: [{
      title: "smoke",
      specs: [{
        id: "spec-zero-results",
        title: "no results",
        ok: true,
        tests: [{ status: "expected", results: [] }],
      }],
    }],
  });

  const checkZeroTests = verifyRequiredResults({
    report: parseTestReport(zeroTestsPayload),
    requiredIds: ["spec-zero-tests"],
  });
  assert.equal(checkZeroTests.ok, false);
  assert.equal(checkZeroTests.executed, 0);
  assert.equal(checkZeroTests.passed, 0);

  const checkZeroResults = verifyRequiredResults({
    report: parseTestReport(zeroResultsPayload),
    requiredIds: ["spec-zero-results"],
  });
  assert.equal(checkZeroResults.ok, false);
  assert.equal(checkZeroResults.executed, 0);
  assert.equal(checkZeroResults.passed, 0);

  const dir = await mkdtemp(path.join(tmpdir(), "check-required-pw-zero-"));
  try {
    const f1 = path.join(dir, "zero-tests.json");
    const f2 = path.join(dir, "zero-results.json");
    await writeFile(f1, zeroTestsPayload, "utf8");
    await writeFile(f2, zeroResultsPayload, "utf8");
    assert.equal(await runCli(["--report", f1, "--require", "spec-zero-tests"]), 1);
    assert.equal(await runCli(["--report", f2, "--require", "spec-zero-results"]), 1);
    assert.equal(await runCli(["--report", f1]), 1);
    assert.equal(await runCli(["--report", f2]), 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
