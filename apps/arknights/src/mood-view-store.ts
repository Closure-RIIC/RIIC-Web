import { createContext, useCallback, useSyncExternalStore } from "react";
import { normalizeOperboxEntries } from "@riic/arknights-domain/operbox-normalization";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import type {
  MoodPointRateOverrideV2,
  MoodSimulateV2Response,
  MoodTrackPieceV2,
} from "@riic/arknights-domain/mood-v2-contract";
import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type MoodEventKind,
  type MoodFiammettaRuleInput,
  type MoodIdleRuleInput,
  type MoodSimulateRequest,
} from "@riic/contracts/solver-http";
import {
  buildScheduleExportShiftsInput,
  expandDormLocksForCycles,
  toContractDormSlotLocks,
  type ManualScheduleDraft,
} from "./manual-schedule.ts";
import { resolveFiammettaRule } from "./mood-simulation/settings.ts";
import type {
  IdleCandidate,
  MoodEvent,
  MoodRate,
  MoodSegment,
  MoodSettings,
} from "./mood-simulation/types.ts";

type MoodFrame = Readonly<Record<string, number>>;
const emptySubscribe = () => () => {};
const emptySelected = () => "";
export const MoodLayerActiveContext = createContext(true);

export class MoodVisibilityStore {
  private visible: boolean;
  private readonly listeners = new Set<() => void>();
  constructor(visible: boolean) { this.visible = visible; }
  isVisible = (): boolean => this.visible;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    for (const listener of this.listeners) listener();
  }
}
export const MoodLayerVisibilityContext = createContext<MoodVisibilityStore | null>(null);

export class MoodViewStore {
  private moods: MoodFrame = {};
  private selected = "";
  private readonly moodListeners = new Map<string, Set<() => void>>();
  private readonly selectedListeners = new Set<() => void>();
  private readonly onSelect: (name: string) => void;

  constructor(onSelect: (name: string) => void) {
    this.onSelect = onSelect;
  }

  getMood(name: string): number {
    return this.moods[name] ?? 24;
  }

