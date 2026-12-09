import { validateLayoutJson } from "@riic/arknights-domain/layout-validation";
import { assertOperbox } from "@riic/arknights-domain/operbox";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type ContractScheduleExportShiftInput,
  type ManualEvaluateMode,
  type ManualEvaluateRequest,
} from "@riic/contracts/solver-http";
import {
  assertNoLegacyProtocolFields,
  assertPlanCollectionLimits,
  assertSameOrigin,
  createRequestId,
  failureResponse,
  PublicApiError,
  readJsonBody,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteSession } from "@riic/platform-server/auth/authorization";
import { localTestSession } from "@riic/platform-server/auth/local-test-account";
import { evaluateManualScheduleWithBackend } from "@riic/platform-server/infra";
import { assertUniqueOperboxIdentities } from "@riic/platform-server/plan-solver-input";
import { toPublicManualEvaluateData } from "@riic/platform-server/public-plan";
import { DEFAULT_MANUAL_SHIFT_START_TIME } from "../../../../manual-schedule-config.ts";

const START_TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeStartTimeForSolver(value: unknown): string {
  if (value === undefined || value === null) return DEFAULT_MANUAL_SHIFT_START_TIME;
  if (typeof value !== "string") {
    throw new PublicApiError("AIC-REQ-1001", {
      fieldErrors: [{
        path: "start_time",
        code: "invalid_start_time",
        message: "start_time 必须是字符串或 null。",
      }],
    });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return DEFAULT_MANUAL_SHIFT_START_TIME;
  if (!START_TIME_HHMM_RE.test(trimmed)) {
    throw new PublicApiError("AIC-REQ-1001", {
      fieldErrors: [{
        path: "start_time",
        code: "invalid_start_time",
        message: "start_time 必须是 HH:MM 格式（00:00–23:59）。",
      }],
    });
  }
  return trimmed;
}

function validateShifts(shifts: unknown): ContractScheduleExportShiftInput[] {
  if (!Array.isArray(shifts) || shifts.length === 0 || shifts.length > 64) {
    throw new PublicApiError("AIC-REQ-1001", {
      fieldErrors: [{
        path: "shifts",
        code: "invalid_shifts",
        message: "shifts 必须为 1 到 64 班的非空数组。",
      }],
    });
  }
  const normalized: ContractScheduleExportShiftInput[] = [];
  for (let index = 0; index < shifts.length; index += 1) {
    const entry = shifts[index];
    if (!isPlainRecord(entry)) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: `shifts.${index}`,
          code: "invalid_shift",
          message: "班次项必须是对象。",
        }],
      });
    }
    const duration = entry.duration_hours;
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0 || duration > 72) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: `shifts.${index}.duration_hours`,
          code: "invalid_shift_duration",
          message: "班次时长必须在 (0, 72] 小时之间。",
        }],
      });
    }
    if (entry.rooms !== undefined) {
      if (
        !Array.isArray(entry.rooms)
        || !entry.rooms.every((room) => isPlainRecord(room) && typeof room.room_id === "string")
      ) {
        throw new PublicApiError("AIC-REQ-1001", {
          fieldErrors: [{
            path: `shifts.${index}.rooms`,
            code: "invalid_shift_rooms",
            message: "班次房间排班必须是房间数组。",
          }],
        });
      }
    }
    normalized.push(entry as unknown as ContractScheduleExportShiftInput);
  }
  return normalized;
}

