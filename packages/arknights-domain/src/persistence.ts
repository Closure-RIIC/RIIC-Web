import type {
  BaseBlueprint,
  BoxSource,
  MaaJson,
  OperBoxEntry,
  PublicPlanData,
  RotationProfile,
  UserProfile,
} from "./types";
import { stripInternalFields } from "./internal-field-safety.ts";
import { TELEMETRY_SESSION_STORAGE_KEY } from "./telemetry-contract.ts";
import { parseTrainingAdviceReport } from "./training-advice-contract.ts";
import { parseTrainingRoomSchedule } from "./training-room-contract.ts";
import { hasValidMaaShape, sanitizeMaaJson } from "./maa-safety.ts";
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
  isValidRotationAutoContract,
  isValidRotationTimingOutput,
  normalizeRotationResult,
} from "./rotation-result.ts";

export const SESSION_KEY_V4 = "arknights-infra-calc-session-v4";
export const SESSION_KEY_V5 = "arknights-infra-calc-session-v5";
export const SESSION_KEY_V3 = "arknights-infra-calc-beta-session-v3";
export const SESSION_KEY_V2 = "arknights-infra-calc-beta-session-v2";
export const RESULT_CLEAR_WARNING_DISMISSED_KEY = "arknights-infra-calc-result-clear-warning-dismissed";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CLIENT_SKLAND_ENABLED = process.env.APP_CLIENT_SKLAND_ENABLED !== "0";
const SKLAND_SOURCE_NAME = CLIENT_SKLAND_ENABLED ? "森空岛同步" : "已保存的干员数据";

export type ShiftDurationProvenance = "original" | "inferred" | "legacy_unknown";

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
  /**
   * 班次时长来源标记（仅用于本地会话升级兼容，严禁进入 PublicPlanData）：
   * - `true`: 已知由兼容逻辑补全了缺失的原始班次时长（禁止反推升格为显式 rotationSelection）
   * - `false`: 确认原始结果的班次时长完整（即使恰好形如 [12, 12] / [18, 6]，仍允许恢复 rotationSelection）
   * - `undefined`: 旧记录来源未知（无标记的历史 V5）
   */
  inferredShiftDurations?: boolean;
  /**
   * 内存态班次时长来源标识（仅用于会话层读写往返区分来源，不进入 PublicPlanData 也不写入存储层）。
   */
  shiftDurationProvenance?: ShiftDurationProvenance;
  /** 自定义二/三班时长，仅当 rotationSelection 为 "custom" 时生效。 */
  customRotation?: CustomRotation;
  fiammettaEnabled?: boolean;
  result: PublicPlanData | null;
  activeShift: number;
}

export type PersistSessionInput = Omit<
  PersistedSessionV5,
  "version" | "savedAt" | "expiresAt" | "localLayoutBackup"
> & {
  localLayoutBackup?: BaseBlueprint | null;
  /**
   * 显式声明本次保存/替换结果的班次时长来源（纯内存态，由 toStoredSession 与解构剥离，
   * 绝不进入存储层或 PublicPlanData，也不随 `{ ...loaded }` 展开继承）。
   */
  replacementShiftDurationProvenance?: ShiftDurationProvenance;
};

type ProvenanceHostRecord = {
  result: PublicPlanData;
  inferredShiftDurations: boolean | undefined;
  shiftDurationProvenance: ShiftDurationProvenance | undefined;
};

const resultProvenance = new WeakMap<PublicPlanData, ShiftDurationProvenance>();
const PROVENANCE_RESULT = Symbol("shiftDurationProvenanceResult");

type PersistedSessionWithProvenanceHost = PersistedSessionV5 & {
  [PROVENANCE_RESULT]?: ProvenanceHostRecord;
};

