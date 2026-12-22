import type {
  BoxProfile,
  ContractScheduleModel,
  PlayerTrainingAdviceReport,
} from "@riic/contracts/solver-http";
import type {
  BaseBlueprint,
  BoxSource,
  OperBoxEntry,
  PublicPlanData,
  RotationProfile,
} from "./types";
import {
  LEGACY_RECYCLE_ROOM_IDS,
  RECYCLE_ROOM_ID,
  hasSupportedLayoutRoomCount,
  normalizeRecycleRoomInLayout,
} from "./blueprint.ts";
import { stripInternalFields } from "./internal-field-safety.ts";
import { TELEMETRY_SESSION_STORAGE_KEY } from "./telemetry-contract.ts";
import { parseTrainingAdviceReport } from "./training-advice-contract.ts";
import {
  DEFAULT_CUSTOM_ROTATION,
  ROTATION_TOPOLOGY_SHIFTS,
  decodeRotationKey,
  encodeRotationKey,
  isRotationProfile,
  normalizeRotationProfile,
  type CustomRotation,
} from "./rotation-settings.ts";
import {
  hasExplicitInvalidShiftDuration,
  isValidContractScheduleAutoContract,
  isValidContractScheduleTimingOutput,
} from "./rotation-result.ts";

export const SESSION_KEY_V4 = "arknights-infra-calc-session-v4";
export const SESSION_KEY_V5 = "arknights-infra-calc-session-v5";
export const SESSION_KEY_V3 = "arknights-infra-calc-beta-session-v3";
export const SESSION_KEY_V2 = "arknights-infra-calc-beta-session-v2";
export const RESULT_CLEAR_WARNING_DISMISSED_KEY = "arknights-infra-calc-result-clear-warning-dismissed";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CLIENT_SKLAND_ENABLED = process.env.APP_CLIENT_SKLAND_ENABLED !== "0";
const SKLAND_SOURCE_NAME = CLIENT_SKLAND_ENABLED ? "森空岛同步" : "已保存的干员数据";

export interface PersistedSessionV5 {
  version: 5;
  savedAt: string;
  expiresAt: string;
  presetLabel: string;
  layout: BaseBlueprint;
  operbox: OperBoxEntry[] | null;
  sourceName: string | null;
  boxSource: BoxSource;
  layoutDirty: boolean;
  layoutSource: "local" | "skland";
  localLayoutBackup: BaseBlueprint | null;
  rotationProfile: RotationProfile;
  /** 换班方式的字符串 key：named profile 或 custom_zb_16_8 一类的编码。 */
  rotationSelection?: string;
  /** 自定义班次时长，仅当 rotationSelection 为 "custom" 时生效。 */
  customRotation?: CustomRotation;
  fiammettaEnabled?: boolean;
  result: PublicPlanData | null;
  /** 仅内存态标记：本地旧版排班结果已不兼容当前版本而被剥离，但核心资产已完整保留。 */
  legacyResultRejected?: boolean;
  activeShift: number;
}

export type PersistSessionInput = Omit<
  PersistedSessionV5,
  "version" | "savedAt" | "expiresAt" | "localLayoutBackup" | "legacyResultRejected"
> & {
  localLayoutBackup?: BaseBlueprint | null;
};

function toStoredSession(
  session: PersistedSessionV5,
): Omit<PersistedSessionV5, "legacyResultRejected"> {
  const stored: PersistedSessionV5 = { ...session };
  delete stored.legacyResultRejected;
  return stored;
}

export interface SourceAwareLayoutState {
  layout: BaseBlueprint;
  layoutSource: "local" | "skland";
  localLayoutBackup: BaseBlueprint | null;
}

