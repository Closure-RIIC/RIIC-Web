import { createContext, useCallback, useSyncExternalStore } from "react";
import { normalizeOperboxEntries } from "@riic/arknights-domain/operbox-normalization";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import type {
  ManualRoomAssignmentInput,
  ManualShiftInput,
  MoodEventKind,
  MoodFiammettaRuleInput,
  MoodIdleRuleInput,
  MoodOperatorRateLedger,
  MoodSimulateRequest,
  MoodSimulateResponse,
  MoodTimelineEvent,
  MoodTimelinePoint,
  MoodTimelineSegment,
} from "@riic/contracts/solver-http";
import {
  expandDormLocksForCycles,
  hasRecycleFacilityInLayout,
  manualRoomCapacity,
  manualRoomForShift,
  normalizedAutofillSlots,
  type ManualScheduleDraft,
} from "./manual-schedule.ts";
import { resolveFiammettaRule } from "./mood-simulation/settings.ts";
import type {
  IdleCandidate,
  MoodContribution,
  MoodEvent,
  MoodPoint,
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

const TIME_EPS = 1e-12;
const ZERO_RATE: MoodRate = { consume: 0, recover: 0, net: 0, items: [] };

export type AdaptedMoodEvent = Omit<MoodEvent, "kind" | "reason"> & {
  kind: MoodEventKind;
  reason?: string;
};

export interface AdaptedMoodSimulation {
  inputVersion: string;
  revision: string;
  names: string[];
  total: number;
  points: MoodPoint[];
  series: never[];
  backendPoints: MoodTimelinePoint[];
  segments: MoodSegment[];
  backendSegments: MoodTimelineSegment[];
  events: AdaptedMoodEvent[];
  rawEvents: MoodTimelineEvent[];
  idleCandidates: IdleCandidate[];
  cycleEnds: Record<string, number>[];
  effectiveDormLocks: string[];
  warnings: string[];
  elapsedMs: number;
}

export function toMoodRate(ledger?: MoodOperatorRateLedger): MoodRate {
  if (!ledger) return ZERO_RATE;
  return {
    consume: ledger.consume,
    recover: ledger.recover,
    net: ledger.net,
    items: ledger.items.map((item): MoodContribution => ({
      side: item.side,
      label: item.label,
      value: item.delta,
      ...(item.owner ? { owner: item.owner } : {}),
      ...(item.skill ? { skill: item.skill } : {}),
      group: item.scope || item.rule_id,
      applied: item.applied,
    })),
  };
}

function sameTime(left: number, right: number): boolean {
  return Math.abs(left - right) <= TIME_EPS;
}

function moodsDiffer(
  left: Record<string, number>,
  right: Record<string, number>,
  names: readonly string[],
): boolean {
  const keys = new Set([...names, ...Object.keys(left), ...Object.keys(right)]);
  for (const name of keys) {
    if (Math.abs((left[name] ?? 24) - (right[name] ?? 24)) > TIME_EPS) return true;
  }
  return false;
}

/**
 * 将后端返回的 `MoodSimulateResponse` 转为前端纯内存可播放与可查表模型：
 * 后端 `points` 在事件时刻仅保留事件后（右极限）快照，这里结合 `events[i].moods_before`
 * 还原事件前（左极限）节点，保证连续曲线与 `t-ε / t / t+ε` 插值完全无斜坡失真。
 */
export function adaptMoodSimulateResponse(response: MoodSimulateResponse): AdaptedMoodSimulation {
  const backendPoints = [...response.points].sort((left, right) => left.time - right.time);
  const rawEvents = [...response.events].sort((left, right) => (
    left.time !== right.time ? left.time - right.time : left.seq - right.seq
  ));
  const backendSegments = [...response.segments].sort((left, right) => left.start - right.start);

  const effectivePoints: MoodPoint[] = [];
  for (let index = 0; index < backendPoints.length; index++) {
    const point = backendPoints[index]!;
    const hasDuplicateTimestamp = (index > 0 && sameTime(backendPoints[index - 1]!.time, point.time))
      || (index + 1 < backendPoints.length && sameTime(backendPoints[index + 1]!.time, point.time));
    if (!hasDuplicateTimestamp) {
      const firstJumpEvent = rawEvents.find((event) => event.kind !== "skipped" && sameTime(event.time, point.time));
      if (firstJumpEvent) {
        const mergedBefore: Record<string, number> = Object.fromEntries(
          response.names.map((name) => [name, firstJumpEvent.moods_before[name] ?? 24]),
        );
        for (const [name, value] of Object.entries(firstJumpEvent.moods_before)) {
          if (!(name in mergedBefore)) mergedBefore[name] = value;
        }
        if (moodsDiffer(mergedBefore, point.moods, response.names)) {
          effectivePoints.push({ time: point.time, moods: mergedBefore });
        }
      }
    }
    effectivePoints.push({ time: point.time, moods: { ...point.moods } });
  }

  return {
    inputVersion: response.input_version,
    revision: response.input_version,
    names: [...response.names],
    total: response.total_hours,
    points: effectivePoints,
    series: [],
    backendPoints,
    segments: backendSegments.map((segment) => ({
      start: segment.start,
      end: segment.end,
      cycle: segment.cycle,
      shift: segment.shift,
      rooms: structuredClone(segment.rooms),
    })),
    backendSegments,
    events: rawEvents.map((event) => ({
      time: event.time,
      kind: event.kind,
      operator: event.operator,
      ...(event.target ? { target: event.target } : {}),
      ...(event.room ? { room: event.room } : {}),
      ...(event.reason ? { reason: event.reason } : {}),
    })),
    rawEvents,
    idleCandidates: response.idle_candidates.map((candidate) => ({
      cycle: candidate.cycle,
      shift: candidate.shift,
      operator: candidate.operator,
      mood: candidate.mood,
      room: candidate.room ?? null,
      options: candidate.options.map((option) => ({
        room: option.room,
        free: option.free,
        operators: option.operators.map((op) => ({ name: op.name, mood: op.mood })),
      })),
    })),
    cycleEnds: response.cycle_ends.map((entry) => ({ ...entry })),
    effectiveDormLocks: [...(response.effective_dorm_locks ?? [])],
    warnings: [...(response.warnings ?? [])],
    elapsedMs: response.elapsed_ms,
  };
}

export function pointAtBackend(simulation: AdaptedMoodSimulation, time: number): Record<string, number> {
  const { points, names, total } = simulation;
  if (!points.length) return Object.fromEntries(names.map((name) => [name, 24]));
  const t = Math.max(0, Math.min(total, time));
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid]!.time <= t) lo = mid + 1;
    else hi = mid;
  }
  const a = points[Math.max(0, lo - 1)]!;
  const b = points[lo];
  const full = (moods: Record<string, number>) => Object.fromEntries(names.map((name) => [name, moods[name] ?? 24]));
  if (!b || b.time === a.time) return full(a.moods);
  const ratio = (t - a.time) / (b.time - a.time);
  return Object.fromEntries(names.map((name) => {
    const from = a.moods[name] ?? 24;
    const to = b.moods[name] ?? 24;
    return [name, from + (to - from) * ratio];
  }));
}