  subscribeMood(name: string, listener: () => void): () => void {
    let listeners = this.moodListeners.get(name);
    if (!listeners) {
      listeners = new Set();
      this.moodListeners.set(name, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners!.delete(listener);
      if (listeners!.size === 0) this.moodListeners.delete(name);
    };
  }

  getSelected(): string {
    return this.selected;
  }

  subscribeSelected(listener: () => void): () => void {
    this.selectedListeners.add(listener);
    return () => { this.selectedListeners.delete(listener); };
  }

  select(name: string): void {
    this.setSelected(name);
    this.onSelect(name);
  }

  setSelected(name: string): void {
    if (this.selected === name) return;
    this.selected = name;
    for (const listener of this.selectedListeners) listener();
  }

  setFrame(moods: MoodFrame, selected: string): void {
    const changed = new Set<string>();
    for (const name of new Set([...Object.keys(this.moods), ...Object.keys(moods)])) {
      if (this.getMood(name) !== this.getNextMood(moods, name)) changed.add(name);
    }
    this.moods = moods;
    this.setSelected(selected);
    for (const name of changed) for (const listener of this.moodListeners.get(name) ?? []) listener();
  }

  private getNextMood(moods: MoodFrame, name: string): number {
    return moods[name] ?? 24;
  }
}

export function useMood(store: MoodViewStore | undefined, name: string): number {
  const subscribe = useCallback(
    (listener: () => void) => store ? store.subscribeMood(name, listener) : emptySubscribe(),
    [store, name],
  );
  const getSnapshot = useCallback(
    () => store ? store.getMood(name) : 24,
    [store, name],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => 24);
}

export function useMoodSelected(store: MoodViewStore | undefined): string {
  const subscribe = useCallback(
    (listener: () => void) => store ? store.subscribeSelected(listener) : emptySubscribe(),
    [store],
  );
  const getSnapshot = useCallback(
    () => store ? store.getSelected() : "",
    [store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, emptySelected);
}

export interface MoodDetailState { name: string; time: number; rate: MoodRate }

export class MoodPlaybackStore {
  private cursor = 0;
  private readonly listeners = new Set<() => void>();

  getCursor = (): number => this.cursor;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  setCursor(cursor: number): void {
    if (this.cursor === cursor) return;
    this.cursor = cursor;
    for (const listener of this.listeners) listener();
  }
}

export function useMoodCursor(store: MoodPlaybackStore): number {
  return useSyncExternalStore(store.subscribe, store.getCursor, () => 0);
}

export class MoodDetailStore {
  private value: MoodDetailState | null = null;
  private readonly listeners = new Set<() => void>();

  getSnapshot = (): MoodDetailState | null => this.value;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  set(value: MoodDetailState | null): void {
    this.value = value;
    for (const listener of this.listeners) listener();
  }
}

export function useMoodDetail(store: MoodDetailStore): MoodDetailState | null {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, () => null);
}

const ZERO_RATE: MoodRate = { consume: 0, recover: 0, net: 0, items: [] };

export type AdaptedMoodEvent = Omit<MoodEvent, "kind" | "reason"> & {
  kind: MoodEventKind;
  reason?: string;
};

export interface AdaptedMoodSimulation {
  inputVersion: string;
  revision: string;
  names: string[];
  nameToOpId: ReadonlyMap<string, number>;
  total: number;
  rateLedgers: readonly MoodRate[];
  tracks: readonly (readonly MoodTrackPieceV2[] | null)[];
  endMoods: readonly (number | undefined)[];
  pointRateOverrides: readonly (readonly MoodPointRateOverrideV2[] | null)[];
  activeOpIds: readonly number[];
  segments: MoodSegment[];
  events: AdaptedMoodEvent[];
  idleCandidates: IdleCandidate[];
  cycleEnds: Record<string, number>[];
  effectiveDormLocks: string[];
  warnings: string[];
  elapsedMs: number;
}

function sortByTimeIfNeeded<T extends readonly [number, ...number[]]>(entries: readonly T[]): readonly T[] {
  const outOfOrder = entries.some((entry, index) => {
    const previous = entries[index - 1];
    return previous !== undefined && entry[0] < previous[0];
  });
  return outOfOrder ? [...entries].sort((a, b) => a[0] - b[0]) : entries;
}

export function adaptMoodSimulateResponse(response: MoodSimulateV2Response): AdaptedMoodSimulation {
  const { operators: names, rooms } = response;
  const tracks = Array<readonly MoodTrackPieceV2[] | null>(names.length).fill(null);
  const endMoods = Array<number | undefined>(names.length).fill(undefined);
  const pointRateOverrides = Array<readonly MoodPointRateOverrideV2[] | null>(names.length).fill(null);
  for (const track of response.tracks) {
    tracks[track.op] = sortByTimeIfNeeded(track.pieces);
    endMoods[track.op] = track.end_mood ?? undefined;
    pointRateOverrides[track.op] = track.point_rate_overrides
      ? sortByTimeIfNeeded(track.point_rate_overrides)
      : null;
  }
  const nameAt = (op: number) => names[op] ?? "";
  const roomAt = (room: number) => rooms[room] ?? "";
  return {
    inputVersion: response.input_version,
    revision: response.input_version,
    names,
    nameToOpId: new Map(names.map((name, op) => [name, op])),
    total: response.total_hours,
    rateLedgers: response.rate_ledgers.map(({ c, r, n, items }) => ({
      consume: c, recover: r, net: n,
      items: items.map(item => ({
        side: item.side,
        label: item.label,
        value: item.delta,
        owner: item.owner != null ? response.operators[item.owner] : undefined,
        skill: item.skill,
        group: item.scope || item.rule_id,
        applied: item.applied,
      })),
    })),
    tracks,
    endMoods,
    pointRateOverrides,
    activeOpIds: names.flatMap((_, op) => (
      tracks[op]?.length || endMoods[op] !== undefined || pointRateOverrides[op]?.length ? [op] : []
    )),
    segments: response.room_segments.map(segment => ({
      ...segment,
      rooms: Object.fromEntries(segment.rooms.map(([room, ops]) => [roomAt(room), ops.map(nameAt)])),
    })).sort((a, b) => a.start - b.start),
    events: response.events.map(ev => ({
      time: ev.time,
      kind: ev.kind,
      operator: ev.op != null ? nameAt(ev.op) : "",
      target: ev.target ?? undefined,
      reason: ev.reason ?? undefined,
      room: ev.room != null ? roomAt(ev.room) : undefined,
    })),
    idleCandidates: response.idle_candidates.map(({ op, room, options, cycle, shift, mood }) => ({
      cycle, shift, mood,
      operator: nameAt(op),
      room: room != null ? roomAt(room) : null,
      options: options.map(option => ({
        room: roomAt(option.room),
        free: option.free,
        operators: option.ops.map(([id, value]) => ({ name: nameAt(id), mood: value })),
      })),
    })),
    cycleEnds: response.cycle_ends.map(end => Object.fromEntries(end.map(([op, mood]) => [nameAt(op), mood]))),
    effectiveDormLocks: response.effective_dorm_locks,
    warnings: response.warnings,
    elapsedMs: response.elapsed_ms,
  };
}

function clampTime(sim: AdaptedMoodSimulation, time: number): number {
  return Math.max(0, Math.min(sim.total, time));
}

function findPiece<T extends readonly [number, ...number[]]>(
  pieces: readonly T[],
  time: number,
  includeStart = true,
): T | undefined {
  let lo = 0;
  let hi = pieces.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const piece = pieces[mid];
    if (piece && (piece[0] < time || (includeStart && piece[0] === time))) lo = mid + 1;
    else hi = mid;
  }
  return pieces[lo - 1];
}

