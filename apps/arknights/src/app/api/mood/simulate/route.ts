import { validateLayoutJson } from "@riic/arknights-domain/layout-validation";
import { assertOperbox } from "@riic/arknights-domain/operbox";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type ContractScheduleExportShiftInput,
  type DormSlotLockInput,
  type MoodSimulateRequest,
} from "@riic/contracts/solver-http";
import {
  assertNoLegacyProtocolFields,
  assertPlanCollectionLimits,
  assertSameOrigin,
  createRequestId,
  enforceRateLimit,
  failureResponse,
  PublicApiError,
  readJsonBody,
  requestClientIp,
  successResponse,
} from "@riic/platform-server/api-contract";
import { requireWebsiteSession } from "@riic/platform-server/auth/authorization";
import { localTestSession } from "@riic/platform-server/auth/local-test-account";
import { simulateMoodWithBackend } from "@riic/platform-server/infra";
import { assertUniqueOperboxIdentities } from "@riic/platform-server/plan-solver-input";

const activeMoodSimulations = new Set<string>();

export function resetMoodSimulateConcurrencyForTests(): void {
  activeMoodSimulations.clear();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
    const session = localTestSession(request) ?? await requireWebsiteSession(request);
    if (!session?.user?.id) {
      throw new PublicApiError("AIC-AUTH-2008", {
        message: "请登录网站账号后再使用心情模拟。",
      });
    }
    enforceRateLimit("mood-simulate", requestClientIp(request), 60, 60_000);

    const body = await readJsonBody(request, 2 * 1024 * 1024) as {
      contract_version?: unknown;
      cycles?: unknown;
      dorm_locks?: unknown;
      dorm_slot_locks?: unknown;
      fiammetta_enabled?: unknown;
      fiammetta_rules?: unknown;
      idle_enabled?: unknown;
      idle_rules?: unknown;
      input_version?: unknown;
      layout?: BaseBlueprint;
      operbox?: OperBoxEntry[];
      schedule_mode?: unknown;
      shifts?: unknown;
    } | null;
    if (!body) {
      throw new PublicApiError("AIC-REQ-1001");
    }
    assertNoLegacyProtocolFields(body);

    if (typeof body.input_version !== "string" || body.input_version.trim().length === 0) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "input_version",
          code: "invalid_input_version",
          message: "input_version 必须是非空字符串。",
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
    assertPlanCollectionLimits(operbox.length, body.layout.rooms.length, "mood-simulate");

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
    if (body.fiammetta_enabled !== undefined && typeof body.fiammetta_enabled !== "boolean") {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "fiammetta_enabled",
          code: "invalid_fiammetta_enabled",
          message: "fiammetta_enabled 必须是布尔值。",
        }],
      });
    }
    if (body.idle_enabled !== undefined && typeof body.idle_enabled !== "boolean") {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "idle_enabled",
          code: "invalid_idle_enabled",
          message: "idle_enabled 必须是布尔值。",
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
    const dormSlotLocks = validateDormSlotLocks(body.dorm_slot_locks, shifts.length);
    if (body.schedule_mode !== undefined && body.schedule_mode !== null && body.schedule_mode !== "sequential" && body.schedule_mode !== "period") {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "schedule_mode",
          code: "invalid_schedule_mode",
          message: "schedule_mode 必须是 \"sequential\" 或 \"period\"。",
        }],
      });
    }
    if (body.fiammetta_rules !== undefined && !isPlainRecord(body.fiammetta_rules)) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "fiammetta_rules",
          code: "invalid_fiammetta_rules",
          message: "fiammetta_rules 必须是对象。",
        }],
      });
    }
    if (body.idle_rules !== undefined && !isPlainRecord(body.idle_rules)) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "idle_rules",
          code: "invalid_idle_rules",
          message: "idle_rules 必须是对象。",
        }],
      });
    }

    const requestPayload: MoodSimulateRequest = {
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      input_version: body.input_version.trim(),
      layout: body.layout as unknown as MoodSimulateRequest["layout"],
      operbox: operbox as unknown as MoodSimulateRequest["operbox"],
      shifts,
      ...(typeof body.cycles === "number" ? { cycles: body.cycles } : {}),
      ...(Array.isArray(body.dorm_locks) ? { dorm_locks: body.dorm_locks } : {}),
      ...(dormSlotLocks?.length ? { dorm_slot_locks: dormSlotLocks } : {}),
      ...(typeof body.fiammetta_enabled === "boolean" ? { fiammetta_enabled: body.fiammetta_enabled } : {}),
      ...(isPlainRecord(body.fiammetta_rules) ? { fiammetta_rules: body.fiammetta_rules as MoodSimulateRequest["fiammetta_rules"] } : {}),
      ...(typeof body.idle_enabled === "boolean" ? { idle_enabled: body.idle_enabled } : {}),
      ...(isPlainRecord(body.idle_rules) ? { idle_rules: body.idle_rules as MoodSimulateRequest["idle_rules"] } : {}),
      ...(body.schedule_mode !== undefined ? { schedule_mode: body.schedule_mode as MoodSimulateRequest["schedule_mode"] } : {}),
    };

    const userId = session.user.id;
    if (activeMoodSimulations.size >= 4 || activeMoodSimulations.has(userId)) {
      throw new PublicApiError("AIC-PLAN-3002", { retryAfter: 1 });
    }
    activeMoodSimulations.add(userId);
    try {
      const result = await simulateMoodWithBackend(requestPayload, { signal: request.signal });
      return successResponse(result, requestId);
    } finally {
      activeMoodSimulations.delete(userId);
    }
  } catch (error) {
    return failureResponse(error, requestId, "/api/mood/simulate", startedAt, "AIC-SYS-5000", request);
  }
}
