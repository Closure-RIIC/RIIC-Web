import {
  MOOD_SIMULATE_V2_SCHEMA_VERSION,
  isMoodSimulateV2Envelope,
  type MoodOperatorTrackV2,
  type MoodRateItemV2,
  type MoodRateLedgerV2,
  type MoodRoomSegmentV2,
  type MoodSimulateV2Response,
  type MoodTimelineEventV2,
  type MoodTrackPieceV2,
} from "@riic/arknights-domain/mood-v2-contract";
import type { MoodEventKind } from "@riic/contracts/solver-http";
import { safeDuration, sanitizePublicMessageText } from "./public-plan.ts";

const FULL_MOOD = 24;
const EVENT_KINDS: ReadonlySet<string> = new Set<MoodEventKind>([
  "entry", "idle", "skipped", "shift_change", "mood_zero", "mood_full",
]);

function invalid(field: string): never {
  throw new Error(`Mood simulate response ${field} is invalid.`);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(field);
  return value as Record<string, unknown>;
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) invalid(field);
  return value;
}

function tuple(value: unknown, size: number, field: string): unknown[] {
  if (!Array.isArray(value) || value.length !== size) invalid(field);
  return value;
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string") invalid(field);
  return value;
}

function number(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(field);
  return value;
}

function integer(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) invalid(field);
  return value;
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") invalid(field);
  return value;
}

function index(value: unknown, length: number, field: string): number {
  const id = integer(value, field);
  if (id < 0 || id >= length) invalid(field);
  return id;
}

function optionalString(value: unknown, field: string): string | null | undefined {
  return value == null ? value : string(value, field);
}

function strings(value: unknown, field: string): string[] {
  return Array.from(list(value, field), (item) => string(item, field));
}

function metadata(raw: Record<string, unknown>, expectedInputVersion?: string) {
  const inputVersion = string(raw.input_version, "input_version");
  if (!inputVersion.trim() || (expectedInputVersion !== undefined && inputVersion !== expectedInputVersion)) {
    invalid("input_version");
  }
  const totalHours = number(raw.total_hours, "total_hours");
  const elapsedMs = number(raw.elapsed_ms, "elapsed_ms");
  if (totalHours < 0 || elapsedMs < 0) invalid("duration");
  return {
    schema_version: MOOD_SIMULATE_V2_SCHEMA_VERSION,
    input_version: inputVersion,
    total_hours: totalHours,
    effective_dorm_locks: strings(raw.effective_dorm_locks, "effective_dorm_locks"),
    warnings: Array.from(list(raw.warnings, "warnings"), (item) => sanitizePublicMessageText(string(item, "warning"))),
    elapsed_ms: safeDuration(elapsedMs),
  };
}

function rateItem(raw: Record<string, unknown>, owner?: number, skill?: string | null): MoodRateItemV2 {
  const field = "rate item";
  const side = raw.side;
  if (side !== "consume" && side !== "recover") invalid(field);
  return {
    rule_id: string(raw.rule_id, field),
    side,
    label: string(raw.label, field),
    delta: number(raw.delta, field),
    scope: string(raw.scope, field),
    ...(owner !== undefined ? { owner } : {}),
    ...(skill != null ? { skill } : {}),
    applied: boolean(raw.applied, field),
  };
}

function eventFields(raw: Record<string, unknown>) {
  const field = "event";
  const kind = string(raw.kind, field);
  if (!EVENT_KINDS.has(kind)) invalid(field);
  const target = optionalString(raw.target, field);
  const reason = optionalString(raw.reason, field);
  return {
    seq: integer(raw.seq, field),
    time: number(raw.time, field),
    cycle: integer(raw.cycle, field),
    shift: integer(raw.shift, field),
    kind: kind as MoodEventKind,
    ...(target !== undefined ? { target } : {}),
    ...(reason !== undefined ? { reason: reason === null ? null : sanitizePublicMessageText(reason) } : {}),
  };
}

