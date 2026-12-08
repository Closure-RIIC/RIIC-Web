import { segmentAt } from "./presentation.ts";
import type { MoodSimulationInput } from "./types.ts";

export interface MoodPlaybackSegment {
  start: number;
  end: number;
  cycle: number;
  shift: number;
}

export interface MoodPlaybackResultLike {
  total: number;
  segments: readonly MoodPlaybackSegment[];
}

export interface MoodPlaybackInput {
  calculationKey: string;
  scheduleKey: string;
  activeShift: number;
}

export function moodPlaybackInput(input: MoodSimulationInput): MoodPlaybackInput {
  const normalized = { ...input, draft: { ...input.draft, activeShift: 0, startTime: "00:00" } };
  return {
    calculationKey: JSON.stringify(normalized),
    scheduleKey: JSON.stringify({ ...normalized, settings: undefined }),
    activeShift: Math.max(0, Math.min(input.draft.activeShift, input.draft.shifts.length - 1)),
  };
}

export interface MoodPlaybackState<TResult extends MoodPlaybackResultLike = MoodPlaybackResultLike> {
  input: MoodPlaybackInput;
  result: TResult | null;
  resultCalculationKey: string | null;
  status: "idle" | "pending" | "ready" | "error";
  error: string | null;
  blockedReason: "auth" | "offline" | null;
  cursor: number;
  playing: boolean;
  pendingAutoPlay: boolean;
  /** Resolve against the latest selected shift when the current calculation completes. */
  awaitingShift: boolean;
}

export function createMoodPlayback<TResult extends MoodPlaybackResultLike = MoodPlaybackResultLike>(
  input: MoodPlaybackInput,
  { deferred = false }: { deferred?: boolean } = {},
): MoodPlaybackState<TResult> {
  return {
    input,
    result: null,
    resultCalculationKey: null,
    status: deferred ? "idle" : "pending",
    error: null,
    blockedReason: null,
    cursor: 0,
    playing: false,
    pendingAutoPlay: false,
    awaitingShift: true,
  };
}

export type MoodPlaybackAction<TResult extends MoodPlaybackResultLike = MoodPlaybackResultLike> =
  | { type: "input"; input: MoodPlaybackInput; deferred?: boolean }
  | { type: "start"; calculationKey: string }
  | { type: "reuse"; calculationKey: string }
  | { type: "idle"; clearAuthBlock?: boolean }
  | { type: "result"; calculationKey: string; result: TResult }
  | { type: "error"; calculationKey: string; message: string }
  | { type: "blocked"; calculationKey: string; reason: "auth" | "offline" }
  | { type: "enter" }
  | { type: "pause" }
  | { type: "toggle"; fromEditor: boolean }
  | { type: "seek"; time: number }
  | { type: "tick"; calculationKey: string; time: number };

function clampTime(result: MoodPlaybackResultLike, time: number): number {
  return Math.max(0, Math.min(result.total, time));
}

function shiftStart(result: MoodPlaybackResultLike, shift: number): number {
  return result.segments.find((segment) => segment.cycle === 0 && segment.shift === shift)?.start ?? 0;
}

function enterPlayback<TResult extends MoodPlaybackResultLike>(
  state: MoodPlaybackState<TResult>,
): MoodPlaybackState<TResult> {
  const sameShift = state.result
    && state.result.segments.length > 0
    && state.cursor < state.result.total
    && segmentAt(state.result, state.cursor)?.shift === state.input.activeShift;
  const align = state.awaitingShift || !sameShift;
  if (!state.result) return { ...state, playing: false, awaitingShift: align };
  return {
    ...state,
    playing: false,
    awaitingShift: false,
    cursor: align ? shiftStart(state.result, state.input.activeShift) : state.cursor,
  };
}

