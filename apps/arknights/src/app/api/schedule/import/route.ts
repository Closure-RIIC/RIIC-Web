import { validateLayoutJson } from "@riic/arknights-domain/layout-validation";
import { assertOperbox } from "@riic/arknights-domain/operbox";
import type { BaseBlueprint, OperBoxEntry } from "@riic/arknights-domain/types";
import {
  SOLVER_HTTP_CONTRACT_VERSION,
  type ScheduleImportFormatHint,
  type ScheduleImportRequest,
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
import { importScheduleWithBackend } from "@riic/platform-server/infra";
import { assertUniqueOperboxIdentities } from "@riic/platform-server/plan-solver-input";
import { toPublicScheduleImportData } from "@riic/platform-server/public-plan";

const MAX_IMPORT_BODY_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_RAW_TEXT_BYTES = 5 * 1024 * 1024;

export async function POST(request: Request) {
  const requestId = createRequestId();
  const startedAt = performance.now();
  try {
    assertSameOrigin(request);
    enforceRateLimit("schedule-import", requestClientIp(request), 60, 60_000);

    const body = await readJsonBody(request, MAX_IMPORT_BODY_BYTES) as {
      contract_version?: unknown;
      current_layout?: unknown;
      format_hint?: unknown;
      operbox?: unknown;
      raw_text?: unknown;
    } | null;
    if (!body) {
      throw new PublicApiError("AIC-REQ-1001");
    }
    assertNoLegacyProtocolFields(body);

    if (typeof body.raw_text !== "string" || body.raw_text.trim().length === 0) {
      throw new PublicApiError("AIC-REQ-1001", {
        fieldErrors: [{
          path: "raw_text",
          code: "invalid_raw_text",
          message: "raw_text 必须是非空排班文本。",
        }],
      });
    }
    if (Buffer.byteLength(body.raw_text, "utf8") > MAX_IMPORT_RAW_TEXT_BYTES) {
      throw new PublicApiError("AIC-REQ-1002", {
        fieldErrors: [{
          path: "raw_text",
          code: "raw_text_too_large",
          message: "排班文本大小不能超过 5 MiB。",
        }],
      });
    }

    let formatHint: ScheduleImportFormatHint | undefined;
    if (body.format_hint !== undefined && body.format_hint !== null) {
      if (body.format_hint !== "auto" && body.format_hint !== "maa" && body.format_hint !== "mower") {
        throw new PublicApiError("AIC-REQ-1001", {
          fieldErrors: [{
            path: "format_hint",
            code: "invalid_format_hint",
            message: "format_hint 必须是 \"auto\"、\"maa\" 或 \"mower\"。",
          }],
        });
      }
      formatHint = body.format_hint;
    }

    let currentLayout: BaseBlueprint | null | undefined;
    if (body.current_layout !== undefined) {
      if (body.current_layout === null) {
        currentLayout = null;
      } else {
        const layoutErrors = validateLayoutJson(body.current_layout);
        if (layoutErrors.length) {
          throw new PublicApiError("AIC-LAYOUT-1201", {
            fieldErrors: layoutErrors.map((message) => ({
              path: "current_layout",
              code: "invalid_layout",
              message,
            })),
          });
        }
        currentLayout = body.current_layout as BaseBlueprint;
      }
    }

    let operbox: OperBoxEntry[] | undefined;
    if (body.operbox !== undefined) {
      if (!Array.isArray(body.operbox)) {
        throw new PublicApiError("AIC-BOX-1101", {
          fieldErrors: [{ path: "operbox", code: "invalid_operbox", message: "干员数据需要是数组。" }],
        });
      }
      if (body.operbox.length > 1000) {
        throw new PublicApiError("AIC-BOX-1101", {
          fieldErrors: [{ path: "operbox", code: "invalid_operbox", message: "干员数据最多 1000 条记录。" }],
        });
      }
      if (body.operbox.length > 0) {
        try {
          operbox = assertOperbox(body.operbox);
          assertUniqueOperboxIdentities(
            body.operbox as Parameters<typeof assertUniqueOperboxIdentities>[0],
          );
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
      }
    }

    const requestPayload: ScheduleImportRequest = {
      contract_version: SOLVER_HTTP_CONTRACT_VERSION,
      raw_text: body.raw_text,
      ...(formatHint !== undefined ? { format_hint: formatHint } : {}),
      ...(currentLayout !== undefined ? { current_layout: currentLayout as ScheduleImportRequest["current_layout"] } : {}),
      ...(operbox !== undefined ? { operbox: operbox as ScheduleImportRequest["operbox"] } : {}),
    };

    const rawResponse = await importScheduleWithBackend(requestPayload, { signal: request.signal });
    return successResponse(toPublicScheduleImportData(rawResponse), requestId);
  } catch (error) {
    return failureResponse(error, requestId, "/api/schedule/import", startedAt, "AIC-SYS-5000", request);
  }
}
