import type { MoodEventKind } from "@riic/contracts/solver-http";

/** 心情模拟 v2 响应的版本号。 */
export const MOOD_SIMULATE_V2_SCHEMA_VERSION = 2 as const;

/** 一条心情消耗或恢复规则的速率明细。 */
export interface MoodRateItemV2 {
  rule_id: string;
  side: "consume" | "recover";
  label: string;
  delta: number;
  scope: string;
  owner?: number;
  skill?: string;
  applied: boolean;
}

/** 消耗速率 `c`、恢复速率 `r`、净速率 `n` 及其明细。 */
export interface MoodRateLedgerV2 {
  c: number;
  r: number;
  n: number;
  items: MoodRateItemV2[];
}

/** 心情轨迹片段 `[t0, t1, m0, m1, ledgerId]`，依次记录起止时间、起止心情及速率账本索引。 */
export type MoodTrackPieceV2 = [number, number, number, number, number];

/** 单个时刻的速率账本覆盖 `[time, ledgerId]`。 */
export type MoodPointRateOverrideV2 = [number, number];

/** 单名干员的心情轨迹、可选结束心情及单点速率覆盖。 */
export interface MoodOperatorTrackV2 {
  op: number;
  pieces: MoodTrackPieceV2[];
  end_mood?: number;
  point_rate_overrides?: MoodPointRateOverrideV2[];
}

/** 给定周期和班次内的房间分配片段，房间和干员均使用索引。 */
export interface MoodRoomSegmentV2 {
  start: number;
  end: number;
  cycle: number;
  shift: number;
  rooms: Array<[number, number[]]>;
}

/** 心情时间线中的单条事件。 */
export interface MoodTimelineEventV2 {
  seq: number;
  time: number;
  cycle: number;
  shift: number;
  kind: MoodEventKind;
  op: number | null;
  target?: string | null;
  room?: number | null;
  reason?: string | null;
}

/** 候选宿舍的空位状态及其中干员的 `[干员索引, 心情]` 列表。 */
export interface MoodIdleDormOptionV2 {
  room: number;
  free: boolean;
  ops: Array<[number, number]>;
}

/** 指定周期和班次中的闲置候选干员及其宿舍选项。 */
export interface MoodIdleCandidateV2 {
  cycle: number;
  shift: number;
  op: number;
  mood: number;
  room?: number | null;
  options: MoodIdleDormOptionV2[];
}

/** 心情模拟 v2 响应，包含轨迹、事件和供索引引用的干员、房间及速率账本。 */
export interface MoodSimulateV2Response {
  schema_version: typeof MOOD_SIMULATE_V2_SCHEMA_VERSION;
  input_version: string;
  total_hours: number;
  operators: string[];
  rooms: string[];
  rate_ledgers: MoodRateLedgerV2[];
  tracks: MoodOperatorTrackV2[];
  room_segments: MoodRoomSegmentV2[];
  events: MoodTimelineEventV2[];
  cycle_ends: Array<Array<[number, number]>>;
  idle_candidates: MoodIdleCandidateV2[];
  effective_dorm_locks: string[];
  warnings: string[];
  elapsed_ms: number;
}

/** 仅检查对象上的心情模拟响应版本号。 */
export function isMoodSimulateV2Envelope(value: unknown): value is { schema_version: 2 } {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { schema_version?: unknown }).schema_version === MOOD_SIMULATE_V2_SCHEMA_VERSION
  );
}
