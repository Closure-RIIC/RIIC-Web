import type {
  DebugBundle,
  BaseBlueprint,
  MaaJson,
  PlanApiResponse,
  PublicPlanData,
  RotationJson,
  UserProfile,
} from "@riic/arknights-domain/types";
import type {
  ManualEvaluateResponse,
  MoodSimulateResponse,
} from "@riic/contracts/solver-http";
import { stripInternalFields } from "@riic/arknights-domain/internal-field-safety";
import { sanitizeMaaJson } from "@riic/arknights-domain/maa-safety";
import { DEFAULT_ROTATION_PROFILE, decodeRotationKey } from "@riic/arknights-domain/rotation-settings";
import { isDebugToolsEnabled, PublicApiError } from "./api-contract.ts";
import { normalizeRotationResult, rotationFallbackProfile } from "@riic/arknights-domain/rotation-result";
import { parseTrainingAdviceReport } from "@riic/arknights-domain/training-advice-contract";
import { parseTrainingRoomSchedule } from "@riic/arknights-domain/training-room-contract";
import { applyDroneAllocationsToMaa, droneProductionForRotation, equivalentGoldForRotation } from "./drone-production.ts";

const PATH_SEPARATOR = /[/\\]+/g;
const SOLVER_DIAGNOSTIC_FIELDS = new Set([
  "solver",
  "plan_contract_sha256",
  "solver_executable_sha256",
]);

type PublicPlanOptions = {
  includeDebug?: boolean;
};

function safeDuration(value: unknown): number {
  const duration = Number(value);
  return Number.isFinite(duration) ? Math.max(0, duration) : 0;
}

export function safeDisplayName(value: unknown, fallback: string, maxLength = 80): string {
  const normalized = String(value ?? "")
    .split("")
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join("")
    .replace(PATH_SEPARATOR, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
  return normalized || fallback;
}

function sanitizeProfile(profile: UserProfile, layoutLabel: string, sourceName: string): UserProfile {
  const publicDomains = stripInternalFields(structuredClone(profile.domains));
  return {
    ...stripInternalFields(structuredClone(profile)),
    layout_label: safeDisplayName(layoutLabel, "当前布局"),
    operbox_label: safeDisplayName(sourceName, "已导入的干员数据"),
    baseline_label: "产品推荐基准",
    domains: publicDomains.map((domain) => ({
      ...domain,
      label: safeDisplayName(domain.label, "效率指标", 120),
    })),
  };
}

function stripSolverDiagnostics<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripSolverDiagnostics(item)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !SOLVER_DIAGNOSTIC_FIELDS.has(key.toLowerCase()))
        .map(([key, child]) => [key, stripSolverDiagnostics(child)])
    ) as T;
  }
  return value;
}

function sanitizeMaa(maa: MaaJson, layoutLabel: string): MaaJson {
  return {
    ...sanitizeMaaJson(maa),
    title: `可露希尔基建终端 · ${safeDisplayName(layoutLabel, "当前布局")}`,
  };
}

function sanitizePublicDebugBundle(
  debugBundle: DebugBundle | undefined
): Omit<DebugBundle, "solver"> | undefined {
  if (!debugBundle) return undefined;
  return stripSolverDiagnostics(structuredClone(debugBundle)) as Omit<DebugBundle, "solver">;
}

