import "@tanstack/react-start/server-only";

import type { AppErrorCode } from "@riic/arknights-domain/types";
import { failureResponse, PublicApiError } from "@riic/platform-server/api-contract";

type RejectionSampleWindow = {
  windowStartMs: number;
  loggedInWindow: number;
  suppressedInWindow: number;
};

type RejectionLogState = {
  windows: Map<string, RejectionSampleWindow>;
};

const SAMPLE_WINDOW_MS = 5_000;
const MAX_LOGS_PER_WINDOW = 10;
const MAX_SAMPLER_KEYS = 128;

const logGlobal = globalThis as typeof globalThis & { __aicMcpRejectionLogState?: RejectionLogState };

function getRejectionLogState(): RejectionLogState {
  if (!logGlobal.__aicMcpRejectionLogState || !logGlobal.__aicMcpRejectionLogState.windows) {
    logGlobal.__aicMcpRejectionLogState = { windows: new Map() };
  }
  return logGlobal.__aicMcpRejectionLogState;
}

export function resetMcpFailureLogState(): void {
  getRejectionLogState().windows.clear();
}

function logSampledClientRejection(
  known: PublicApiError,
  requestId: string,
  route: string,
  startedAt: number,
  sink: (line: string) => void = (line) => { console.warn(line); },
): boolean {
  const now = Date.now();
  const state = getRejectionLogState();
  const key = `${route}|${known.code}`;
  let entry = state.windows.get(key);

  if (!entry) {
    if (state.windows.size >= MAX_SAMPLER_KEYS) {
      const oldest = state.windows.keys().next().value;
      if (oldest !== undefined) state.windows.delete(oldest);
    }
    entry = { windowStartMs: now, loggedInWindow: 0, suppressedInWindow: 0 };
    state.windows.set(key, entry);
  } else if (now - entry.windowStartMs >= SAMPLE_WINDOW_MS) {
    if (entry.suppressedInWindow > 0) {
      sink(JSON.stringify({
        level: "warn",
        event: "mcp_api_rejection_summary",
        route,
        code: known.code,
        status: known.status,
        suppressedCount: entry.suppressedInWindow,
        windowMs: now - entry.windowStartMs,
      }));
    }
    entry.windowStartMs = now;
    entry.loggedInWindow = 0;
    entry.suppressedInWindow = 0;
  }

  if (entry.loggedInWindow >= MAX_LOGS_PER_WINDOW) {
    entry.suppressedInWindow += 1;
    return false;
  }

  entry.loggedInWindow += 1;
  sink(JSON.stringify({
    level: "warn",
    event: "mcp_api_rejected",
    requestId,
    route,
    code: known.code,
    status: known.status,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
  }));
  return true;
}

/**
 * Open API (/api/v1/*) failure response helper.
 * - Preserves the exact public JSON error envelope and HTTP headers.
 * - Delegates all 5xx server/upstream faults to standard failureResponse() so full
 *   diagnostics and disk archival remain 100% intact.
 * - For expected high-frequency 4xx rejections (401/403/404/405/429, e.g. invalid keys,
 *   rate limits, or emergency kill-switch), avoids synchronous diagnostic disk writes and
 *   applies per-(route, code) log sampling so traffic floods cannot starve the event loop
 *   or degrade core site/admin routes.
 */
export function mcpFailureResponse(
  error: unknown,
  requestId: string,
  route: string,
  startedAt: number,
  fallback: AppErrorCode = "AIC-SYS-5000",
  request?: Request,
  options: { logSink?: (line: string) => void } = {},
): Response {
  const known = error instanceof PublicApiError ? error : new PublicApiError(fallback, { cause: error });
  if (known.status >= 500) {
    return failureResponse(known, requestId, route, startedAt, fallback, request);
  }

  logSampledClientRejection(known, requestId, route, startedAt, options.logSink);

  const headers: Record<string, string> = {
    "X-Request-Id": requestId,
    "Cache-Control": "private, no-store",
  };
  if (known.retryAfter) {
    headers["Retry-After"] = String(known.retryAfter);
  }

  return Response.json(
    {
      success: false,
      error: {
        code: known.code,
        message: known.message,
        requestId,
        retryable: known.retryable,
        ...(known.retryAfter ? { retryAfterSeconds: known.retryAfter } : {}),
        ...(known.fieldErrors?.length ? { fieldErrors: known.fieldErrors } : {}),
      },
    },
    { status: known.status, headers },
  );
}