export function moodAtBackend(simulation: AdaptedMoodSimulation, name: string, time: number): number {
  const { points, total } = simulation;
  if (!points.length) return 24;
  const t = Math.max(0, Math.min(total, time));
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid]!.time <= t) lo = mid + 1;
    else hi = mid;
  }
  const before = points[lo - 1];
  const after = points[lo];
  if (!before) return after?.moods[name] ?? 24;
  if (!after || after.time === before.time) return before.moods[name] ?? 24;
  const from = before.moods[name] ?? 24;
  const to = after.moods[name] ?? 24;
  return from + (to - from) * (t - before.time) / (after.time - before.time);
}

export function segmentAtBackend(simulation: AdaptedMoodSimulation, time: number): MoodTimelineSegment | null {
  const { backendSegments, total } = simulation;
  if (!backendSegments.length) return null;
  const t = Math.max(0, Math.min(total, time));
  return backendSegments.find((segment) => segment.start <= t && segment.end > t)
    ?? backendSegments[backendSegments.length - 1]
    ?? null;
}

/**
 * 纯本地 0 请求速率详情查表：
 * - 在精确断点（含 `t = 0`、事件时刻、`t = total_hours`）取后端右极限 `points[i].rates`；
 * - 在任意开区间内或 `t - ε / t + ε` 偏移处取对应半开区间 `segment.rates`。
 */
