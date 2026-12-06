import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

function normalizeStatus(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "passed" || value === "pass" || value === "ok" || value === "expected") return "passed";
  if (value === "skipped" || value === "skip") return "skipped";
  if (value === "todo") return "todo";
  if (value === "failed" || value === "fail" || value === "unexpected" || value === "timedout" || value === "interrupted" || value === "flaky") {
    return "failed";
  }
  return "unknown";
}

function collectPlaywrightCases(suites, prefix = [], out = []) {
  for (const suite of suites ?? []) {
    const nextPrefix = suite?.title ? [...prefix, suite.title] : prefix;
    for (const spec of suite?.specs ?? []) {
      const specTitle = spec?.title ? [...nextPrefix, spec.title].join(" > ") : nextPrefix.join(" > ");
      const tests = Array.isArray(spec?.tests) ? spec.tests : [];
      if (tests.length === 0) {
        // Never synthesize a passing result when Playwright recorded zero test executions.
        out.push({
          id: spec?.id || specTitle,
          title: specTitle,
          status: "unexecuted",
        });
        continue;
      }
      for (const testItem of tests) {
        const results = Array.isArray(testItem?.results) ? testItem.results : [];
        if (results.length === 0) {
          out.push({
            id: spec?.id || testItem?.id || specTitle,
            title: specTitle,
            status: "unexecuted",
          });
          continue;
        }
        const lastResult = results.at(-1);
        out.push({
          id: spec?.id || testItem?.id || specTitle,
          title: specTitle,
          status: normalizeStatus(lastResult?.status),
        });
      }
    }
    if (Array.isArray(suite?.suites)) {
      collectPlaywrightCases(suite.suites, nextPrefix, out);
    }
  }
  return out;
}

function parseTapReport(text) {
  const cases = [];
  let candidateSha = null;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const shaMatch = /^#\s*candidate_sha[:=]\s*([0-9a-f]{7,40})\b/iu.exec(line);
    if (shaMatch) {
      candidateSha = shaMatch[1];
      continue;
    }
    const tapMatch = /^(not ok|ok)\s+\d+(?:\s*-\s*|\s+)?(.*)$/u.exec(line);
    if (!tapMatch) continue;
    const isOk = tapMatch[1] === "ok";
    const rest = tapMatch[2].trim();
    const directiveMatch = /^(.*?)\s*#\s*(SKIP|TODO)\b.*$/iu.exec(rest);
    if (directiveMatch) {
      const name = directiveMatch[1].trim();
      const directive = directiveMatch[2].toLowerCase();
      cases.push({
        id: name,
        title: name,
        status: directive === "skip" ? "skipped" : "todo",
      });
    } else {
      cases.push({
        id: rest,
        title: rest,
        status: isOk ? "passed" : "failed",
      });
    }
  }
  return { format: "tap", candidate_sha: candidateSha, report_status: null, cases };
}

function parseNdjsonEvents(text) {
  const lines = text.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;
  const cases = [];
  let candidateSha = null;
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return null;
    }
    if (!entry || typeof entry !== "object") return null;
    if (typeof entry.candidate_sha === "string") candidateSha = entry.candidate_sha;
    if (entry.type === "test:pass" || entry.type === "test:fail") {
      const data = entry.data ?? {};
      const name = String(data.name ?? "").trim();
      if (!name) continue;
      let status = entry.type === "test:pass" ? "passed" : "failed";
      if (data.skip) status = "skipped";
      else if (data.todo) status = "todo";
      cases.push({ id: name, title: name, status });
    } else if (typeof entry.id === "string" && typeof entry.status === "string") {
      cases.push({ id: entry.id, title: entry.title ?? entry.id, status: normalizeStatus(entry.status) });
    }
  }
  if (cases.length === 0) return null;
  return { format: "ndjson", candidate_sha: candidateSha, report_status: null, cases };
}