function projectV2(raw: Record<string, unknown>, expectedInputVersion?: string): MoodSimulateV2Response {
  const common = metadata(raw, expectedInputVersion);
  const operators = strings(raw.operators, "operators");
  const rooms = strings(raw.rooms, "rooms");
  const opId = (value: unknown) => index(value, operators.length, "operator index");
  const roomId = (value: unknown) => index(value, rooms.length, "room index");
  const optionalRoomId = (value: unknown) => value == null ? value : roomId(value);

  const rateLedgers = Array.from(list(raw.rate_ledgers, "rate_ledgers"), (value): MoodRateLedgerV2 => {
    const ledger = record(value, "rate ledger");
    return {
      c: number(ledger.c, "rate ledger"),
      r: number(ledger.r, "rate ledger"),
      n: number(ledger.n, "rate ledger"),
      items: Array.from(list(ledger.items, "ledger items"), (value) => {
        const item = record(value, "rate item");
        return rateItem(
          item,
          item.owner == null ? undefined : opId(item.owner),
          item.skill == null ? undefined : string(item.skill, "rate item skill"),
        );
      }),
    };
  });
  if (rateLedgers.length === 0) invalid("rate_ledgers");
  const ledgerId = (value: unknown) => index(value, rateLedgers.length, "ledger index");

  const seenOps = new Set<number>();
  const tracks = Array.from(list(raw.tracks, "tracks"), (value): MoodOperatorTrackV2 => {
    const track = record(value, "track");
    const op = opId(track.op);
    if (seenOps.has(op)) invalid("duplicate track op");
    seenOps.add(op);
    let previousEnd = -Infinity;
    const pieces = Array.from(list(track.pieces, "track pieces"), (value): MoodTrackPieceV2 => {
      const [t0, t1, m0, m1, ledger] = tuple(value, 5, "track piece");
      const start = number(t0, "track piece");
      const end = number(t1, "track piece");
      if (end <= start) invalid("track piece interval");
      if (start < previousEnd) invalid("track piece order");
      previousEnd = end;
      return [start, end, number(m0, "track piece"), number(m1, "track piece"), ledgerId(ledger)];
    });
    let previousOverrideTime = -Infinity;
    return {
      op,
      pieces,
      ...(track.end_mood != null ? { end_mood: number(track.end_mood, "end_mood") } : {}),
      ...(track.point_rate_overrides != null ? {
        point_rate_overrides: Array.from(list(track.point_rate_overrides, "rate overrides"), (value): [number, number] => {
          const [rawTime, ledger] = tuple(value, 2, "rate override");
          const time = number(rawTime, "rate override");
          if (time <= previousOverrideTime) invalid("rate override order");
          previousOverrideTime = time;
          return [time, ledgerId(ledger)];
        }),
      } : {}),
    };
  });

  let previousRoomEnd = -Infinity;
  const roomSegments = Array.from(list(raw.room_segments, "room_segments"), (value): MoodRoomSegmentV2 => {
    const segment = record(value, "room segment");
    const start = number(segment.start, "room segment");
    const end = number(segment.end, "room segment");
    if (end <= start) invalid("room segment interval");
    if (start < previousRoomEnd) invalid("room segment order");
    previousRoomEnd = end;
    return {
      start,
      end,
      cycle: integer(segment.cycle, "room segment"),
      shift: integer(segment.shift, "room segment"),
      rooms: Array.from(list(segment.rooms, "room assignments"), (value): [number, number[]] => {
        const [room, ops] = tuple(value, 2, "room assignment");
        return [roomId(room), Array.from(list(ops, "room operators"), opId)];
      }),
    };
  });
  const events = Array.from(list(raw.events, "events"), (value): MoodTimelineEventV2 => {
    const event = record(value, "event");
    const room = optionalRoomId(event.room);
    return {
      ...eventFields(event),
      op: event.op === null ? null : opId(event.op),
      ...(room !== undefined ? { room } : {}),
    };
  });

  function moodPairs(value: unknown): [number, number][] {
    return Array.from(list(value, "operator moods"), (pair) => {
      const [op, mood] = tuple(pair, 2, "operator mood");
      return [opId(op), number(mood, "operator mood")];
    });
  }

  return {
    ...common,
    operators,
    rooms,
    rate_ledgers: rateLedgers,
    tracks,
    room_segments: roomSegments,
    events,
    cycle_ends: Array.from(list(raw.cycle_ends, "cycle_ends"), moodPairs),
    idle_candidates: Array.from(list(raw.idle_candidates, "idle_candidates"), (value) => {
      const candidate = record(value, "idle candidate");
      const room = optionalRoomId(candidate.room);
      return {
        cycle: integer(candidate.cycle, "idle candidate"),
        shift: integer(candidate.shift, "idle candidate"),
        op: opId(candidate.op),
        mood: number(candidate.mood, "idle candidate"),
        ...(room !== undefined ? { room } : {}),
        options: Array.from(list(candidate.options, "idle candidate options"), (value) => {
          const option = record(value, "idle candidate option");
          return { room: roomId(option.room), free: boolean(option.free, "idle option"), ops: moodPairs(option.ops) };
        }),
      };
    }),
  };
}