export function detailAtBackend(simulation: AdaptedMoodSimulation, time: number, name: string): MoodRate {
  const t = Math.max(0, Math.min(simulation.total, time));
  for (let index = simulation.backendPoints.length - 1; index >= 0; index--) {
    const point = simulation.backendPoints[index]!;
    if (point.time === t) {
      return toMoodRate(point.rates[name]);
    }
  }
  const segment = segmentAtBackend(simulation, t);
  if (segment) return toMoodRate(segment.rates[name]);
  return ZERO_RATE;
}

function moodTrainingAssistFromShift(
  shift: ManualScheduleDraft["shifts"][number],
  layout: BaseBlueprint,
): string | null {
  const trainingRoom = layout.rooms.find((room) => room.kind === "training_room");
  if (!trainingRoom) return null;
  const trainingAssignment = shift.rooms[trainingRoom.id];
  if (trainingAssignment) {
    const slotTrainer = trainingAssignment.operators?.[1];
    return typeof slotTrainer === "string" && slotTrainer.trim().length > 0 ? slotTrainer.trim() : null;
  }
  const maaTrainer = shift.maaTraining?.[0]?.operatorsA?.[0];
  return typeof maaTrainer === "string" && maaTrainer.trim().length > 0 ? maaTrainer.trim() : null;
}

export function buildMoodSimulateRequest(input: {
  layout: BaseBlueprint;
  operbox: readonly OperBoxEntry[];
  draft: ManualScheduleDraft;
  settings: MoodSettings;
  fiammettaEnabled: boolean;
  inputVersion: string;
}): MoodSimulateRequest {
  const layout = structuredClone(input.layout);
  const hasRecycleRoom = hasRecycleFacilityInLayout(layout);
  const shifts: ManualShiftInput[] = input.draft.shifts.map((shift) => {
    const rooms: Record<string, ManualRoomAssignmentInput> = {};
    for (const [roomId, assignment] of Object.entries(shift.rooms)) {
      const room = layout.rooms.find((candidate) => candidate.id === roomId);
      if (!room) continue;
      const product = manualRoomForShift(room, assignment).product;
      const capacity = manualRoomCapacity(room);
      const autofillSlots = normalizedAutofillSlots(
        assignment.autofillSlots,
        capacity,
        assignment.operators,
        assignment.autofill,
      );
      rooms[roomId] = {
        operators: [...assignment.operators],
        ...(typeof assignment.autofill === "boolean" ? { autofill: assignment.autofill } : {}),
        ...(autofillSlots.length ? { autofill_slots: autofillSlots } : {}),
        ...(product ? { product } : {}),
      };
    }
    const trainingAssist = moodTrainingAssistFromShift(shift, layout);
    return {
      duration_hours: shift.durationHours,
      fiammetta_target: shift.fiammettaTarget ?? null,
      drone_target_room_id: shift.droneTargetRoomId ?? null,
      ...(hasRecycleRoom && typeof shift.emptyRecycle === "boolean" ? { empty_recycle: shift.emptyRecycle } : {}),
      ...(trainingAssist ? { training_assist: trainingAssist } : {}),
      rooms,
    };
  });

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

  return {
    input_version: input.inputVersion,
    layout,
    operbox: normalizeOperboxEntries([...input.operbox]),
    shifts,
    cycles: input.settings.cycles,
    fiammetta_enabled: input.fiammettaEnabled,
    idle_enabled: input.settings.idleEnabled,
    fiammetta_rules: fiammettaRules,
    idle_rules: idleRules,
    ...(dormLocks.length ? { dorm_locks: dormLocks } : {}),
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
  runner: (payload: MoodSimulateRequest, options?: { signal?: AbortSignal }) => Promise<MoodSimulateResponse>;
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
