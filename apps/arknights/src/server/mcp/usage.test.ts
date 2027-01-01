import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateApiUsageRows,
  API_USAGE_OTHER_KEY,
  parseApiUsageRange,
  resolveShanghaiDayWindow,
} from "./usage.ts";

test("parseApiUsageRange accepts supported presets and falls back safely", () => {
  assert.equal(parseApiUsageRange("today"), "today");
  assert.equal(parseApiUsageRange("yesterday"), "yesterday");
  assert.equal(parseApiUsageRange("7d"), "7d");
  assert.equal(parseApiUsageRange("30d"), "30d");
  assert.equal(parseApiUsageRange("this_month"), "this_month");
  assert.equal(parseApiUsageRange("last_month"), "last_month");
  assert.equal(parseApiUsageRange("custom"), "custom");
  assert.equal(parseApiUsageRange("bogus"), "30d");
  assert.equal(parseApiUsageRange(null, "7d"), "7d");
});

test("resolveShanghaiDayWindow computes GMT+8 calendar boundaries and hourly/custom buckets accurately", () => {
  // 2027-01-01 01:30 GMT+8 == 2026-12-31 17:30 UTC
  const now = new Date("2026-12-31T17:30:00.000Z");

  const today = resolveShanghaiDayWindow("today", now);
  assert.equal(today.granularity, "hour");
  assert.equal(today.startDate, "2027-01-01");
  assert.equal(today.endDate, "2027-01-01");
  assert.equal(today.days.length, 24);
  assert.equal(today.days[0], "2027-01-01 00:00");
  assert.equal(today.days[23], "2027-01-01 23:00");
  assert.equal(today.from.toISOString(), "2026-12-31T16:00:00.000Z");
  assert.equal(today.to.toISOString(), "2027-01-01T16:00:00.000Z");

  const yesterday = resolveShanghaiDayWindow("yesterday", now);
  assert.equal(yesterday.granularity, "hour");
  assert.equal(yesterday.startDate, "2026-12-31");
  assert.equal(yesterday.endDate, "2026-12-31");
  assert.equal(yesterday.days.length, 24);
  assert.equal(yesterday.days[0], "2026-12-31 00:00");

  const week = resolveShanghaiDayWindow("7d", now);
  assert.equal(week.granularity, "day");
  assert.equal(week.days.length, 7);
  assert.equal(week.days[0], "2026-12-26");
  assert.equal(week.days[6], "2027-01-01");
  assert.equal(week.from.toISOString(), "2026-12-25T16:00:00.000Z");
  assert.equal(week.to.toISOString(), "2027-01-01T16:00:00.000Z");

  const thisMonth = resolveShanghaiDayWindow("this_month", now);
  assert.equal(thisMonth.granularity, "day");
  assert.equal(thisMonth.days.length, 31);
  assert.equal(thisMonth.days[0], "2027-01-01");
  assert.equal(thisMonth.days[30], "2027-01-31");

  const lastMonth = resolveShanghaiDayWindow("last_month", now);
  assert.equal(lastMonth.granularity, "day");
  assert.equal(lastMonth.days.length, 31);
  assert.equal(lastMonth.days[0], "2026-12-01");
  assert.equal(lastMonth.days[30], "2026-12-31");

  const customMulti = resolveShanghaiDayWindow("custom", now, { startDate: "2026-12-10", endDate: "2026-12-12" });
  assert.equal(customMulti.granularity, "day");
  assert.deepEqual(customMulti.days, ["2026-12-10", "2026-12-11", "2026-12-12"]);

  const customSingle = resolveShanghaiDayWindow("custom", now, { startDate: "2026-12-15", endDate: "2026-12-15" });
  assert.equal(customSingle.granularity, "hour");
  assert.equal(customSingle.days.length, 24);
  assert.equal(customSingle.days[9], "2026-12-15 09:00");

  assert.throws(() => resolveShanghaiDayWindow("custom", now, { startDate: "2026-12-20", endDate: "2026-12-10" }));
  assert.throws(() => resolveShanghaiDayWindow("custom", now, { startDate: "2026-02-30", endDate: "2026-03-01" }));
  assert.throws(() => resolveShanghaiDayWindow("custom", now, { startDate: "2025-01-01", endDate: "2026-12-31" }));
});

test("aggregateApiUsageRows builds zero-filled stacked daily series by tool and key and collapses tail into __other__", () => {
  const days = ["2027-01-01", "2027-01-02", "2027-01-03"];
  const result = aggregateApiUsageRows({
    days,
    maxSeries: 2,
    rows: [
      {
        day: "2027-01-01",
        toolName: "solve_schedule",
        apiKeyId: "k1",
        apiKeyName: "Claude",
        apiKeyPrefix: "riic_api_aaaa1111",
        keyDeleted: false,
        calls: 2,
        paidCalls: 2,
        freeCalls: 0,
        points: 2,
      },
      {
        day: "2027-01-01",
        toolName: "calculate_recruitment",
        apiKeyId: "k2",
        apiKeyName: "Cursor",
        apiKeyPrefix: "riic_api_bbbb2222",
        keyDeleted: false,
        calls: 3,
        paidCalls: 3,
        freeCalls: 0,
        points: 0.3,
      },
      {
        day: "2027-01-03",
        toolName: "query_skills",
        apiKeyId: "k3",
        apiKeyName: "Old Script",
        apiKeyPrefix: "riic_api_cccc3333",
        keyDeleted: true,
        calls: 5,
        paidCalls: 0,
        freeCalls: 5,
        points: 0,
      },
    ],
  });

  assert.deepEqual(result.summary, {
    totalPoints: 2.3,
    totalCalls: 10,
    paidCalls: 5,
    freeCalls: 5,
  });

  // Top 2 tools + __other__
  assert.deepEqual(
    result.dailyByTool.series.map((s) => s.id),
    ["solve_schedule", "calculate_recruitment", API_USAGE_OTHER_KEY],
  );
  assert.equal(result.dailyByTool.points.length, 3);
  assert.equal(result.dailyByTool.points[0].total, 2.3);
  assert.equal(result.dailyByTool.points[0].solve_schedule, 2);
  assert.equal(result.dailyByTool.points[0].calculate_recruitment, 0.3);
  assert.equal(result.dailyByTool.points[1].total, 0);
  assert.equal(result.dailyByTool.calls[2][API_USAGE_OTHER_KEY], 5);

  // Key breakdown retains deleted flag and prefix
  assert.equal(result.byKey.length, 3);
  assert.equal(result.byKey[0].name, "Claude");
  assert.equal(result.byKey[2].deleted, true);
  assert.deepEqual(
    result.dailyByKey.series.map((s) => s.id),
    ["k1", "k2", API_USAGE_OTHER_KEY],
  );
});