function interpolate([t0, t1, m0, m1]: MoodTrackPieceV2, time: number): number {
  if (time === t1) return m1;
  return m0 + (m1 - m0) * (time - t0) / (t1 - t0);
}

function moodAtOp(sim: AdaptedMoodSimulation, op: number, time: number): number {
  const pieces = sim.tracks[op];
  if (!pieces) return 24;
  const endMood = sim.endMoods[op];
  if (time === sim.total && endMood !== undefined) return endMood;
  const piece = findPiece(pieces, time);
  return piece && (time < piece[1] || piece[1] === sim.total) ? interpolate(piece, time) : 24;
}

export function moodAtBackend(sim: AdaptedMoodSimulation, name: string, time: number): number {
  const op = sim.nameToOpId.get(name);
  return op === undefined ? 24 : moodAtOp(sim, op, clampTime(sim, time));
}

export function activeMoodFrame(sim: AdaptedMoodSimulation, time: number): Record<string, number> {
  const t = clampTime(sim, time);
  return Object.fromEntries(sim.activeOpIds.map(op => [sim.names[op], moodAtOp(sim, op, t)]));
}

export function pointAtBackend(sim: AdaptedMoodSimulation, time: number): Record<string, number> {
  return { ...Object.fromEntries(sim.names.map(name => [name, 24])), ...activeMoodFrame(sim, time) };
}

export function detailAtBackend(sim: AdaptedMoodSimulation, time: number, name: string): MoodRate {
  const op = sim.nameToOpId.get(name);
  if (op === undefined) return ZERO_RATE;
  const t = clampTime(sim, time);
  const override = findPiece(sim.pointRateOverrides[op] ?? [], t);
  if (override?.[0] === t) return sim.rateLedgers[override[1]] ?? ZERO_RATE;
  const piece = findPiece(sim.tracks[op] ?? [], t);
  if (piece && (t < piece[1] || (t === sim.total && piece[1] === t))) {
    return sim.rateLedgers[piece[4]] ?? ZERO_RATE;
  }
  return ZERO_RATE;
}