type PointGroup = {
  first: Record<string, unknown>;
  last: Record<string, unknown>;
  lastRates: Map<number, number>;
  hasLeftLimit: boolean;
};

function moodAt(snapshot: Record<string, unknown> | undefined, name: string): number {
  return snapshot && Object.hasOwn(snapshot, name) ? (snapshot[name] as number) : FULL_MOOD;
}

function sameRooms(left: MoodRoomSegmentV2["rooms"], right: MoodRoomSegmentV2["rooms"]): boolean {
  return left.length === right.length && left.every(([room, ops], i) => {
    const other = right[i];
    return other?.[0] === room && ops.length === other[1].length && ops.every((op, j) => op === other[1][j]);
  });
}

function appendPiece(pieces: MoodTrackPieceV2[], piece: MoodTrackPieceV2): void {
  const previous = pieces.at(-1);
  const [start, end, m0, m1, ledger] = piece;
  if (previous) {
    const [t0, t1, pm0, pm1, previousLedger] = previous;
    if (
      t1 === start && pm1 === m0 && previousLedger === ledger
      && (pm0 === pm1) === (m0 === m1)
      && Math.abs(m0 - (pm0 + (m1 - pm0) * (start - t0) / (end - t0))) <= 1e-9
    ) {
      previous[1] = end;
      previous[3] = m1;
      return;
    }
  }
  pieces.push(piece);
}

