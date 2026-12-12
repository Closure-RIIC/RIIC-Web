import assert from "node:assert/strict";
import test from "node:test";
import type { MoodSimulateResponse, MoodTimelineEvent } from "@riic/contracts/solver-http";
import { validateAndProjectMoodSimulateToV2 } from "./mood-v2-adapter.ts";

const ledger = {
  consume: 12,
  recover: 0,
  net: -12,
  items: [{
    rule_id: "rule", side: "consume" as const, label: "work", delta: 12, scope: "room",
    owner: "Owner", applied: true, private_trace: "hidden",
  }],
};

function event(time: number, seq: number, kind: MoodTimelineEvent["kind"], before: number): MoodTimelineEvent {
  return {
    seq, time, cycle: 0, shift: 0, kind, operator: "Worker", room: "office", target: null,
    moods_before: { Worker: before }, moods_after: { Worker: 24 },
    rooms_before: { office: ["Worker"] }, rooms_after: { office: [], empty: [] },
    reason: "stderr api_key=example-value",
  };
}

function fixture(): MoodSimulateResponse {
  return {
    input_version: "demo",
    names: ["Idle", "Worker"],
    total_hours: 4,
    elapsed_ms: 2,
    breakpoints: [0, 1, 2, 3, 4],
    effective_dorm_locks: ["0:1:Worker"],
    warnings: ["Bearer example-value"],
    events: [event(4, 4, "entry", 12), event(3, 3, "entry", 0), event(3, 1, "skipped", 15)],
    points: [
      { time: 0, moods: { Worker: 24 }, rates: { Worker: ledger } },
      { time: 1, moods: { Worker: 12 }, rates: { Worker: ledger } },
      { time: 2, moods: { Worker: 0 }, rates: {} },
      { time: 3, moods: { Worker: 24 }, rates: { Worker: ledger, Extra: ledger } },
      { time: 4, moods: { Worker: 12 }, rates: { Worker: ledger } },
      { time: 4, moods: { Worker: 24 }, rates: {} },
    ],
    segments: [2, 0, 1, 3].map((start) => ({
      start, end: start + 1, rooms: { office: ["Worker"] }, cycle: 0, shift: Number(start >= 3),
      rates: { Worker: ledger },
    })),
    cycle_ends: [{ Worker: 24, Candidate: 21 }],
    idle_candidates: [{
      cycle: 0, shift: 1, operator: "Candidate", mood: 21, room: null,
      options: [{ room: "dorm", free: true, operators: [{ name: "Guest", mood: 20 }] }],
    }],
  };
}

test("v1 compacts linear pieces while preserving clamp, shift and event boundaries", () => {
  const result = validateAndProjectMoodSimulateToV2(fixture(), "demo");
  assert.deepEqual(result.operators, ["Idle", "Worker", "Owner", "Extra", "Candidate", "Guest"]);
  assert.deepEqual(result.rooms, ["office", "empty", "dorm"]);
  assert.deepEqual(result.rate_ledgers, [
    { c: 0, r: 0, n: 0, items: [] },
    { c: 12, r: 0, n: -12, items: [{
      rule_id: "rule", side: "consume", label: "work", delta: 12, scope: "room", owner: 2, applied: true,
    }] },
  ]);
  assert.deepEqual(result.tracks, [
    { op: 1, pieces: [[0, 2, 24, 0, 1], [2, 3, 0, 0, 1], [3, 4, 24, 12, 1]], end_mood: 24,
      point_rate_overrides: [[2, 0], [4, 0]] },
    { op: 3, pieces: [[0, 4, 24, 24, 0]], point_rate_overrides: [[3, 1]] },
  ]);
  assert.deepEqual(result.room_segments, [
    { start: 0, end: 3, cycle: 0, shift: 0, rooms: [[0, [1]]] },
    { start: 3, end: 4, cycle: 0, shift: 1, rooms: [[0, [1]]] },
  ]);
  assert.deepEqual(result.events.map(({ seq, time, op, room, target }) => [seq, time, op, room, target]), [
    [1, 3, 1, 0, null], [3, 3, 1, 0, null], [4, 4, 1, 0, null],
  ]);
  assert.deepEqual(result.cycle_ends, [[[4, 21]]]);
  assert.deepEqual(result.idle_candidates[0]?.options, [{ room: 2, free: true, ops: [[5, 20]] }]);
  assert.doesNotMatch(JSON.stringify(result), /example-value|stderr|private_trace/);
});

test("v1 rejects invalid snapshots and event enums even when the data would be discarded", () => {
  const raw = fixture();
  assert.throws(() => validateAndProjectMoodSimulateToV2(raw, "different"), /input_version/);
  assert.throws(() => validateAndProjectMoodSimulateToV2({
    ...raw, events: [{ ...raw.events[0], kind: "unexpected" }],
  }), /event/);
  assert.throws(() => validateAndProjectMoodSimulateToV2({
    ...raw, events: [{ ...raw.events[0], moods_after: { Worker: Infinity } }],
  }), /mood/);
  assert.throws(() => validateAndProjectMoodSimulateToV2({
    ...raw, segments: [{ ...raw.segments[0], rates: { Bad: null } }],
  }), /rate ledger/);
});

test("v1 preserves interior clamp points and jumps within a single room segment", () => {
  const raw = fixture();
  const result = validateAndProjectMoodSimulateToV2({
    ...raw,
    total_hours: 48,
    breakpoints: [0, 24, 36, 48],
    events: [event(36, 1, "entry", 0)],
    points: [[0, 24], [0.25, 23.75], [0.5, 23.5], [24, 0], [30, 0], [36, 24], [48, 24]]
      .map(([time, mood]) => ({ time, moods: { Worker: mood }, rates: {} })),
    segments: [{ ...raw.segments[0], start: 0, end: 48, rates: {} }],
  });

  assert.deepEqual(result.tracks, [{ op: 1, pieces: [[0, 24, 24, 0, 0], [24, 36, 0, 0, 0], [36, 48, 24, 24, 0]] }]);
});