export function segmentAtBackend(sim: AdaptedMoodSimulation, time: number): MoodSegment | null {
  if (!sim.segments.length) return null;
  const t = clampTime(sim, time);
  const direct = sim.segments.find(segment => segment.start <= t && t < segment.end);
  if (direct) return direct;
  const last = sim.segments.at(-1);
  if (last && t === sim.total && Math.abs(last.end - sim.total) <= 1e-9) {
    return last;
  }
  return null;
}

function trackFor(sim: AdaptedMoodSimulation, name: string): readonly MoodTrackPieceV2[] {
  return sim.tracks[sim.nameToOpId.get(name) ?? -1] ?? [];
}

export function chartSeriesFromV2(sim: AdaptedMoodSimulation, name: string): { time: number; mood: number }[] {
  const track = trackFor(sim, name);
  const endMood = moodAtBackend(sim, name, sim.total);
  if (!track.length && endMood === 24) return [{ time: 0, mood: 24 }, { time: sim.total, mood: 24 }];
  const knots: { time: number; mood: number }[] = [];
  const append = (time: number, mood: number) => {
    const prev = knots.at(-1);
    if (prev?.time !== time || prev.mood !== mood) knots.push({ time, mood });
  };
  let end = 0;
  if (track[0]?.[0] !== 0) append(0, 24);
  for (const [t0, t1, m0, m1] of track) {
    if (end < t0) {
      append(end, 24);
      append(t0, 24);
    }
    append(t0, m0);
    append(t1, m1);
    end = t1;
  }
  if (end < sim.total) {
    append(end, 24);
    append(sim.total, 24);
  }
  append(sim.total, endMood);

  const limit = 300;
  if (knots.length >= limit || knots.length < 2) return knots;
  const step = Math.max(0.25, sim.total / (limit - knots.length + 1));
  return knots.flatMap((point, i) => {
    const next = knots[i + 1];
    if (!next) return [point];
    const duration = next.time - point.time;
    const inserts = Math.max(0, Math.ceil(duration / step) - 1);
    return [point, ...Array.from({ length: inserts }, (_, j) => {
      const ratio = (j + 1) / (inserts + 1);
      return { time: point.time + duration * ratio, mood: point.mood + (next.mood - point.mood) * ratio };
    })];
  });
}

export function moodSummaryFromV2(sim: AdaptedMoodSimulation, name: string) {
  const red: [number, number][] = [];
  const track = trackFor(sim, name);
  const end = moodAtBackend(sim, name, sim.total);
  let min = Infinity, max = -Infinity, minTime = 0, maxTime = 0;
  const observe = (time: number, mood: number) => {
    if (mood < min) { min = mood; minTime = time; }
    if (mood > max) { max = mood; maxTime = time; }
  };
  let previousEnd = 0;
  for (const [t0, t1, m0, m1] of track) {
    if (previousEnd < t0) observe(previousEnd, 24);
    observe(t0, m0);
    observe(t1, m1);
    if (m0 === 0 && m1 === 0 && t1 > t0) {
      const previous = red.at(-1);
      if (previous?.[1] === t0) previous[1] = t1;
      else red.push([t0, t1]);
    }
    previousEnd = t1;
  }
  if (previousEnd < sim.total) observe(previousEnd, 24);
  observe(sim.total, end);
  return { min, max, minTime, maxTime, red, end };
}