export function toPublicPlanData(
  result: PlanApiResponse & {
    rotation_mode?: RotationJson["rotation_mode"];
    daily_is_estimate?: boolean;
    maa_execution_complete?: boolean;
  },
  input: { layoutLabel: string; sourceName: string; layout?: BaseBlueprint; rotationKey?: string },
  requestId: string,
  options: PublicPlanOptions = {}
): PublicPlanData {
  if (!result.success || !result.profileJson || !result.maaJson || !result.rotationJson) {
    const message = result.error?.toLowerCase() ?? "";
    if (message.includes("timeout") || message.includes("超时")) {
      throw new PublicApiError("AIC-PLAN-3003");
    }
    if (message.includes("没有找到可运行") || message.includes("未找到可运行")) {
      throw new PublicApiError("AIC-PLAN-3001");
    }
    throw new PublicApiError("AIC-PLAN-3004");
  }

  let trainingAdvice: PublicPlanData["trainingAdvice"];
  if (result.trainingAdviceJson !== undefined) {
    try {
      trainingAdvice = parseTrainingAdviceReport(result.trainingAdviceJson);
    } catch (error) {
      throw new PublicApiError("AIC-PLAN-3004", { cause: error });
    }
  }

  let trainingRoom: PublicPlanData["trainingRoom"];
  if (result.trainingRoomJson !== undefined) {
    try {
      trainingRoom = parseTrainingRoomSchedule(result.trainingRoomJson, result.maaJson);
    } catch (error) {
      throw new PublicApiError("AIC-PLAN-3004", { cause: error });
    }
  }

  const decodedKey = input.rotationKey ? decodeRotationKey(input.rotationKey) : null;
  const fallbackDurations = decodedKey && typeof decodedKey !== "string" ? [...decodedKey.shift_hours] : undefined;
  const requestedProfile = decodedKey === "auto" || (decodedKey && typeof decodedKey !== "string" && decodedKey.topology === "auto")
    ? "auto"
    : typeof decodedKey === "string"
      ? decodedKey
      : undefined;
  const rawRotationSource = result.rotationJson as unknown as Record<string, unknown>;
  const enrichedRotationSource = {
    ...rawRotationSource,
    ...(rawRotationSource.rotation_mode === undefined && result.rotation_mode !== undefined
      ? { rotation_mode: result.rotation_mode }
      : {}),
    ...(rawRotationSource.daily_is_estimate === undefined && result.daily_is_estimate !== undefined
      ? { daily_is_estimate: result.daily_is_estimate }
      : {}),
    ...(rawRotationSource.maa_execution_complete === undefined && result.maa_execution_complete !== undefined
      ? { maa_execution_complete: result.maa_execution_complete }
      : {}),
  };

  const normalizedRotation = normalizeRotationResult({
    source: enrichedRotationSource,
    profile: result.profileJson,
    fallbackProfile: requestedProfile ?? rotationFallbackProfile(result.profileJson, DEFAULT_ROTATION_PROFILE),
    fallbackDurations,
  });
  if (input.layout && normalizedRotation.daily.production) {
    normalizedRotation.daily.production.equivalent_gold = equivalentGoldForRotation(normalizedRotation);
    normalizedRotation.daily.drone_production = droneProductionForRotation({
      layout: input.layout,
      maa: result.maaJson,
      rotation: normalizedRotation,
    });
  }
  const maaWithDrones = input.layout
    ? applyDroneAllocationsToMaa({ layout: input.layout, maa: result.maaJson, rotation: normalizedRotation })
    : result.maaJson;
  const data: PublicPlanData = {
    profile: sanitizeProfile(result.profileJson, input.layoutLabel, input.sourceName),
    maa: sanitizeMaa(maaWithDrones, input.layoutLabel),
    ...(trainingRoom ? { trainingRoom } : {}),
    ...(trainingAdvice ? { trainingAdvice } : {}),
    rotation: normalizedRotation,
    durationMs: safeDuration(result.durationMs),
    diagnosticId: result.runId ?? requestId,
  };

  if (options.includeDebug && isDebugToolsEnabled()) {
    data.debug = {
      command: result.command,
      stdout: result.stdout,
      stderr: result.stderr,
      debugBundle: sanitizePublicDebugBundle(result.debugBundle),
    };
  }
  return data;
}

export function toPublicManualEvaluateData(response: ManualEvaluateResponse): ManualEvaluateResponse {
  const sanitized = stripSolverDiagnostics(stripInternalFields(structuredClone(response)));
  return {
    daily: sanitized.daily,
    drone_accounting: sanitized.drone_accounting,
    effective_dorm_locks: Array.isArray(sanitized.effective_dorm_locks) ? [...sanitized.effective_dorm_locks] : [],
    elapsed_ms: safeDuration(sanitized.elapsed_ms),
    maa_lossy_notes: Array.isArray(sanitized.maa_lossy_notes) ? [...sanitized.maa_lossy_notes] : [],
    maa_plan: sanitizeMaaJson(response.maa_plan as unknown as MaaJson) as unknown as ManualEvaluateResponse["maa_plan"],
    ...(Array.isArray(response.maa_plans_by_cycle)
      ? {
          maa_plans_by_cycle: response.maa_plans_by_cycle.map(
            (plan) => sanitizeMaaJson(plan as unknown as MaaJson) as unknown as ManualEvaluateResponse["maa_plan"],
          ),
        }
      : {}),
    mode: sanitized.mode,
    rooms_by_shift: sanitized.rooms_by_shift,
    shifts: sanitized.shifts,
    warnings: Array.isArray(sanitized.warnings) ? sanitized.warnings : [],
  };
}

export function toPublicMoodSimulateData(response: MoodSimulateResponse): MoodSimulateResponse {
  const sanitized = stripSolverDiagnostics(stripInternalFields(structuredClone(response)));
  return {
    breakpoints: sanitized.breakpoints,
    cycle_ends: sanitized.cycle_ends,
    effective_dorm_locks: Array.isArray(sanitized.effective_dorm_locks) ? [...sanitized.effective_dorm_locks] : [],
    elapsed_ms: safeDuration(sanitized.elapsed_ms),
    events: sanitized.events,
    idle_candidates: sanitized.idle_candidates,
    input_version: sanitized.input_version,
    names: sanitized.names,
    points: sanitized.points,
    segments: sanitized.segments,
    total_hours: sanitized.total_hours,
    warnings: Array.isArray(sanitized.warnings) ? sanitized.warnings : [],
  };
}