/** Navigation is independent of calculation identity: changing tabs never clears existing results. */
export function moodPlaybackReducer<TResult extends MoodPlaybackResultLike>(
  state: MoodPlaybackState<TResult>,
  action: MoodPlaybackAction<TResult>,
  observedCursor = state.cursor,
): MoodPlaybackState<TResult> {
  // The UI's external clock can advance without rerendering the navigation owner.
  if (observedCursor !== state.cursor) state = { ...state, cursor: observedCursor };
  switch (action.type) {
    case "input": {
      const calculating = action.input.calculationKey !== state.input.calculationKey;
      const hasMatchingResult = state.result !== null && state.resultCalculationKey === action.input.calculationKey;
      const align = state.awaitingShift
        || action.input.scheduleKey !== state.input.scheduleKey
        || action.input.activeShift !== state.input.activeShift;
      const next: MoodPlaybackState<TResult> = {
        ...state,
        input: action.input,
        playing: false,
        awaitingShift: align,
        ...(calculating ? {
          status: hasMatchingResult ? "ready" : action.deferred ? "idle" : "pending",
          error: null,
          blockedReason: null,
          pendingAutoPlay: false,
        } : {}),
      };
      return align && next.result ? enterPlayback(next) : next;
    }
    case "start":
      if (action.calculationKey !== state.input.calculationKey) return state;
      return { ...state, status: "pending", error: null, blockedReason: null };
    case "reuse":
      if (action.calculationKey !== state.input.calculationKey
        || action.calculationKey !== state.resultCalculationKey || !state.result) return state;
      return { ...state, status: "ready", error: null, blockedReason: null };
    case "idle": {
      const clearAuthBlock = action.clearAuthBlock && state.blockedReason === "auth";
      if (state.status === "idle" && !state.playing && !state.pendingAutoPlay && !clearAuthBlock) return state;
      return {
        ...state,
        status: "idle",
        playing: false,
        pendingAutoPlay: false,
        ...(clearAuthBlock ? { error: null, blockedReason: null } : {}),
      };
    }
    case "result": {
      if (action.calculationKey !== state.input.calculationKey) return state;
      const cursor = state.awaitingShift
        ? shiftStart(action.result, state.input.activeShift)
        : clampTime(action.result, state.cursor);
      return {
        ...state,
        result: action.result,
        resultCalculationKey: action.calculationKey,
        status: "ready",
        error: null,
        blockedReason: null,
        playing: state.pendingAutoPlay,
        pendingAutoPlay: false,
        awaitingShift: false,
        cursor: state.pendingAutoPlay && cursor >= action.result.total ? 0 : cursor,
      };
    }
    case "error":
      if (action.calculationKey !== state.input.calculationKey) return state;
      return {
        ...state,
        status: "error",
        error: action.message,
        blockedReason: null,
        playing: false,
        pendingAutoPlay: false,
      };
    case "blocked":
      if (action.calculationKey !== state.input.calculationKey) return state;
      return {
        ...state,
        ...(action.reason === "auth" ? { result: null, resultCalculationKey: null } : {}),
        status: "error",
        error: action.reason === "auth" ? "@mood:auth" : "@mood:offline",
        blockedReason: action.reason,
        playing: false,
        pendingAutoPlay: false,
      };
    case "enter":
      return enterPlayback(state);
    case "pause":
      return state.playing || state.pendingAutoPlay ? { ...state, playing: false, pendingAutoPlay: false } : state;
    case "toggle": {
      if (state.blockedReason === "auth") return state;
      if (action.fromEditor && (!state.result || state.resultCalculationKey !== state.input.calculationKey)) {
        return { ...state, pendingAutoPlay: true, awaitingShift: true, playing: false };
      }
      if (!state.result) return state;
      const next = action.fromEditor ? enterPlayback(state) : state;
      return { ...next, playing: !next.playing, cursor: next.cursor >= state.result.total ? 0 : next.cursor };
    }
    case "seek":
      if (!state.result || state.blockedReason === "auth") return state;
      return { ...state, cursor: clampTime(state.result, action.time), playing: false, pendingAutoPlay: false, awaitingShift: false };
    case "tick":
      if (
        action.calculationKey !== state.input.calculationKey
        || !state.playing
        || !state.result
      ) {
        return state;
      }
      return { ...state, cursor: clampTime(state.result, action.time), playing: action.time < state.result.total };
  }
}