function toStoredSession(
  session: PersistedSessionV5 & { replacementShiftDurationProvenance?: ShiftDurationProvenance },
): Omit<PersistedSessionV5, "shiftDurationProvenance"> {
  const stored: PersistedSessionWithProvenanceHost & {
    replacementShiftDurationProvenance?: ShiftDurationProvenance;
  } = { ...session };
  delete stored.shiftDurationProvenance;
  delete stored.replacementShiftDurationProvenance;
  delete stored[PROVENANCE_RESULT];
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
  return value.rooms.length <= 64 && value.rooms.every((room) =>
    isObject(room)
    && typeof room.id === "string"
    && typeof room.kind === "string"
    && Number.isInteger(room.level)
  );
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

function resolveFallbackRotation(
  fallbackProfile: RotationProfile | string,
  rotation: Record<string, unknown>,
  profile: Record<string, unknown>,
  topLevelMode?: unknown,
): { profile: RotationProfile; durations?: number[] } | null {
  if (isRotationProfile(fallbackProfile)) {
    return { profile: fallbackProfile };
  }
  const decoded = typeof fallbackProfile === "string" ? decodeRotationKey(fallbackProfile) : null;
  if (decoded && typeof decoded !== "string") {
    if (decoded.topology === "auto") {
      return { profile: "auto", durations: [...decoded.shift_hours] };
    }
    if (decoded.topology === "main_backup") {
      return { profile: "generic_main_backup", durations: [...decoded.shift_hours] };
    }
    return { profile: "generic_abc", durations: [...decoded.shift_hours] };
  }
  if (isRotationProfile(rotation.profile)) {
    return { profile: rotation.profile };
  }
  if (isRotationProfile(rotation.rotation)) {
    return { profile: rotation.rotation };
  }
  if (isRotationProfile(profile.rotation_profile)) {
    return { profile: profile.rotation_profile };
  }
  if (rotation.rotation_mode === "auto_rotation" || topLevelMode === "auto_rotation") {
    return { profile: "auto" };
  }
  return null;
}

export function normalizePersistedPlanData(
  value: unknown,
  fallbackProfile: RotationProfile | string,
  options: { requestedRotation?: string } = {},
): PublicPlanData | null {
  if (!isObject(value)) return null;

  const profile = (value.profile ?? value.profileJson) as UserProfile | undefined;
  const maa = (value.maa ?? value.maaJson) as MaaJson | undefined;
  const rotation = value.rotation ?? value.rotationJson;
  if (!isObject(profile) || !isObject(maa) || !isObject(rotation)) return null;
  if (!hasValidMaaShape(maa) || !Array.isArray(rotation.shifts)) return null;
  if (hasExplicitInvalidShiftDuration(rotation.shifts)) return null;

  const topLevelMode = value.rotation_mode;
  const effectiveFallbackKey = options.requestedRotation ?? fallbackProfile;
  const requestedTiming = options.requestedRotation !== undefined
    ? decodeRotationKey(options.requestedRotation)
    : null;
  if (options.requestedRotation !== undefined) {
    if (!requestedTiming) return null;
    if (!isValidRotationTimingOutput({
      rotation,
      requested: requestedTiming,
      profile,
      topLevelMode,
      allowLegacyProfileAlias: true,
    })) {
      return null;
    }
    if (maa.plans.length !== rotation.shifts.length) return null;
  }

  const resolvedFallback = resolveFallbackRotation(
    effectiveFallbackKey,
    rotation,
    profile as unknown as Record<string, unknown>,
    topLevelMode,
  );
  if (!resolvedFallback) return null;
  const decodedFallback = typeof effectiveFallbackKey === "string" ? decodeRotationKey(effectiveFallbackKey) : null;
  const expectedMode: "auto_rotation" | "timed" | undefined =
    effectiveFallbackKey === "auto" || (decodedFallback && typeof decodedFallback !== "string" && decodedFallback.topology === "auto")
      ? "auto_rotation"
      : requestedTiming
        ? "timed"
        : undefined;
  if (!isValidRotationAutoContract({ rotation, profile, topLevelMode, expectedMode })) return null;

  let trainingAdvice: PublicPlanData["trainingAdvice"];
  if (value.trainingAdvice !== undefined) {
    try {
      trainingAdvice = parseTrainingAdviceReport(value.trainingAdvice);
    } catch {
      trainingAdvice = undefined;
    }
  }

  let trainingRoom: PublicPlanData["trainingRoom"];
  if (value.trainingRoom !== undefined) {
    try {
      trainingRoom = parseTrainingRoomSchedule(value.trainingRoom, maa);
    } catch {
      trainingRoom = undefined;
    }
  }

  return {
    profile: stripInternalFields(structuredClone(profile)),
    maa: sanitizeMaaJson(maa),
    rotation: normalizeRotationResult({
      source: rotation,
      profile,
      fallbackProfile: resolvedFallback.profile,
      fallbackDurations: resolvedFallback.durations,
      expectedMode,
      topLevelMode,
    }),
    ...(trainingRoom ? { trainingRoom } : {}),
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
  const shiftCount = Math.min(result.maa.plans.length, result.rotation.shifts.length);
  return Math.max(0, Math.min(Math.max(0, shiftCount - 1), Number(value)));
}

function rawShiftDurationsFromResult(rawResult: unknown): unknown[] | null {
  if (!isObject(rawResult)) return null;
  const rawRotation = rawResult.rotation ?? rawResult.rotationJson;
  if (!isObject(rawRotation) || !Array.isArray(rawRotation.shifts)) return null;
  return rawRotation.shifts.map((shift) => (isObject(shift) ? shift.duration_hours : undefined));
}

function isPositiveFiniteHours(hours: unknown[] | null, expectedLength: number): hours is number[] {
  return Boolean(
    hours
    && hours.length === expectedLength
    && hours.every((hour) => typeof hour === "number" && Number.isFinite(hour) && hour > 0),
  );
}

function isAmbiguousLegacyGenericResult(result: PublicPlanData): boolean {
  return Boolean(
    (result.rotation.profile === "generic_main_backup" || result.rotation.profile === "generic_abc")
    && result.rotation.shifts.some((shift, index) => shift.duration_hours === (index === 0 ? 12 : 6)),
  );
}

/** 从已验证的历史结果重建精确的 rotationSelection；若结果不足以唯一证明完整轮换形态则返回 undefined，避免把回退值伪装成用户显式选择。 */
function deriveSelectionFromValidResult(
  result: PublicPlanData,
  fallbackProfile: RotationProfile,
  rawResult: unknown,
): string | undefined {
  let candidate: string | undefined;
  const rawHours = rawShiftDurationsFromResult(rawResult);
  if (result.rotation.rotation_mode === "auto_rotation" && result.rotation.auto_rotation) {
    const hours = result.rotation.auto_rotation.timing.shift_hours;
    candidate = hours[0] === 24 && hours[1] === 24 && fallbackProfile === "auto"
      ? "auto"
      : encodeRotationKey({ topology: "auto", shift_hours: hours });
  } else if (result.rotation.profile === "generic_main_backup" && result.rotation.shifts.length === 2) {
    if (isPositiveFiniteHours(rawHours, 2)) {
      candidate = encodeRotationKey({ topology: "main_backup", shift_hours: [rawHours[0]!, rawHours[1]!] });
    }
  } else if (result.rotation.profile === "generic_abc" && result.rotation.shifts.length === 3) {
    if (isPositiveFiniteHours(rawHours, 3)) {
      candidate = encodeRotationKey({ topology: "abc", shift_hours: [rawHours[0]!, rawHours[1]!, rawHours[2]!] });
    }
  } else if (
    isRotationProfile(result.rotation.profile)
    && result.rotation.profile !== "generic_main_backup"
    && result.rotation.profile !== "generic_abc"
  ) {
    candidate = result.rotation.profile;
  }
  if (!candidate) return undefined;
  const decoded = decodeRotationKey(candidate);
  if (!decoded) return undefined;
  if (!isValidRotationTimingOutput({
    rotation: result.rotation as unknown as Record<string, unknown>,
    requested: decoded,
    profile: result.profile,
    topLevelMode: result.rotation.rotation_mode,
    allowLegacyProfileAlias: true,
  })) {
    return undefined;
  }
  if (result.maa.plans.length !== result.rotation.shifts.length) {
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
  const rotationProfile = normalizeRotationProfile(value.rotationProfile);
  const explicitSelection =
    typeof value.rotationSelection === "string" && decodeRotationKey(value.rotationSelection) !== null
      ? value.rotationSelection
      : undefined;
  const customRotation = normalizeStoredCustomRotation(value.customRotation);
  const result = hasLegacySklandIdentity
    ? null
    : normalizePersistedPlanData(
      value.result,
      explicitSelection ?? rotationProfile,
      explicitSelection !== undefined ? { requestedRotation: explicitSelection } : {},
    );
  const rawHours = rawShiftDurationsFromResult(value.result);
  const hasCompleteRawDurations = Boolean(
    rawHours
    && isPositiveFiniteHours(rawHours, rawHours.length),
  );
  const rawInferredFlag = typeof value.inferredShiftDurations === "boolean"
    ? value.inferredShiftDurations
    : undefined;
  const isAmbiguousLegacyV5GenericDurations = Boolean(
    value.version === 5
    && explicitSelection === undefined
    && rawInferredFlag === undefined
    && result
    && isAmbiguousLegacyGenericResult(result),
  );
  const isKnownInferred = Boolean(
    result
    && (rawInferredFlag === true || !hasCompleteRawDurations),
  );
  const canDeriveSelection = Boolean(
    explicitSelection === undefined
    && result
    && !isKnownInferred
    && (rawInferredFlag === false || !isAmbiguousLegacyV5GenericDurations),
  );
  const rotationSelection = explicitSelection
    ?? (canDeriveSelection
      ? deriveSelectionFromValidResult(result!, rotationProfile, value.result)
      : undefined);
  const inferredShiftDurations: boolean | undefined =
    result
      ? isKnownInferred
        ? true
        : explicitSelection === undefined && rawInferredFlag === false && rotationSelection === undefined
          ? false
          : undefined
      : undefined;
  const shiftDurationProvenance: ShiftDurationProvenance | undefined =
    result
      ? isKnownInferred
        ? "inferred"
        : explicitSelection === undefined && rotationSelection === undefined
          ? isAmbiguousLegacyV5GenericDurations || rawInferredFlag === undefined
            ? "legacy_unknown"
            : "original"
          : undefined
      : undefined;
  if (result) {
    resultProvenance.set(result, shiftDurationProvenance ?? "original");
  }
  const layoutDirty = Boolean(value.layoutDirty);
  const normalizedSession: PersistedSessionWithProvenanceHost = {
    version: 5,
    savedAt: new Date(savedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    presetLabel:
      typeof value.presetLabel === "string"
        ? value.presetLabel
        : isObject(value.preset) && typeof value.preset.label === "string"
          ? value.preset.label
          : layout.template,
    layout: structuredClone(layout),
    operbox: operbox ? structuredClone(operbox) : null,
    sourceName: boxSource === "skland" ? SKLAND_SOURCE_NAME : rawSourceName,
    boxSource,
    layoutDirty,
    layoutSource: value.layoutSource === "skland" || value.layoutSource === "local"
      ? value.layoutSource
      : boxSource === "skland" && !layoutDirty
        ? "skland"
        : "local",
    localLayoutBackup: localLayoutBackup ? structuredClone(localLayoutBackup) : null,
    rotationProfile,
    ...(rotationSelection !== undefined ? { rotationSelection } : {}),
    ...(inferredShiftDurations !== undefined ? { inferredShiftDurations } : {}),
    ...(shiftDurationProvenance !== undefined ? { shiftDurationProvenance } : {}),
    ...(result
      ? {
          [PROVENANCE_RESULT]: {
            result,
            inferredShiftDurations,
            shiftDurationProvenance,
          },
        }
      : {}),
    customRotation,
    fiammettaEnabled: Boolean(value.fiammettaEnabled),
    result,
    activeShift: clampActiveShift(value.activeShift, result),
  };
  return normalizedSession;
}

/** 自定义时长只接受形状与班次数合法的记录；否则退回默认值。 */
function normalizeStoredCustomRotation(value: unknown): CustomRotation {
  if (!isObject(value)) return DEFAULT_CUSTOM_ROTATION;
  const topology = value.topology === "main_backup" || value.topology === "abc" ? value.topology : null;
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

function isShiftDurationProvenance(value: unknown): value is ShiftDurationProvenance {
  return value === "original" || value === "inferred" || value === "legacy_unknown";
}

export function persistSession(
  storage: StorageLike,
  input: PersistSessionInput,
  now = Date.now()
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
  const {
    inferredShiftDurations: inputInferred,
    shiftDurationProvenance: inputProvenance,
    replacementShiftDurationProvenance: replacementProvenance,
    [PROVENANCE_RESULT]: inputProvenanceHost,
    ...restInput
  } = input as PersistSessionInput & { [PROVENANCE_RESULT]?: ProvenanceHostRecord };
  const rawHours = rawShiftDurationsFromResult(input.result);
  const hasCompleteRawDurations = Boolean(
    rawHours
    && isPositiveFiniteHours(rawHours, rawHours.length),
  );
  const recordedProvenance = input.result ? resultProvenance.get(input.result) : undefined;
  const isReplacedSpreadResult =
    inputProvenanceHost !== undefined && inputProvenanceHost.result !== input.result;
  const didOverrideSpreadProvenanceOnly = Boolean(
    !isReplacedSpreadResult
    && inputProvenanceHost !== undefined
    && isShiftDurationProvenance(inputProvenance)
    && inputProvenance !== inputProvenanceHost.shiftDurationProvenance
    && inputInferred === inputProvenanceHost.inferredShiftDurations,
  );
  const effectiveInputInferred =
    (isReplacedSpreadResult && inputInferred === inputProvenanceHost.inferredShiftDurations)
    || didOverrideSpreadProvenanceOnly
      ? undefined
      : inputInferred;
  const effectiveInputProvenance =
    isReplacedSpreadResult && inputProvenance === inputProvenanceHost.shiftDurationProvenance
      ? undefined
      : inputProvenance;
  const explicitReplacementProvenance = isShiftDurationProvenance(replacementProvenance)
    ? replacementProvenance
    : undefined;

  let resolvedResultProvenance: ShiftDurationProvenance | undefined;
  if (result) {
    if (!hasCompleteRawDurations) {
      resolvedResultProvenance = "inferred";
    } else if (explicitReplacementProvenance !== undefined) {
      resolvedResultProvenance = explicitReplacementProvenance;
    } else if (recordedProvenance !== undefined) {
      if (effectiveInputInferred === true) {
        resolvedResultProvenance = "inferred";
      } else if (effectiveInputInferred === false) {
        resolvedResultProvenance = "original";
      } else if (effectiveInputProvenance !== undefined) {
        resolvedResultProvenance = effectiveInputProvenance;
      } else {
        resolvedResultProvenance = recordedProvenance;
      }
    } else if (
      effectiveInputInferred === true
      || (effectiveInputProvenance === "inferred" && effectiveInputInferred !== false)
    ) {
      resolvedResultProvenance = "inferred";
    } else if (
      effectiveInputInferred === undefined
      && effectiveInputProvenance === "legacy_unknown"
    ) {
      resolvedResultProvenance = "legacy_unknown";
    } else {
      resolvedResultProvenance = "original";
    }
  }

  const hasNonNullInputResult = input.result !== null && input.result !== undefined;
  const hasInheritedSpreadProvenanceOnly =
    !isReplacedSpreadResult
    && inputProvenanceHost !== undefined
    && inputProvenance === inputProvenanceHost.shiftDurationProvenance;
  const isExplicitLegacyUnknownDeclaration =
    explicitReplacementProvenance === "legacy_unknown"
    || (
      explicitReplacementProvenance === undefined
      && effectiveInputProvenance === "legacy_unknown"
      && !hasInheritedSpreadProvenanceOnly
    );

  if (
    (
      hasNonNullInputResult
      && hasExplicitSelection
      && isExplicitLegacyUnknownDeclaration
    )
    || (
      hasNonNullInputResult
      && explicitReplacementProvenance === undefined
      && isExplicitLegacyUnknownDeclaration
      && typeof effectiveInputInferred === "boolean"
    )
    || (
      result
      && isExplicitLegacyUnknownDeclaration
      && resolvedResultProvenance !== "legacy_unknown"
    )
    || (
      result
      && resolvedResultProvenance === "legacy_unknown"
      && !hasExplicitSelection
      && !isAmbiguousLegacyGenericResult(result)
      && deriveSelectionFromValidResult(result, normalizeRotationProfile(input.rotationProfile), result) !== undefined
    )
  ) {
    throw new Error(
      "Cannot persist shiftDurationProvenance 'legacy_unknown' when the stored V5 session would not preserve 'legacy_unknown' across reload.",
    );
  }

  let shiftDurationProvenance: ShiftDurationProvenance | undefined;
  let inferredShiftDurations: boolean | undefined;

  if (result && resolvedResultProvenance !== undefined) {
    if (resolvedResultProvenance === "inferred") {
      shiftDurationProvenance = "inferred";
      inferredShiftDurations = true;
    } else if (!hasExplicitSelection) {
      shiftDurationProvenance = resolvedResultProvenance;
      inferredShiftDurations =
        shiftDurationProvenance === "original"
          ? false
          : undefined;
    }
  }
  const value: PersistedSessionWithProvenanceHost = {
    ...restInput,
    localLayoutBackup: input.localLayoutBackup ? structuredClone(input.localLayoutBackup) : null,
    sourceName: input.boxSource === "skland" ? SKLAND_SOURCE_NAME : input.sourceName,
    version: 5,
    savedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    ...(inferredShiftDurations !== undefined ? { inferredShiftDurations } : {}),
    ...(shiftDurationProvenance !== undefined ? { shiftDurationProvenance } : {}),
    ...(result
      ? {
          [PROVENANCE_RESULT]: {
            result,
            inferredShiftDurations,
            shiftDurationProvenance,
          },
        }
      : {}),
    result,
    activeShift: clampActiveShift(input.activeShift, result),
  };
  storage.setItem(SESSION_KEY_V5, JSON.stringify(toStoredSession(value)));
  storage.removeItem(SESSION_KEY_V4);
  storage.removeItem(SESSION_KEY_V3);
  storage.removeItem(SESSION_KEY_V2);
  if (result && resolvedResultProvenance !== undefined) {
    const persistedProvenance = shiftDurationProvenance ?? "original";
    resultProvenance.set(result, persistedProvenance);
    const hasExplicitProvenanceOverride =
      explicitReplacementProvenance !== undefined
      || effectiveInputInferred !== undefined
      || (effectiveInputProvenance !== undefined && !hasInheritedSpreadProvenanceOnly);
    if (input.result && (!hasExplicitSelection || hasExplicitProvenanceOverride)) {
      resultProvenance.set(input.result, persistedProvenance);
    }
  }
  return value;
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
