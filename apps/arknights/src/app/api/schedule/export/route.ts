import { validateLayoutJson } from "@riic/arknights-domain/layout-validation";
import type { BaseBlueprint } from "@riic/arknights-domain/types";
import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type ContractRotationMode,
  type ContractScheduleExportOptions,
  type ContractScheduleExportShiftInput,
  type ContractScheduleImportContext,
  type DormSlotLockInput,
  type ManualScheduleMode,
  type ScheduleExportRequest,
  type ScheduleExportSourceKind,
  type ScheduleExternalFormat,
} from "@riic/contracts/solver-http";
import {
  assertNoLegacyProtocolFields,
  assertSameOrigin,
  createRequestId,
  enforceRateLimit,
  failureResponse,
  PublicApiError,
  readJsonBody,
  requestClientIp,
  successResponse,
} from "@riic/platform-server/api-contract";
import { exportScheduleWithBackend } from "@riic/platform-server/infra";
import { toPublicScheduleExportData } from "@riic/platform-server/public-plan";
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

function validateDormSlotLocks(value: unknown, shiftCount: number): DormSlotLockInput[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 256) {
    throw new PublicApiError("AIC-REQ-1001", {
      fieldErrors: [{
        path: "dorm_slot_locks",
        code: "invalid_dorm_slot_locks",
        message: "dorm_slot_locks 必须是长度不超过 256 的数组。",
      }],
    });
  }
  const normalized: DormSlotLockInput[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isPlainRecord(entry)) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: `dorm_slot_locks.${index}`,
          code: "invalid_dorm_slot_lock",
          message: "槽位锁项必须是对象。",
        }],
      });
    }
    if (typeof entry.room_id !== "string" || entry.room_id.trim().length === 0) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: `dorm_slot_locks.${index}.room_id`,
          code: "invalid_dorm_slot_lock_room",
          message: "room_id 必须是非空字符串。",
        }],
      });
    }
    if (typeof entry.slot_index !== "number" || !Number.isInteger(entry.slot_index) || entry.slot_index < 0) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: `dorm_slot_locks.${index}.slot_index`,
          code: "invalid_dorm_slot_lock_slot",
          message: "slot_index 必须是非负整数。",
        }],
      });
    }
    if (typeof entry.from_shift !== "number" || !Number.isInteger(entry.from_shift) || entry.from_shift < 0 || entry.from_shift >= shiftCount) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: `dorm_slot_locks.${index}.from_shift`,
          code: "invalid_dorm_slot_lock_shift",
          message: "from_shift 必须在有效班次索引范围内。",
        }],
      });
    }
    let operator: string | null = null;
    if (entry.operator !== undefined && entry.operator !== null) {
      if (typeof entry.operator !== "string" || entry.operator.trim().length === 0) {
        throw new PublicApiError("AIC-REQ-1001", {
          fieldErrors: [{
            path: `dorm_slot_locks.${index}.operator`,
            code: "invalid_dorm_slot_lock_operator",
            message: "operator 必须是非空字符串或 null（空床锁）。",
          }],
        });
      }
      operator = entry.operator.trim();
    }
    normalized.push({
      room_id: entry.room_id.trim(),
      slot_index: entry.slot_index,
      from_shift: entry.from_shift,
      operator,
    });
  }
  return normalized;
}