export function parseTestReport(rawText) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) {
    throw new Error("Test report is empty.");
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const candidateSha = parsed.candidate_sha ?? parsed.candidateSha ?? parsed.commitSha ?? null;
      const reportStatus = typeof parsed.status === "string" ? parsed.status.toUpperCase() : null;

      // Custom structured summary (e.g. http-contract-smoke.mjs)
      if (Array.isArray(parsed.cases)) {
        const cases = parsed.cases.map((item) => ({
          id: String(item?.id ?? item?.name ?? "").trim(),
          title: String(item?.title ?? item?.id ?? item?.name ?? "").trim(),
          status: normalizeStatus(item?.status),
        })).filter((c) => c.id.length > 0);
        return {
          format: "summary-json",
          candidate_sha: candidateSha,
          report_status: reportStatus,
          declared_counts: {
            executed: typeof parsed.executed === "number" ? parsed.executed : null,
            passed: typeof parsed.passed === "number" ? parsed.passed : null,
            skipped: typeof parsed.skipped === "number" ? parsed.skipped : null,
            failed: typeof parsed.failed === "number" ? parsed.failed : null,
          },
          cases,
        };
      }

      // Playwright JSON reporter format
      if (Array.isArray(parsed.suites)) {
        return {
          format: "playwright-json",
          candidate_sha: candidateSha,
          report_status: reportStatus,
          cases: collectPlaywrightCases(parsed.suites),
        };
      }

      // Generic tests array
      if (Array.isArray(parsed.tests)) {
        const cases = parsed.tests.map((item) => ({
          id: String(item?.id ?? item?.name ?? item?.title ?? "").trim(),
          title: String(item?.title ?? item?.name ?? item?.id ?? "").trim(),
          status: normalizeStatus(item?.status),
        })).filter((c) => c.id.length > 0);
        return {
          format: "tests-json",
          candidate_sha: candidateSha,
          report_status: reportStatus,
          cases,
        };
      }
    }
  } catch {
    // Fall through to NDJSON or TAP parsing.
  }

  const ndjson = parseNdjsonEvents(trimmed);
  if (ndjson) return ndjson;

  if (/^(?:TAP version \d+|(?:not )?ok \d+)/mu.test(trimmed)) {
    return parseTapReport(trimmed);
  }

  throw new Error("Unrecognized test report format (expected JSON summary, Playwright JSON, NDJSON, or TAP).");
}

export function verifyRequiredResults({
  report,
  requiredIds = [],
  expectedCandidateSha = null,
}) {
  const errors = [];
  const cases = Array.isArray(report?.cases) ? report.cases : [];

  if (report?.report_status === "SKIPPED") {
    errors.push("Report top-level status is SKIPPED.");
  } else if (report?.report_status === "FAILED") {
    errors.push("Report top-level status is FAILED.");
  }

  if (expectedCandidateSha) {
    if (!report?.candidate_sha) {
      errors.push(`Expected candidate_sha=${expectedCandidateSha}, but report omits candidate_sha.`);
    } else if (report.candidate_sha !== expectedCandidateSha) {
      errors.push(`candidate_sha mismatch: expected ${expectedCandidateSha}, got ${report.candidate_sha}.`);
    }
  }

  const totalExecuted = cases.filter((c) => c.status === "passed" || c.status === "failed").length;
  const totalPassed = cases.filter((c) => c.status === "passed").length;
  const totalFailed = cases.filter((c) => c.status === "failed").length;
  const totalSkipped = cases.filter((c) => c.status === "skipped" || c.status === "todo").length;
  const totalUnexecuted = cases.filter((c) => c.status === "unexecuted" || c.status === "unknown").length;

  if (report?.declared_counts) {
    if (report.declared_counts.executed !== null && report.declared_counts.executed <= 0) {
      errors.push(`Report declared executed=${report.declared_counts.executed} (must be > 0).`);
    }
    if (report.declared_counts.skipped !== null && report.declared_counts.skipped > 0 && requiredIds.length === 0) {
      errors.push(`Report declared skipped=${report.declared_counts.skipped} (must be 0).`);
    }
  }

  if (cases.length === 0) {
    errors.push("Report contains zero test cases.");
  }

  let checkedExecuted = totalExecuted;
  let checkedPassed = totalPassed;
  let checkedSkipped = totalSkipped;
  let checkedFailed = totalFailed;
  const missingIds = [];

  if (requiredIds.length > 0) {
    checkedExecuted = 0;
    checkedPassed = 0;
    checkedSkipped = 0;
    checkedFailed = 0;

    for (const requiredId of requiredIds) {
      const matched = cases.filter((c) => c.id === requiredId || c.title === requiredId);
      if (matched.length === 0) {
        missingIds.push(requiredId);
        errors.push(`Required scenario missing from report: ${requiredId}`);
        continue;
      }
      for (const entry of matched) {
        if (entry.status === "passed") {
          checkedExecuted += 1;
          checkedPassed += 1;
        } else if (entry.status === "failed") {
          checkedExecuted += 1;
          checkedFailed += 1;
          errors.push(`Required scenario failed: ${requiredId}`);
        } else if (entry.status === "skipped" || entry.status === "todo") {
          checkedSkipped += 1;
          errors.push(`Required scenario was ${entry.status}: ${requiredId}`);
        } else {
          errors.push(`Required scenario has non-terminal/unknown status (${entry.status}): ${requiredId}`);
        }
      }
    }
  } else {
    if (totalFailed > 0) {
      errors.push(`Report has ${totalFailed} failed case(s).`);
    }
    if (totalSkipped > 0) {
      errors.push(`Report has ${totalSkipped} skipped/todo case(s).`);
    }
    if (totalUnexecuted > 0) {
      errors.push(`Report has ${totalUnexecuted} unexecuted/non-terminal case(s) with missing results.`);
    }
  }

  if (checkedExecuted <= 0) {
    errors.push(`Required set executed count must be > 0 (got ${checkedExecuted}).`);
  }
  if (checkedSkipped !== 0) {
    errors.push(`Required set skipped count must be 0 (got ${checkedSkipped}).`);
  }

  return {
    ok: errors.length === 0,
    format: report?.format ?? "unknown",
    candidate_sha: report?.candidate_sha ?? null,
    required_count: requiredIds.length,
    executed: checkedExecuted,
    passed: checkedPassed,
    failed: checkedFailed,
    skipped: checkedSkipped,
    missing: missingIds,
    total_cases: cases.length,
    errors,
  };
}

