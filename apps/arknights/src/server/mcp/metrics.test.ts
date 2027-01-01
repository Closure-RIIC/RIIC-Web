import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateMcpMetricsSeries,
  getPendingMcpApiMetrics,
  parseMcpMetricApiFilter,
  parseMcpMetricRange,
  recordMcpApiError,
  recordMcpApiRejected,
  recordMcpApiRequestStart,
  resetMcpApiMetricsState,
} from "./metrics.ts";

test("in-memory metrics accumulator tracks peak concurrency, requests, rejections, and errors per minute bucket", () => {
  resetMcpApiMetricsState();
  const baseMs = Date.parse("2027-01-01T12:00:10.000Z");

  recordMcpApiRequestStart("solve_schedule", 1, baseMs);
  recordMcpApiRequestStart("solve_schedule", 2, baseMs + 5_000);
  recordMcpApiRequestStart("solve_schedule", 1, baseMs + 10_000);
  recordMcpApiRejected("solve_schedule", baseMs + 12_000);
  recordMcpApiError("solve_schedule", baseMs + 15_000);
  recordMcpApiRequestStart("endpoint:tools", 3, baseMs + 20_000);

  const pending = getPendingMcpApiMetrics();
  assert.equal(pending.length, 2);

  const solve = pending.find((row) => row.apiName === "solve_schedule");
  assert.deepEqual(solve, {
    bucketMinuteMs: Date.parse("2027-01-01T12:00:00.000Z"),
    apiName: "solve_schedule",
    peakConcurrent: 2,
    requestCount: 3,
    rejectedCount: 1,
    errorCount: 1,
  });

  const tools = pending.find((row) => row.apiName === "endpoint:tools");
  assert.deepEqual(tools, {
    bucketMinuteMs: Date.parse("2027-01-01T12:00:00.000Z"),
    apiName: "endpoint:tools",
    peakConcurrent: 3,
    requestCount: 1,
    rejectedCount: 0,
    errorCount: 0,
  });
});

test("aggregateMcpMetricsSeries merges DB and in-memory rows, aggregates all/single APIs, and zero-fills ranges", () => {
  const nowMs = Date.parse("2027-01-01T12:30:00.000Z");
  const minA = Date.parse("2027-01-01T12:10:00.000Z");
  const minB = Date.parse("2027-01-01T12:20:00.000Z");

  const rows = [
    // DB row + unflushed delta for same minute and API should merge (max peak, sum counts).
    { bucketMinuteMs: minA, apiName: "solve_schedule" as const, peakConcurrent: 1, requestCount: 4, rejectedCount: 1, errorCount: 0 },
    { bucketMinuteMs: minA, apiName: "solve_schedule" as const, peakConcurrent: 2, requestCount: 2, rejectedCount: 0, errorCount: 1 },
    // Different API in the same minute adds to total concurrent peak in "all" mode.
    { bucketMinuteMs: minA, apiName: "query_skills" as const, peakConcurrent: 5, requestCount: 30, rejectedCount: 0, errorCount: 0 },
    // Another minute in the same 1h display slot for 24h mode.
    { bucketMinuteMs: minB, apiName: "solve_schedule" as const, peakConcurrent: 1, requestCount: 3, rejectedCount: 2, errorCount: 0 },
  ];

  // 1h mode -> 60 1-minute zero-filled points.
  const all1h = aggregateMcpMetricsSeries({ rows, range: "1h", api: "all", nowMs });
  assert.equal(all1h.bucketMinutes, 1);
  assert.equal(all1h.series.length, 60);
  const pointA = all1h.series.find((p) => p.bucketStartedAt === new Date(minA).toISOString());
  assert.deepEqual(pointA, {
    bucketStartedAt: new Date(minA).toISOString(),
    peakConcurrent: 7, // 2 (solve_schedule) + 5 (query_skills)
    requestCount: 36,
    rejectedCount: 1,
    errorCount: 1,
  });
  assert.equal(all1h.summary.maxPeakConcurrent, 7);
  assert.equal(all1h.summary.totalRequests, 39);
  assert.equal(all1h.summary.totalRejected, 3);
  assert.equal(all1h.summary.totalErrors, 1);

  // Single API in 24h mode -> 24 hourly buckets, peak = max(2, 1) = 2, requests = 4+2+3 = 9.
  const solve24h = aggregateMcpMetricsSeries({ rows, range: "24h", api: "solve_schedule", nowMs });
  assert.equal(solve24h.bucketMinutes, 60);
  assert.equal(solve24h.series.length, 24);
  const lastBucket = solve24h.series[solve24h.series.length - 1]!;
  assert.equal(lastBucket.peakConcurrent, 2);
  assert.equal(lastBucket.requestCount, 9);
  assert.equal(lastBucket.rejectedCount, 3);
  assert.equal(lastBucket.errorCount, 1);

  assert.equal(aggregateMcpMetricsSeries({ rows: [], range: "7d", api: "all", nowMs }).series.length, 28);
  assert.equal(aggregateMcpMetricsSeries({ rows: [], range: "30d", api: "all", nowMs }).series.length, 30);
});

test("parseMcpMetricRange and parseMcpMetricApiFilter reject unknown query values safely", () => {
  assert.equal(parseMcpMetricRange("1h"), "1h");
  assert.equal(parseMcpMetricRange("7d"), "7d");
  assert.equal(parseMcpMetricRange("invalid"), "24h");
  assert.equal(parseMcpMetricRange(null), "24h");

  assert.equal(parseMcpMetricApiFilter("solve_schedule"), "solve_schedule");
  assert.equal(parseMcpMetricApiFilter("endpoint:account"), "endpoint:account");
  assert.equal(parseMcpMetricApiFilter("unknown_tool"), "all");
  assert.equal(parseMcpMetricApiFilter(null), "all");
});