export function shiftMoodSummariesFromV2(sim: AdaptedMoodSimulation, name: string) {
  const track = trackFor(sim, name);
  const groups = new Map<string, MoodSegment & { min: number; drain: number; duration: number }>();
  let firstPiece = 0;
  for (const segment of sim.segments) {
    const { start, end, cycle, shift } = segment;
    const key = `${cycle}:${shift}`;
    const group = groups.get(key) ?? { ...segment, min: 24, drain: 0, duration: 0 };
    group.end = Math.max(group.end, end);
    group.duration += end - start;
    group.min = Math.min(group.min, moodAtBackend(sim, name, start));
    while ((track[firstPiece]?.[1] ?? Infinity) <= start) firstPiece++;
    for (let i = firstPiece; i < track.length; i++) {
      const piece = track[i];
      if (!piece || piece[0] >= end) break;
      const a = Math.max(start, piece[0]);
      const b = Math.min(end, piece[1]);
      if (b <= a) continue;
      const ma = interpolate(piece, a);
      const mb = interpolate(piece, b);
      group.drain += ma - mb;
      group.min = Math.min(group.min, ma, mb);
    }
    groups.set(key, group);
  }
  return Array.from(groups.values(), ({ drain, duration, ...group }) => ({
    ...group, meanNet: duration > 0 ? drain / duration : 0,
  }));
}

export function isCycleStableFromV2(sim: AdaptedMoodSimulation): boolean {
  const current = sim.cycleEnds.at(-1);
  const previous = sim.cycleEnds.at(-2);
  if (!current || !previous) return false;
  const names = new Set([...Object.keys(current), ...Object.keys(previous)]);
  return [...names].every(name => Math.abs((current[name] ?? 24) - (previous[name] ?? 24)) < 1e-9);
}

export function findBottleneckFromV2(sim: AdaptedMoodSimulation): { time: number; operators: string[] } | null {
  let time = Infinity;
  for (const op of sim.activeOpIds) {
    for (const [t0, t1, m0, m1] of sim.tracks[op] ?? []) {
      if (t0 >= time) break;
      if (Math.abs(m0) <= 1e-9) time = t0;
      else if (Math.abs(m1) <= 1e-9) time = Math.min(time, t1);
    }
    const endMood = sim.endMoods[op];
    if (endMood !== undefined && Math.abs(endMood) <= 1e-9) time = Math.min(time, sim.total);
  }
  if (!Number.isFinite(time)) return null;
  const operators: string[] = [];
  const seen = new Set<string>();
  for (const op of sim.activeOpIds) {
    const name = sim.names[op];
    if (name === undefined || seen.has(name)) continue;
    const piece = findPiece(sim.tracks[op] ?? [], time, false);
    const zeroLeft = Boolean(piece && time <= piece[1] && Math.abs(interpolate(piece, time)) <= 1e-9);
    const zeroRight = Math.abs(moodAtOp(sim, op, time)) <= 1e-9;
    if (zeroLeft || zeroRight) {
      seen.add(name);
      operators.push(name);
    }
  }
  return { time, operators };
}

export function buildMoodSimulateRequest(input: {
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[];
  draft: ManualScheduleDraft;
  settings: MoodSettings;
  fiammettaEnabled: boolean;
  inputVersion: string;
}): MoodSimulateRequest {
  const layout = structuredClone(input.layout) as unknown as MoodSimulateRequest["layout"];
  const shifts = buildScheduleExportShiftsInput(input.draft, input.layout, "schedule");

  const fiammettaRules: Record<string, MoodFiammettaRuleInput> = {};
  input.draft.shifts.forEach((shift, index) => {
    const rule = resolveFiammettaRule(input.settings.fiammetta[index], shift.fiammettaTarget);
    fiammettaRules[String(index)] = {
      enabled: rule.enabled,
      mode: rule.mode,
      wait: rule.wait,
    };
  });

  const idleRules: Record<string, MoodIdleRuleInput> = {};
  for (const [key, rule] of Object.entries(input.settings.idle)) {
    idleRules[key] = {
      enabled: rule.enabled,
      ...(rule.target ? { target: rule.target } : {}),
      ...(rule.dorm ? { dorm: rule.dorm } : {}),
    };
  }

  const dormLocks = expandDormLocksForCycles(
    input.draft.dormLocks,
    input.draft.shifts.length,
    input.settings.cycles,
  );
  const dormSlotLocks = toContractDormSlotLocks(
    input.draft.dormSlotLocks,
    input.draft.shifts.length,
  );

  return {
    contract_version: SOLVER_HTTP_CONTRACT_VERSION,
    input_version: input.inputVersion,
    layout,
    operbox: normalizeOperboxEntries([...input.operbox]),
    shifts,
    cycles: input.settings.cycles,
    schedule_mode: input.draft.scheduleMode,
    fiammetta_enabled: input.fiammettaEnabled,
    idle_enabled: input.settings.idleEnabled,
    fiammetta_rules: fiammettaRules,
    idle_rules: idleRules,
    ...(dormLocks.length ? { dorm_locks: dormLocks } : {}),
    ...(dormSlotLocks.length ? { dorm_slot_locks: dormSlotLocks } : {}),
  };
}