test("v1 compares final mood with full mood after a gap", () => {
  const raw = fixture();
  const result = validateAndProjectMoodSimulateToV2({
    ...raw,
    events: [],
    points: [
      { time: 0, moods: { Idle: 24, Worker: 24 }, rates: {} },
      { time: 1, moods: { Idle: 12, Worker: 12 }, rates: {} },
      { time: 4, moods: { Idle: 24, Worker: 12 }, rates: {} },
    ],
    segments: [{ ...raw.segments[1], rates: {} }],
  });

  assert.deepEqual(result.tracks, [
    { op: 0, pieces: [[0, 1, 24, 12, 0]] },
    { op: 1, pieces: [[0, 1, 24, 12, 0]], end_mood: 12 },
  ]);
});

test("v2 reprojects public fields and rejects bad references, numbers and tuple forms", () => {
  const compact = validateAndProjectMoodSimulateToV2(fixture());
  const projected = validateAndProjectMoodSimulateToV2({
    ...compact,
    stderr: "hidden",
    tracks: [
      { ...compact.tracks[0], stderr: "hidden" },
      compact.tracks[1],
    ],
    events: [{ ...compact.events[0], room: null, reason: "stderr Bearer example-value", private_trace: "hidden" }],
  }, "demo");
  assert.deepEqual(projected.tracks, compact.tracks);
  assert.equal(projected.events[0]?.room, null);
  assert.doesNotMatch(JSON.stringify(projected), /example-value|stderr|private_trace/);

  const track = compact.tracks[0]!;
  const item = compact.rate_ledgers[1]!.items[0]!;
  const invalid = [
    { input_version: " " },
    { elapsed_ms: -1 },
    { warnings: [42] },
    { tracks: [{ ...track, op: -1 }] },
    { tracks: [{ ...track, pieces: [[1, 1, 24, 24, 0]] }] },
    { tracks: [{ ...track, pieces: [[0, 1, 24, 24, 0, 1]] }] },
    { tracks: [{ ...track, pieces: [[0, 1, Infinity, 24, 0]] }] },
    { tracks: [{ ...track, end_mood: NaN }] },
    { tracks: [{ ...track, point_rate_overrides: [[0, 99]] }] },
    { room_segments: [{ ...compact.room_segments[0], rooms: [[99, []]] }] },
    { events: [{ ...compact.events[0], kind: "unknown" }] },
    { events: [{ ...compact.events[0], op: 99 }] },
    { events: [{ ...compact.events[0], room: -1 }] },
    { rate_ledgers: [{ ...compact.rate_ledgers[1], items: [{ ...item, owner: 99 }] }] },
    { cycle_ends: [[[99, 22]]] },
    { idle_candidates: [{ ...compact.idle_candidates[0], options: [{ room: 0, free: 1, ops: [] }] }] },
  ];
  for (const override of invalid) {
    assert.throws(() => validateAndProjectMoodSimulateToV2({ ...compact, ...override }), Error, JSON.stringify(override));
  }
});

test("v2 rejects out-of-order or overlapping intervals, duplicate track ids, and empty ledgers", () => {
  const compact = validateAndProjectMoodSimulateToV2(fixture());
  const track = compact.tracks[0]!;
  const [firstRoom, secondRoom] = compact.room_segments;
  const cases = [
    [{ tracks: [{ ...track, pieces: [[2, 3, 0, 0, 1], [0, 2, 24, 0, 1]] }] }, /track piece order/],
    [{ tracks: [{ ...track, pieces: [[0, 2, 24, 0, 1], [1, 3, 12, 0, 1]] }] }, /track piece order/],
    [{ tracks: [{ ...track, point_rate_overrides: [[3, 0], [2, 0]] }] }, /rate override order/],
    [{ tracks: [{ ...track, point_rate_overrides: [[2, 0], [2, 1]] }] }, /rate override order/],
    [{ room_segments: [secondRoom, firstRoom] }, /room segment order/],
    [{ room_segments: [firstRoom, { ...secondRoom, start: 2 }] }, /room segment order/],
    [{ tracks: [track, { ...track, pieces: [] }] }, /duplicate track op/],
    [{ tracks: [], rate_ledgers: [] }, /rate_ledgers/],
  ] as const;

  for (const [override, expected] of cases) {
    assert.throws(() => validateAndProjectMoodSimulateToV2({ ...compact, ...override }), expected, JSON.stringify(override));
  }
});

test("v2 normalizes nullable Rust rate item and track fields to absent fields", () => {
  const compact = validateAndProjectMoodSimulateToV2(fixture());
  const { op, pieces } = compact.tracks[0]!;
  const [zeroRate, workerRate] = compact.rate_ledgers;
  const result = validateAndProjectMoodSimulateToV2({
    ...compact,
    tracks: [{ op, pieces, end_mood: null, point_rate_overrides: null }],
    rate_ledgers: [zeroRate, { ...workerRate, items: workerRate!.items.map(item => ({ ...item, owner: null, skill: null })) }],
  });

  assert.deepEqual(result.tracks, [{ op, pieces }]);
  assert.deepEqual(result.rate_ledgers[1]?.items, [{
    rule_id: "rule", side: "consume", label: "work", delta: 12, scope: "room", applied: true,
  }]);
});