export async function POST(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    const session = localTestSession(request) ?? await requireWebsiteSession(request);
    if (!session?.user?.id) {
      throw new PublicApiError("AIC-AUTH-2008", {
        message: "请登录网站账号后再使用手排评估。",
      });
    }

    const body = await readJsonBody(request, 2 * 1024 * 1024) as {
      contract_version?: unknown;
      cycles?: unknown;
      dorm_locks?: unknown;
      external_operator_names?: unknown;
      fiammetta_enabled?: unknown;
      layout?: BaseBlueprint;
      mode?: unknown;
      operbox?: OperBoxEntry[];
      schedule_mode?: unknown;
      shifts?: unknown;
      start_time?: unknown;
    } | null;
    if (!body) {
      throw new PublicApiError("AIC-REQ-1001");
    }
    assertNoLegacyProtocolFields(body, ["export_cycle", "maa_title"]);

    const mode: ManualEvaluateMode | null = body.mode === "schedule" || body.mode === "efficiency"
      ? body.mode
      : null;
    if (!mode) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "mode",
          code: "invalid_mode",
          message: "mode 必须是 \"schedule\" 或 \"efficiency\"。",
        }],
      });
    }

    const layoutErrors = validateLayoutJson(body.layout);
    if (layoutErrors.length || !body.layout) {
      throw new PublicApiError("AIC-LAYOUT-1201", {
        fieldErrors: (layoutErrors.length ? layoutErrors : ["布局格式无效。"]).map((message) => ({
          path: "layout",
          code: "invalid_layout",
          message,
        })),
      });
    }

    if (!Array.isArray(body.operbox)) {
      throw new PublicApiError("AIC-BOX-1101", {
        fieldErrors: [{
          path: "operbox",
          code: "invalid_operbox",
          message: "干员数据需要是数组。",
        }],
      });
    }

    let operbox: OperBoxEntry[];
    try {
      operbox = assertOperbox(body.operbox);
      assertUniqueOperboxIdentities(body.operbox as OperBoxEntry[]);
    } catch (error) {
      throw new PublicApiError("AIC-BOX-1101", {
        fieldErrors: [{
          path: "operbox",
          code: "invalid_operbox_entry",
          message: error instanceof Error ? error.message : "干员数据包含无效记录。",
        }],
        cause: error,
      });
    }

    const shifts = validateShifts(body.shifts);
    assertPlanCollectionLimits(operbox.length, body.layout.rooms.length, "manual-evaluate");

    if (body.cycles !== undefined && body.cycles !== null) {
      if (typeof body.cycles !== "number" || !Number.isInteger(body.cycles) || body.cycles < 1 || body.cycles > 7) {
        throw new PublicApiError("AIC-REQ-1001", {
          fieldErrors: [{
            path: "cycles",
            code: "invalid_cycles",
            message: "cycles 必须是 1 到 7 之间的整数。",
          }],
        });
      }
    }
    if (body.schedule_mode !== undefined && body.schedule_mode !== null && body.schedule_mode !== "sequential" && body.schedule_mode !== "period") {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "schedule_mode",
          code: "invalid_schedule_mode",
          message: "schedule_mode 必须是 \"sequential\" 或 \"period\"。",
        }],
      });
    }
    if (body.fiammetta_enabled !== undefined && typeof body.fiammetta_enabled !== "boolean") {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "fiammetta_enabled",
          code: "invalid_fiammetta_enabled",
          message: "fiammetta_enabled 必须是布尔值。",
        }],
      });
    }
    if (body.dorm_locks !== undefined && (!Array.isArray(body.dorm_locks) || !body.dorm_locks.every((item) => typeof item === "string"))) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "dorm_locks",
          code: "invalid_dorm_locks",
          message: "dorm_locks 必须是字符串数组。",
        }],
      });
    }
    if (body.external_operator_names !== undefined && (!Array.isArray(body.external_operator_names) || !body.external_operator_names.every((item) => typeof item === "string"))) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "external_operator_names",
          code: "invalid_external_operator_names",
          message: "external_operator_names 必须是字符串数组。",
        }],
      });
    }

    const normalizedStartTime = normalizeStartTimeForSolver(body.start_time);

    const requestPayload: ManualEvaluateRequest = {
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      layout: body.layout as unknown as ManualEvaluateRequest["layout"],
      operbox: operbox as unknown as ManualEvaluateRequest["operbox"],
      mode,
      shifts,
      ...(body.cycles !== undefined ? { cycles: body.cycles } : {}),
      ...(Array.isArray(body.dorm_locks) ? { dorm_locks: body.dorm_locks } : {}),
      ...(Array.isArray(body.external_operator_names) ? { external_operator_names: body.external_operator_names } : {}),
      ...(typeof body.fiammetta_enabled === "boolean" ? { fiammetta_enabled: body.fiammetta_enabled } : {}),
      ...(body.schedule_mode !== undefined ? { schedule_mode: body.schedule_mode as ManualEvaluateRequest["schedule_mode"] } : {}),
      start_time: normalizedStartTime,
    };

    const rawResponse = await evaluateManualScheduleWithBackend(requestPayload, { signal: request.signal });
    return successResponse(toPublicManualEvaluateData(rawResponse), requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/manual/evaluate", startedAt, "AIC-SYS-5000", request);
  }
}