export type MoodSimulationBlockReason = "auth" | "offline";

export interface MoodSimulationSchedulerState {
  nextRequestId: number;
  latestAppliedRequestId: number;
  abortController: AbortController | null;
}

export function createMoodSimulationSchedulerState(): MoodSimulationSchedulerState {
  return {
    nextRequestId: 0,
    latestAppliedRequestId: 0,
    abortController: null,
  };
}

export function scheduleMoodSimulationRequest(params: {
  state: MoodSimulationSchedulerState;
  authenticated?: boolean;
  isOffline?: boolean;
  debounceMs?: number;
  buildPayload: (inputVersion: string) => MoodSimulateRequest;
  runner: (payload: MoodSimulateRequest, options?: { signal?: AbortSignal }) => Promise<MoodSimulateV2Response>;
  onStart: () => void;
  onResult: (result: AdaptedMoodSimulation) => void;
  onBlocked: (reason: MoodSimulationBlockReason) => void;
  onError: (cause: unknown) => void;
  isAuthError?: (cause: unknown) => boolean;
  isOfflineError?: (cause: unknown) => boolean;
}): () => void {
  const {
    state,
    authenticated,
    isOffline,
    debounceMs = 250,
    buildPayload,
    runner,
    onStart,
    onResult,
    onBlocked,
    onError,
    isAuthError,
    isOfflineError,
  } = params;

  const id = ++state.nextRequestId;
  state.abortController?.abort();
  state.abortController = null;

  if (authenticated === false) {
    onBlocked("auth");
    return () => {};
  }

  const offlineNow = Boolean(isOffline) || (typeof navigator !== "undefined" && navigator.onLine === false);
  if (offlineNow) {
    onBlocked("offline");
    return () => {};
  }

  onStart();
  const inputVersion = `v1:${id}`;
  let disposed = false;

  const timer = setTimeout(() => {
    if (disposed || id !== state.nextRequestId) return;
    const controller = new AbortController();
    state.abortController = controller;
    const payload = buildPayload(inputVersion);
    void runner(payload, { signal: controller.signal })
      .then((response) => {
        if (disposed || controller.signal.aborted || id !== state.nextRequestId) return;
        if (typeof response.input_version !== "string" || response.input_version !== inputVersion) {
          onError(new Error(`Invalid mood simulation input_version: expected ${inputVersion}, received ${String(response.input_version ?? "")}`));
          return;
        }
        state.latestAppliedRequestId = id;
        onResult(adaptMoodSimulateResponse(response));
      })
      .catch((cause) => {
        if (
          disposed
          || controller.signal.aborted
          || id !== state.nextRequestId
          || (cause instanceof Error && cause.name === "AbortError")
        ) {
          return;
        }
        if (isAuthError?.(cause)) {
          onBlocked("auth");
          return;
        }
        if (isOfflineError?.(cause) || Boolean(isOffline) || (typeof navigator !== "undefined" && navigator.onLine === false)) {
          onBlocked("offline");
          return;
        }
        onError(cause);
      });
  }, debounceMs);

  return () => {
    disposed = true;
    clearTimeout(timer);
    if (state.abortController) {
      state.abortController.abort();
      state.abortController = null;
    }
  };
}