export function parseCliArgs(argv) {
  let reportPath = null;
  let candidateSha = null;
  const requiredIds = [];
  let requireFile = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report") {
      reportPath = argv[++i] ?? null;
    } else if (arg === "--candidate-sha") {
      candidateSha = argv[++i] ?? null;
    } else if (arg === "--require") {
      const raw = argv[++i] ?? "";
      for (const id of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
        requiredIds.push(id);
      }
    } else if (arg === "--require-file") {
      requireFile = argv[++i] ?? null;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!reportPath) {
    throw new Error("Usage: node scripts/check-required-results.mjs --report <path> [--candidate-sha <sha>] [--require id1,id2] [--require-file <path>]");
  }
  return { reportPath, candidateSha, requiredIds, requireFile };
}

export async function runCli(argv = process.argv.slice(2)) {
  try {
    const { reportPath, candidateSha, requiredIds, requireFile } = parseCliArgs(argv);
    const allRequired = [...requiredIds];
    if (requireFile) {
      const content = await readFile(requireFile, "utf8");
      const trimmed = content.trim();
      if (trimmed.startsWith("[")) {
        const parsed = JSON.parse(trimmed);
        if (!Array.isArray(parsed)) throw new Error("--require-file JSON must be an array of IDs");
        for (const item of parsed) {
          if (typeof item === "string" && item.trim()) allRequired.push(item.trim());
        }
      } else {
        for (const line of trimmed.split(/\r?\n/u)) {
          const clean = line.trim();
          if (clean && !clean.startsWith("#")) allRequired.push(clean);
        }
      }
    }

    const rawReport = await readFile(reportPath, "utf8");
    const report = parseTestReport(rawReport);
    const result = verifyRequiredResults({
      report,
      requiredIds: allRequired,
      expectedCandidateSha: candidateSha,
    });

    const rendered = `${JSON.stringify(result, null, 2)}\n`;
    if (!result.ok) {
      process.stderr.write(rendered);
      return 1;
    }
    process.stdout.write(rendered);
    return 0;
  } catch (error) {
    const payload = {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
    };
    process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const exitCode = await runCli();
  process.exit(exitCode);
}