export function compactMoodSimulateV1ToV2(raw: unknown, expectedInputVersion?: string): MoodSimulateV2Response {
  const source = record(raw, "envelope");
  const common = metadata(source, expectedInputVersion);
  const operators = strings(source.names, "names");
  const opIndexMap = new Map<string, number>();
  operators.forEach((name, i) => { if (!opIndexMap.has(name)) opIndexMap.set(name, i); });
  const rooms: string[] = [];
  const roomIndexMap = new Map<string, number>();

  function internName(name: string, names: string[], indices: Map<string, number>): number {
    const existing = indices.get(name);
    if (existing !== undefined) return existing;
    const id = names.length;
    names.push(name);
    indices.set(name, id);
    return id;
  }

  const opId = (name: string) => internName(name, operators, opIndexMap);
  const roomId = (name: string) => internName(name, rooms, roomIndexMap);
  const rateLedgers: MoodRateLedgerV2[] = [{ c: 0, r: 0, n: 0, items: [] }];
  const ledgerIds = new Map<string, number>();
  const activeOps = new Set<number>();

  function internLedger(value: unknown): number {
    const ledger = record(value, "rate ledger");
    const c = number(ledger.consume, "rate ledger");
    const r = number(ledger.recover, "rate ledger");
    const n = number(ledger.net, "rate ledger");
    const rawItems = list(ledger.items, "ledger items");
    if (c === 0 && r === 0 && n === 0 && rawItems.length === 0) return 0;
    const items = Array.from(rawItems, (value) => {
      const item = record(value, "rate item");
      const owner = optionalString(item.owner, "rate item owner");
      return rateItem(item, owner == null ? undefined : opId(owner), optionalString(item.skill, "rate item skill"));
    });
    const projected = { c, r, n, items };
    const key = JSON.stringify(projected);
    const existing = ledgerIds.get(key);
    if (existing !== undefined) return existing;
    const id = rateLedgers.length;
    rateLedgers.push(projected);
    ledgerIds.set(key, id);
    return id;
  }

  function readRates(value: unknown): Map<number, number> {
    const rawRates = record(value, "rates");
    const rates = new Map<number, number>();
    for (const name in rawRates) {
      if (!Object.hasOwn(rawRates, name)) continue;
      const ledger = internLedger(rawRates[name]);
      if (ledger === 0) continue;
      const op = opId(name);
      activeOps.add(op);
      rates.set(op, ledger);
    }
    return rates;
  }

  function readMoods(value: unknown, onMood?: (name: string, mood: number) => void): Record<string, unknown> {
    const moods = record(value, "moods");
    for (const name in moods) {
      if (Object.hasOwn(moods, name)) {
        const mood = number(moods[name], "mood");
        onMood?.(name, mood);
      }
    }
    return moods;
  }

  function readRooms(value: unknown, activate: boolean): MoodRoomSegmentV2["rooms"] {
    const rawRooms = record(value, "rooms");
    const assignments: MoodRoomSegmentV2["rooms"] = [];
    for (const name in rawRooms) {
      if (!Object.hasOwn(rawRooms, name)) continue;
      const room = roomId(name);
      const ops: number[] = [];
      for (const value of list(rawRooms[name], "room operators")) {
        const op = opId(string(value, "room operator"));
        if (activate) {
          activeOps.add(op);
          ops.push(op);
        }
      }
      if (ops.length) assignments.push([room, ops]);
    }
    return assignments.sort(([left], [right]) => left - right);
  }

  for (const breakpoint of list(source.breakpoints, "breakpoints")) number(breakpoint, "breakpoint");

  const points = new Map<number, PointGroup>();
  for (const value of list(source.points, "points")) {
    const point = record(value, "point");
    const time = number(point.time, "point time");
    const moods = readMoods(point.moods, (name, mood) => { if (mood !== FULL_MOOD) activeOps.add(opId(name)); });
    const lastRates = readRates(point.rates);
    const group = points.get(time);
    if (group) {
      group.last = moods;
      group.lastRates = lastRates;
      group.hasLeftLimit = true;
    } else {
      points.set(time, { first: moods, last: moods, lastRates, hasLeftLimit: false });
    }
  }

  const firstJumpByTime = new Map<number, { seq: number; before: Record<string, unknown> }>();
  const events = Array.from(list(source.events, "events"), (value): MoodTimelineEventV2 => {
    const event = record(value, "event");
    const fields = eventFields(event);
    const operator = string(event.operator, "event operator");
    const room = optionalString(event.room, "event room");
    const before = readMoods(event.moods_before, (name, mood) => {
      if (fields.kind !== "skipped" && mood !== FULL_MOOD) activeOps.add(opId(name));
    });
    readMoods(event.moods_after);
    readRooms(event.rooms_before, false);
    readRooms(event.rooms_after, false);
    const first = firstJumpByTime.get(fields.time);
    if (fields.kind !== "skipped" && (!first || fields.seq < first.seq)) {
      firstJumpByTime.set(fields.time, { seq: fields.seq, before });
    }
    return { ...fields, op: operator ? opId(operator) : null, ...(room !== undefined ? { room: room === null ? null : roomId(room) } : {}) };
  }).sort((a, b) => a.time - b.time || a.seq - b.seq);

  const segments = Array.from(list(source.segments, "segments"), (value) => {
    const segment = record(value, "segment");
    return {
      start: number(segment.start, "segment"),
      end: number(segment.end, "segment"),
      cycle: integer(segment.cycle, "segment"),
      shift: integer(segment.shift, "segment"),
      rooms: readRooms(segment.rooms, true),
      rates: readRates(segment.rates),
    };
  }).sort((a, b) => a.start - b.start);

  const roomSegments: MoodRoomSegmentV2[] = [];
  const tracks: MoodOperatorTrackV2[] = [...activeOps].sort((a, b) => a - b).map((op) => ({ op, pieces: [] }));
  const times = [...points.keys()].sort((a, b) => a - b);
  let pointCursor = 0;
  for (const { start, end, cycle, shift, rooms, rates } of segments) {
    if (end <= start) continue;
    const previous = roomSegments.at(-1);
    if (previous && previous.cycle === cycle && previous.shift === shift && previous.end === start && sameRooms(previous.rooms, rooms)) {
      previous.end = end;
    } else {
      roomSegments.push({ start, end, cycle, shift, rooms });
    }

    const knots = [start];
    while (pointCursor < times.length && times[pointCursor]! <= start) pointCursor++;
    while (pointCursor < times.length && times[pointCursor]! < end) knots.push(times[pointCursor++]!);
    knots.push(end);
    for (let i = 1; i < knots.length; i++) {
      const tA = knots[i - 1]!;
      const tB = knots[i]!;
      const startPoint = points.get(tA)?.last;
      const endGroup = points.get(tB);
      // When a single point represents the right limit, the first event supplies the left limit.
      const endPoint = endGroup && (endGroup.hasLeftLimit ? endGroup.first : firstJumpByTime.get(tB)?.before ?? endGroup.first);
      for (const { op, pieces } of tracks) {
        const name = operators[op]!;
        appendPiece(pieces, [tA, tB, moodAt(startPoint, name), moodAt(endPoint, name), rates.get(op) ?? 0]);
      }
    }
  }

  const finalPoint = points.get(common.total_hours)?.last;
  const activeTracks = tracks.filter((track) => {
    const { op, pieces } = track;
    const finalMood = moodAt(finalPoint, operators[op]!);
    const lastPiece = pieces.at(-1);
    const endBaseline = lastPiece && lastPiece[1] === common.total_hours ? lastPiece[3] : FULL_MOOD;
    if (finalPoint && Math.abs(finalMood - endBaseline) > 1e-12) track.end_mood = finalMood;

    let cursor = 0;
    for (const time of times) {
      while (cursor < pieces.length) {
        const end = pieces[cursor]![1];
        if (end > time || (end === time && time === common.total_hours)) break;
        cursor++;
      }
      const piece = pieces[cursor];
      const defaultLedger = piece && piece[0] <= time && (time < common.total_hours || piece[1] === time) ? piece[4] : 0;
      const pointLedger = points.get(time)?.lastRates.get(op) ?? 0;
      if (pointLedger !== defaultLedger) (track.point_rate_overrides ??= []).push([time, pointLedger]);
    }
    return track.end_mood !== undefined || track.point_rate_overrides !== undefined
      || pieces.some(([, , m0, m1, ledger]) => m0 !== FULL_MOOD || m1 !== FULL_MOOD || ledger !== 0);
  });

  const cycleEnds = Array.from(list(source.cycle_ends, "cycle_ends"), (value) => {
    const moods: [number, number][] = [];
    readMoods(value, (name, mood) => { if (mood !== FULL_MOOD) moods.push([opId(name), mood]); });
    return moods;
  });

  return {
    ...common,
    operators,
    rooms,
    rate_ledgers: rateLedgers,
    tracks: activeTracks,
    room_segments: roomSegments,
    events,
    cycle_ends: cycleEnds,
    idle_candidates: Array.from(list(source.idle_candidates, "idle_candidates"), (value) => {
      const candidate = record(value, "idle candidate");
      const room = optionalString(candidate.room, "idle candidate room");
      return {
        cycle: integer(candidate.cycle, "idle candidate"),
        shift: integer(candidate.shift, "idle candidate"),
        op: opId(string(candidate.operator, "idle candidate operator")),
        mood: number(candidate.mood, "idle candidate"),
        ...(room !== undefined ? { room: room === null ? null : roomId(room) } : {}),
        options: Array.from(list(candidate.options, "idle candidate options"), (value) => {
          const option = record(value, "idle candidate option");
          return {
            room: roomId(string(option.room, "idle candidate option")),
            free: boolean(option.free, "idle candidate option"),
            ops: Array.from(list(option.operators, "idle candidate option operators"), (value): [number, number] => {
              const op = record(value, "idle candidate option operator");
              return [opId(string(op.name, "idle candidate option operator")), number(op.mood, "idle candidate option operator")];
            }),
          };
        }),
      };
    }),
  };
}

export function validateAndProjectMoodSimulateToV2(raw: unknown, expectedInputVersion?: string): MoodSimulateV2Response {
  return isMoodSimulateV2Envelope(raw)
    ? projectV2(record(raw, "envelope"), expectedInputVersion)
    : compactMoodSimulateV1ToV2(raw, expectedInputVersion);
}