export async function POST(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    enforceRateLimit("schedule-export", requestClientIp(request), 60, 60_000);

    const body = await readJsonBody(request, 2 * 1024 * 1024) as {
      active_shift?: unknown;
      contract_version?: unknown;
      cycles?: unknown;
      dorm_locks?: unknown;
      dorm_slot_locks?: unknown;
      execution_complete?: unknown;
      export_cycle?: unknown;
      fiammetta_enabled?: unknown;
      import_context?: unknown;
      layout?: BaseBlueprint;
      options?: unknown;
      preserve_fresh_candidates?: unknown;
      profile_key?: unknown;
      rotation_mode?: unknown;
      schedule_mode?: unknown;
      shifts?: unknown;
      source_kind?: unknown;
      start_time?: unknown;
      target_format?: unknown;
    } | null;
    if (!body) {
      throw new PublicApiError("AIC-REQ-1001");
    }
    assertNoLegacyProtocolFields(body);

    const targetFormat: ScheduleExternalFormat | null =
      body.target_format === "maa" || body.target_format === "mower"
        ? body.target_format
        : null;
    if (!targetFormat) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "target_format",
          code: "invalid_target_format",
          message: "target_format 必须是 \"maa\" 或 \"mower\"。",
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
    const shifts = validateShifts(body.shifts);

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
    if (body.export_cycle !== undefined && body.export_cycle !== null) {
      if (typeof body.export_cycle !== "number" || !Number.isInteger(body.export_cycle) || body.export_cycle < 0 || body.export_cycle > 6) {
        throw new PublicApiError("AIC-REQ-1001", {
          fieldErrors: [{
            path: "export_cycle",
            code: "invalid_export_cycle",
            message: "export_cycle 必须是 0 到 6 之间的整数。",
          }],
        });
      }
    }
    if (body.active_shift !== undefined && body.active_shift !== null) {
      if (typeof body.active_shift !== "number" || !Number.isInteger(body.active_shift) || body.active_shift < 0) {
        throw new PublicApiError("AIC-REQ-1001", {
          fieldErrors: [{
            path: "active_shift",
            code: "invalid_active_shift",
            message: "active_shift 必须是非负整数。",
          }],
        });
      }
    }
    if (
      body.schedule_mode !== undefined
      && body.schedule_mode !== null
      && body.schedule_mode !== "sequential"
      && body.schedule_mode !== "period"
    ) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "schedule_mode",
          code: "invalid_schedule_mode",
          message: "schedule_mode 必须是 \"sequential\" 或 \"period\"。",
        }],
      });
    }
    if (
      body.source_kind !== undefined
      && body.source_kind !== "calculator"
      && body.source_kind !== "manual"
    ) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "source_kind",
          code: "invalid_source_kind",
          message: "source_kind 必须是 \"calculator\" 或 \"manual\"。",
        }],
      });
    }
    if (
      body.rotation_mode !== undefined
      && body.rotation_mode !== "auto_rotation"
      && body.rotation_mode !== "timed"
      && body.rotation_mode !== "manual"
    ) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "rotation_mode",
          code: "invalid_rotation_mode",
          message: "rotation_mode 无效。",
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
    if (body.execution_complete !== undefined && body.execution_complete !== null && typeof body.execution_complete !== "boolean") {
      throw new PublicApiError("AIC-REQ-1001");
    }
    if (body.fiammetta_enabled !== undefined && typeof body.fiammetta_enabled !== "boolean") {
      throw new PublicApiError("AIC-REQ-1001");
    }
    if (body.preserve_fresh_candidates !== undefined && typeof body.preserve_fresh_candidates !== "boolean") {
      throw new PublicApiError("AIC-REQ-1001");
    }
    if (body.import_context !== undefined && body.import_context !== null && !isPlainRecord(body.import_context)) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "import_context",
          code: "invalid_import_context",
          message: "import_context 必须是对象或 null。",
        }],
      });
    }
    if (body.options !== undefined && !isPlainRecord(body.options)) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "options",
          code: "invalid_options",
          message: "options 必须是对象。",
        }],
      });
    }
    if (body.options?.include_preset_queue !== undefined && typeof body.options.include_preset_queue !== "boolean") {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "options.include_preset_queue",
          code: "invalid_include_preset_queue",
          message: "include_preset_queue 必须是布尔值。",
        }],
      });
    }
    if (body.profile_key !== undefined && body.profile_key !== null && typeof body.profile_key !== "string") {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "profile_key",
          code: "invalid_profile_key",
          message: "profile_key 必须是字符串或 null。",
        }],
      });
    }
    const dormSlotLocks = validateDormSlotLocks(body.dorm_slot_locks, shifts.length);
    const normalizedStartTime = normalizeStartTimeForSolver(body.start_time);

    const requestPayload: ScheduleExportRequest = {
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      layout: body.layout as unknown as ScheduleExportRequest["layout"],
      shifts,
      target_format: targetFormat,
      ...(body.active_shift !== undefined ? { active_shift: body.active_shift as number | null } : {}),
      ...(body.cycles !== undefined ? { cycles: body.cycles as number | null } : {}),
      ...(Array.isArray(body.dorm_locks) ? { dorm_locks: body.dorm_locks } : {}),
      ...(dormSlotLocks?.length ? { dorm_slot_locks: dormSlotLocks } : {}),
      ...(body.execution_complete !== undefined ? { execution_complete: body.execution_complete as boolean | null } : {}),
      ...(body.export_cycle !== undefined ? { export_cycle: body.export_cycle as number | null } : {}),
      ...(typeof body.fiammetta_enabled === "boolean" ? { fiammetta_enabled: body.fiammetta_enabled } : {}),
      ...(body.import_context !== undefined ? { import_context: body.import_context as ContractScheduleImportContext | null } : {}),
      ...(body.options !== undefined ? { options: body.options as ContractScheduleExportOptions } : {}),
      ...(typeof body.preserve_fresh_candidates === "boolean" ? { preserve_fresh_candidates: body.preserve_fresh_candidates } : {}),
      ...(body.profile_key !== undefined ? { profile_key: body.profile_key as string | null } : {}),
      ...(body.rotation_mode !== undefined ? { rotation_mode: body.rotation_mode as ContractRotationMode } : {}),
      ...(body.schedule_mode !== undefined ? { schedule_mode: body.schedule_mode as ManualScheduleMode | null } : {}),
      ...(body.source_kind !== undefined ? { source_kind: body.source_kind as ScheduleExportSourceKind } : {}),
      start_time: normalizedStartTime,
    };

    const rawResponse = await exportScheduleWithBackend(requestPayload, { signal: request.signal });
    return successResponse(toPublicScheduleExportData(rawResponse, requestPayload.options?.include_preset_queue), requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/schedule/export", startedAt, "AIC-SYS-5000", request);
  }
}