export function applyLocalLayoutPatch(
  state: SourceAwareLayoutState,
  patch: (layout: BaseBlueprint) => BaseBlueprint,
  fallbackLocalLayout: BaseBlueprint
): SourceAwareLayoutState {
  if (state.layoutSource === "skland") {
    return {
      layout: patch(state.layout),
      layoutSource: "skland",
      localLayoutBackup: patch(state.localLayoutBackup ?? fallbackLocalLayout),
    };
  }
  return {
    layout: patch(state.layout),
    layoutSource: "local",
    localLayoutBackup: null,
  };
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function parseJson(value: string | null): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeDuration(value: unknown): number {
  const duration = Number(value);
  return Number.isFinite(duration) ? Math.max(0, duration) : 0;
}

function validLayout(value: unknown): value is BaseBlueprint {
  if (!isObject(value) || typeof value.template !== "string" || !Array.isArray(value.rooms) || !isObject(value.scenario)) {
    return false;
  }
  return value.rooms.every((room) =>
    isObject(room)
    && typeof room.id === "string"
    && typeof room.kind === "string"
    && Number.isInteger(room.level)
  ) && hasSupportedLayoutRoomCount(value.rooms);
}

function validOperbox(value: unknown): value is OperBoxEntry[] {
  return Array.isArray(value)
    && value.length <= 1000
    && value.every((entry) =>
      isObject(entry)
      && typeof entry.id === "string"
      && typeof entry.name === "string"
      && typeof entry.own === "boolean"
    );
}

function isValidScheduleShape(value: unknown): value is ContractScheduleModel {
  if (!isObject(value)) return false;
  if (typeof value.profile_key !== "string" || !isRotationProfile(value.profile_key)) return false;
  if (value.rotation_mode !== "auto_rotation" && value.rotation_mode !== "timed") return false;
  if (typeof value.execution_complete !== "boolean") return false;
  if (typeof value.daily_is_estimate !== "boolean") return false;
  if (!isObject(value.daily) || !isObject(value.daily.production)) return false;
  if (!isObject(value.drone_accounting)) return false;
  if (!Array.isArray(value.shifts) || value.shifts.length === 0) return false;
  if (hasExplicitInvalidShiftDuration(value.shifts)) return false;
  return value.shifts.every((shift) =>
    isObject(shift)
    && typeof shift.index === "number"
    && Number.isInteger(shift.index)
    && typeof shift.duration_hours === "number"
    && Number.isFinite(shift.duration_hours)
    && shift.duration_hours > 0
    && isObject(shift.efficiencies)
    && isObject(shift.events)
    && Array.isArray(shift.rooms)
    && shift.rooms.every((room) =>
      isObject(room)
      && typeof room.room_id === "string"
      && typeof room.facility === "string"
      && Array.isArray(room.slots),
    ),
  );
}

function isValidBoxProfileShape(value: unknown): value is BoxProfile {
  if (!isObject(value)) return false;
  if (typeof value.schema_version !== "number" || !Number.isInteger(value.schema_version)) return false;
  if (!isRotationProfile(value.rotation_profile)) return false;
  if (!Array.isArray(value.domains)) return false;
  if (!isObject(value.summary) || typeof value.summary.owned !== "number") return false;
  return isObject(value.rotation) && isObject(value.baseline_rotation);
}

export function normalizePersistedPlanData(
  value: unknown,
  fallbackProfile: RotationProfile | string,
  options: { requestedRotation?: string } = {},
): PublicPlanData | null {
  if (!isObject(value)) return null;
  if ("maa" in value || "maaJson" in value || "rotation" in value || "rotationJson" in value) {
    return null;
  }
  if (value.contractVersion !== 2) return null;
  if (!isValidBoxProfileShape(value.profile) || !isValidScheduleShape(value.schedule)) {
    return null;
  }

  const decodedFallback = decodeRotationKey(String(fallbackProfile));
  if (!decodedFallback) return null;

  if (options.requestedRotation !== undefined) {
    const requestedTiming = decodeRotationKey(options.requestedRotation);
    if (!requestedTiming) return null;
    if (!isValidContractScheduleTimingOutput({
      schedule: value.schedule as unknown as Record<string, unknown>,
      requested: requestedTiming,
      profile: value.profile,
    })) {
      return null;
    }
  } else {
    const expectedMode: "auto_rotation" | undefined =
      fallbackProfile === "auto" || (typeof decodedFallback !== "string" && decodedFallback.topology === "auto")
        ? "auto_rotation"
        : undefined;
    if (!isValidContractScheduleAutoContract({
      schedule: value.schedule as unknown as Record<string, unknown>,
      profile: value.profile,
      expectedMode,
    })) {
      return null;
    }
  }

  let trainingAdvice: PlayerTrainingAdviceReport | undefined;
  if (value.trainingAdvice !== undefined && value.trainingAdvice !== null) {
    try {
      trainingAdvice = parseTrainingAdviceReport(stripInternalFields(structuredClone(value.trainingAdvice))) as PlayerTrainingAdviceReport;
    } catch {
      trainingAdvice = undefined;
    }
  }

  const sanitizedSchedule = stripInternalFields(structuredClone(value.schedule)) as PublicPlanData["schedule"];
  const rawShifts = Array.isArray((value.schedule as { shifts?: unknown }).shifts)
    ? ((value.schedule as { shifts: unknown[] }).shifts)
    : [];
  for (let shiftIdx = 0; shiftIdx < sanitizedSchedule.shifts.length; shiftIdx += 1) {
    const sanitizedShift = sanitizedSchedule.shifts[shiftIdx];
    const rawShift = rawShifts[shiftIdx];
    if (!sanitizedShift || !rawShift || typeof rawShift !== "object" || !Array.isArray((rawShift as { rooms?: unknown }).rooms)) {
      continue;
    }
    const rawRooms = (rawShift as { rooms: unknown[] }).rooms;
    for (let roomIdx = 0; roomIdx < sanitizedShift.rooms.length; roomIdx += 1) {
      const sanitizedRoom = sanitizedShift.rooms[roomIdx];
      const rawRoom = rawRooms[roomIdx];
      if (!sanitizedRoom || !rawRoom || typeof rawRoom !== "object") continue;
      if (sanitizedRoom.facility === "recycle" && LEGACY_RECYCLE_ROOM_IDS.includes(sanitizedRoom.room_id)) {
        sanitizedRoom.room_id = RECYCLE_ROOM_ID;
      }
      const rawCandidates = (rawRoom as { candidates?: unknown }).candidates;
      if (Array.isArray(rawCandidates) && rawCandidates.every((item) => typeof item === "string")) {
        sanitizedRoom.candidates = [...rawCandidates];
      }
    }
  }

  return {
    contractVersion: 2,
    schedule: sanitizedSchedule,
    profile: stripInternalFields(structuredClone(value.profile)),
    ...(trainingAdvice ? { trainingAdvice } : {}),
    durationMs: safeDuration(value.durationMs),
    diagnosticId:
      typeof value.diagnosticId === "string"
        ? value.diagnosticId.slice(0, 80)
        : typeof value.runId === "string"
          ? value.runId.slice(0, 80)
          : "migrated-session",
  };
}

function clampActiveShift(value: unknown, result: PublicPlanData | null): number {
  if (!Number.isInteger(value) || !result) return 0;
  const shiftCount = result.schedule.shifts.length;
  return Math.max(0, Math.min(Math.max(0, shiftCount - 1), Number(value)));
}

export function deriveSelectionFromValidResult(
  result: PublicPlanData,
  fallbackProfile: RotationProfile | string,
): string | undefined {
  const { schedule } = result;
  let candidate: string | undefined;
  if (schedule.rotation_mode === "auto_rotation" && schedule.auto_metadata) {
    const hours = schedule.auto_metadata.timing.shift_hours;
    if (fallbackProfile === "auto") {
      candidate = "auto";
    } else {
      const decodedFallback = decodeRotationKey(String(fallbackProfile));
      if (
        typeof fallbackProfile === "string"
        && decodedFallback !== null
        && typeof decodedFallback !== "string"
        && decodedFallback.topology === "auto"
      ) {
        candidate = fallbackProfile;
      } else {
        candidate = encodeRotationKey({ topology: "auto", shift_hours: hours });
      }
    }
  } else if (schedule.profile_key === "generic_single" && schedule.shifts.length === 1) {
    candidate = encodeRotationKey({
      topology: "single",
      shift_hours: [schedule.shifts[0]!.duration_hours],
    });
  } else if (schedule.profile_key === "generic_main_backup" && schedule.shifts.length === 2) {
    candidate = encodeRotationKey({
      topology: "main_backup",
      shift_hours: [schedule.shifts[0]!.duration_hours, schedule.shifts[1]!.duration_hours],
    });
  } else if (schedule.profile_key === "generic_abc" && schedule.shifts.length === 3) {
    candidate = encodeRotationKey({
      topology: "abc",
      shift_hours: [
        schedule.shifts[0]!.duration_hours,
        schedule.shifts[1]!.duration_hours,
        schedule.shifts[2]!.duration_hours,
      ],
    });
  } else if (
    isRotationProfile(schedule.profile_key)
    && schedule.profile_key !== "generic_single"
    && schedule.profile_key !== "generic_main_backup"
    && schedule.profile_key !== "generic_abc"
  ) {
    candidate = schedule.profile_key;
  }
  if (!candidate) return undefined;
  const decoded = decodeRotationKey(candidate);
  if (!decoded) return undefined;
  if (!isValidContractScheduleTimingOutput({
    schedule: schedule as unknown as Record<string, unknown>,
    requested: decoded,
    profile: result.profile,
  })) {
    return undefined;
  }
  return candidate;
}

function normalizeSession(value: unknown, now: number): PersistedSessionV5 | null {
  if (!isObject(value)) return null;
  const layout = value.layout;
  const operbox = value.operbox;
  const localLayoutBackup = value.localLayoutBackup;
  if (
    !validLayout(layout)
    || (operbox !== null && operbox !== undefined && !validOperbox(operbox))
    || (localLayoutBackup !== null && localLayoutBackup !== undefined && !validLayout(localLayoutBackup))
  ) return null;

  const savedAt = typeof value.savedAt === "string" ? Date.parse(value.savedAt) : now;
  const expiresAt = typeof value.expiresAt === "string" ? Date.parse(value.expiresAt) : savedAt + SESSION_TTL_MS;
  if (!Number.isFinite(savedAt) || !Number.isFinite(expiresAt) || expiresAt <= now) return null;

  const boxSource = value.boxSource === "skland" || value.boxSource === "maa" || value.boxSource === "sample"
    ? value.boxSource
    : "sample";
  const rawSourceName =
    typeof value.sourceName === "string"
      ? value.sourceName.slice(0, 80)
      : typeof value.fileName === "string"
        ? value.fileName.slice(0, 80)
        : null;
  const hasLegacySklandIdentity = boxSource === "skland" && rawSourceName?.startsWith("skland:");
  const rawRotationProfile = typeof value.rotationProfile === "string" ? value.rotationProfile : undefined;
  const rotationProfile = normalizeRotationProfile(value.rotationProfile);
  const explicitSelection =
    typeof value.rotationSelection === "string" && decodeRotationKey(value.rotationSelection) !== null
      ? value.rotationSelection
      : rawRotationProfile && !isRotationProfile(rawRotationProfile) && decodeRotationKey(rawRotationProfile) !== null
        ? rawRotationProfile
        : undefined;
  const customRotation = normalizeStoredCustomRotation(value.customRotation);
  const hasNonNullStoredResult = value.result !== null && value.result !== undefined && !hasLegacySklandIdentity;
  const result = hasLegacySklandIdentity
    ? null
    : normalizePersistedPlanData(
      value.result,
      explicitSelection ?? rotationProfile,
      explicitSelection !== undefined ? { requestedRotation: explicitSelection } : {},
    );
  const legacyResultRejected = hasNonNullStoredResult && result === null;
  const rotationSelection = explicitSelection
    ?? (result ? deriveSelectionFromValidResult(result, rotationProfile) : undefined);
  const layoutDirty = Boolean(value.layoutDirty);
  return {
    version: 5,
    savedAt: new Date(savedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    presetLabel:
      typeof value.presetLabel === "string"
        ? value.presetLabel
        : isObject(value.preset) && typeof value.preset.label === "string"
          ? value.preset.label
          : layout.template,
    layout: normalizeRecycleRoomInLayout(layout),
    operbox: operbox ? structuredClone(operbox) : null,
    sourceName: boxSource === "skland" ? SKLAND_SOURCE_NAME : rawSourceName,
    boxSource,
    layoutDirty,
    layoutSource: value.layoutSource === "skland" || value.layoutSource === "local"
      ? value.layoutSource
      : boxSource === "skland" && !layoutDirty
        ? "skland"
        : "local",
    localLayoutBackup: localLayoutBackup ? normalizeRecycleRoomInLayout(localLayoutBackup) : null,
    rotationProfile,
    ...(rotationSelection !== undefined ? { rotationSelection } : {}),
    customRotation,
    fiammettaEnabled: Boolean(value.fiammettaEnabled),
    result,
    ...(legacyResultRejected ? { legacyResultRejected: true } : {}),
    activeShift: clampActiveShift(value.activeShift, result),
  };
}

/** 自定义时长只接受形状与班次数合法的记录；否则退回默认值。 */
function normalizeStoredCustomRotation(value: unknown): CustomRotation {
  if (!isObject(value)) return DEFAULT_CUSTOM_ROTATION;
  const topology = value.topology === "single" || value.topology === "main_backup" || value.topology === "abc"
    ? value.topology
    : null;
  if (!topology) return DEFAULT_CUSTOM_ROTATION;
  const hours = Array.isArray(value.hours) ? value.hours : null;
  if (!hours || hours.length !== ROTATION_TOPOLOGY_SHIFTS[topology]) return DEFAULT_CUSTOM_ROTATION;
  if (!hours.every((hour) => typeof hour === "number" && Number.isInteger(hour) && hour > 0)) {
    return DEFAULT_CUSTOM_ROTATION;
  }
  return { topology, hours: [...hours] };
}

export function loadPersistedSession(storage: StorageLike, now = Date.now()): PersistedSessionV5 | null {
  const currentRaw = storage.getItem(SESSION_KEY_V5);
  const current = normalizeSession(parseJson(currentRaw), now);
  if (current) {
    const serializedCurrent = JSON.stringify(toStoredSession(current));
    if (currentRaw && currentRaw !== serializedCurrent) {
      try { storage.setItem(SESSION_KEY_V5, serializedCurrent); } catch {
        // Reading valid data must not depend on storage being writable.
      }
    }
    return current;
  }
  if (currentRaw) storage.removeItem(SESSION_KEY_V5);

  for (const legacyKey of [SESSION_KEY_V4, SESSION_KEY_V3, SESSION_KEY_V2]) {
    const legacyRaw = storage.getItem(legacyKey);
    if (!legacyRaw) continue;
    const migrated = normalizeSession(parseJson(legacyRaw), now);
    if (!migrated) {
      storage.removeItem(legacyKey);
      continue;
    }
    try {
      storage.setItem(SESSION_KEY_V5, JSON.stringify(toStoredSession(migrated)));
      storage.removeItem(legacyKey);
    } catch {
      // Keep the original and restore in memory; normal autosave reports write failures.
    }
    return migrated;
  }
  return null;
}

export function persistSession(
  storage: StorageLike,
  input: PersistSessionInput,
  now = Date.now(),
): PersistedSessionV5 {
  const hasLegacySklandIdentity =
    input.boxSource === "skland" && input.sourceName?.startsWith("skland:");
  const hasExplicitSelection =
    typeof input.rotationSelection === "string" && decodeRotationKey(input.rotationSelection) !== null;
  const fallbackRotation = hasExplicitSelection ? input.rotationSelection! : input.rotationProfile;
  const result = hasLegacySklandIdentity
    ? null
    : normalizePersistedPlanData(
      input.result,
      fallbackRotation,
      hasExplicitSelection ? { requestedRotation: fallbackRotation } : {},
    );
  const value: PersistedSessionV5 = {
    ...input,
    localLayoutBackup: input.localLayoutBackup ? structuredClone(input.localLayoutBackup) : null,
    sourceName: input.boxSource === "skland" ? SKLAND_SOURCE_NAME : input.sourceName,
    version: 5,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    result,
    activeShift: clampActiveShift(input.activeShift, result),
  };
  delete value.legacyResultRejected;
  storage.setItem(SESSION_KEY_V5, JSON.stringify(toStoredSession(value)));
  storage.removeItem(SESSION_KEY_V4);
  storage.removeItem(SESSION_KEY_V3);
  storage.removeItem(SESSION_KEY_V2);
  return value;
}

export interface RestoredSessionAssets {
  boxSource: BoxSource;
  sourceName: string | null;
  layoutSource: "local" | "skland";
  localLayoutBackup: BaseBlueprint | null;
  result: PublicPlanData | null;
}

export function resolveRestoredSessionAssets(
  restored: Pick<PersistedSessionV5, "boxSource" | "sourceName" | "layoutSource" | "localLayoutBackup" | "result">,
  options: {
    clientSklandEnabled: boolean;
    fallbackSklandSourceName?: string;
  },
): RestoredSessionAssets {
  const maskSklandSourceName = !options.clientSklandEnabled && restored.boxSource === "skland";
  return {
    boxSource: restored.boxSource,
    sourceName: maskSklandSourceName
      ? (options.fallbackSklandSourceName ?? restored.sourceName)
      : restored.sourceName,
    layoutSource: restored.layoutSource,
    localLayoutBackup: restored.localLayoutBackup
      ? structuredClone(restored.localLayoutBackup)
      : null,
    result: restored.result,
  };
}

export function clearLocalProductData(storage: StorageLike, extraKeys: string[] = []): void {
  [
    SESSION_KEY_V2,
    SESSION_KEY_V3,
    SESSION_KEY_V4,
    SESSION_KEY_V5,
    RESULT_CLEAR_WARNING_DISMISSED_KEY,
    TELEMETRY_SESSION_STORAGE_KEY,
    ...extraKeys,
  ].forEach((key) => storage.removeItem(key));
}
