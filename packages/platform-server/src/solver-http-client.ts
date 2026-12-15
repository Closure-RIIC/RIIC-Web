import {
  SOLVER_HTTP_API_VERSION,
  SOLVER_HTTP_CONTRACT_VERSION,
  SOLVER_SCHEDULE_MODEL,
  type ApiErrorResponse,
  type CapabilitiesResponse,
  type DormSlotLockInput,
  type HealthResponse,
  type JobStatusResponse,
  type JobSubmitRequest,
  type JobSubmitResponse,
  type ManualEvaluateRequest,
  type ManualEvaluateResponse,
  type ManualScheduleMode,
  type MoodSimulateRequest,
  type MoodSimulateResponse,
  type ScheduleExportRequest,
  type ScheduleExportResponse,
  type ScheduleImportRequest,
  type ScheduleImportResponse,
  type SolveRequest,
  type SolveResponse,
} from "@riic/contracts/solver-http";
import type { MoodSimulateV2Response } from "@riic/arknights-domain/mood-v2-contract";
import { resolveSolverBackendUrl } from "./runtime-data.ts";

export const SOLVER_FEATURE_MOOD_V2 = "mood_v2" as const;
export const SOLVER_FEATURE_DORM_SLOT_LOCKS_V1 = "dorm_slot_locks_v1" as const;

export function prepareDormSlotLocksForSolver<
  T extends {
    dorm_slot_locks?: DormSlotLockInput[];
    dorm_locks?: string[];
    cycles?: number | null;
    schedule_mode?: ManualScheduleMode | null;
  },
>(
  request: T,
  features: ReadonlySet<string>,
  options: { stripScheduleModeWhenUnsupported?: boolean } = {},
): T {
  if (features.has(SOLVER_FEATURE_DORM_SLOT_LOCKS_V1)) {
    return request;
  }

  const slotLocks = request.dorm_slot_locks;
  const effectiveCycles = typeof request.cycles === "number" && Number.isInteger(request.cycles) && request.cycles > 1
    ? request.cycles
    : 1;

  if (Array.isArray(slotLocks) && slotLocks.length > 0) {
    const legacyOperators = new Set<string>();
    for (const raw of request.dorm_locks ?? []) {
      const parts = raw.split(":");
      const operator = (parts.length >= 3 ? parts.slice(2).join(":") : parts.length === 2 ? parts[1] : parts[0])?.trim();
      if (operator) legacyOperators.add(operator);
    }

    for (const lock of slotLocks) {
      if (lock.operator == null) {
        throw new SolverHttpError({
          message: "当前求解器版本不支持空床位锁（缺少 dorm_slot_locks_v1 能力），请升级求解器后重试。",
          status: 422,
          code: "UNSUPPORTED_SOLVER_CAPABILITY",
          retryable: false,
        });
      }
      if (effectiveCycles > 1 && lock.from_shift > 0) {
        throw new SolverHttpError({
          message: "当前求解器版本不支持跨周期起效班次槽位锁（缺少 dorm_slot_locks_v1 能力），请升级求解器后重试。",
          status: 422,
          code: "UNSUPPORTED_SOLVER_CAPABILITY",
          retryable: false,
        });
      }
      if (effectiveCycles > 1 && request.schedule_mode === "sequential") {
        throw new SolverHttpError({
          message: "当前求解器版本不支持顺序模式下的多周期槽位锁（缺少 dorm_slot_locks_v1 能力），请升级求解器后重试。",
          status: 422,
          code: "UNSUPPORTED_SOLVER_CAPABILITY",
          retryable: false,
        });
      }
      if (!legacyOperators.has(lock.operator.trim())) {
        throw new SolverHttpError({
          message: "当前求解器版本不支持独立的宿舍槽位锁（缺少 dorm_slot_locks_v1 能力），请升级求解器后重试。",
          status: 422,
          code: "UNSUPPORTED_SOLVER_CAPABILITY",
          retryable: false,
        });
      }
    }
  }

  const next = { ...request };
  delete next.dorm_slot_locks;
  if (options.stripScheduleModeWhenUnsupported) {
    delete next.schedule_mode;
  }
  return next;
}

export class SolverHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;

  constructor(options: {
    message: string;
    status: number;
    code: string;
    retryable: boolean;
    cause?: unknown;
  }) {
    super(options.message, { cause: options.cause });
    this.name = "SolverHttpError";
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable;
  }
}

export type SolverHttpClientOptions = {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  defaultTimeoutMs?: number;
  jobPollIntervalMs?: number;
};

export type ExpectedJobIdentity = {
  clientJobKey: string;
  taskId?: string;
  attempt?: number;
};

type JobWaitOptions = {
  clientJobKey: string;
  expectedTaskId?: string;
  expectedAttempt?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  beforeSubmit?: () => Promise<void>;
  onSubmitted?: (job: JobSubmitResponse) => void | Promise<void>;
  onIdentityMismatch?: (jobId: string) => void;
  withCancellation?: (cancel: () => Promise<void>, jobId?: string) => Promise<void>;
};

type JobSource = { request: SolveRequest; resumeJobId?: never } | { resumeJobId: string; request?: never };

export type SolverResponseIdentity = {
  solverExecutableSha256: string | null;
  dataFingerprint: string | null;
  solverGitCommit: string | null;
};

export function isCrossProcessUniqueJobId(jobId: string): boolean {
  return /^job-[0-9a-f]{8,}-\d+$/i.test(jobId.trim());
}

function readSolverResponseIdentity(headers: Headers): SolverResponseIdentity {
  const rawSha = headers.get("x-solver-executable-sha256")?.trim() ?? "";
  const rawFp = headers.get("x-solver-data-fingerprint")?.trim() ?? "";
  const rawCommit = headers.get("x-solver-git-commit")?.trim() ?? "";
  return {
    solverExecutableSha256: /^[0-9a-f]{64}$/.test(rawSha) ? rawSha : null,
    dataFingerprint: rawFp.length > 0 ? rawFp : null,
    solverGitCommit: rawCommit.length > 0 ? rawCommit : null,
  };
}

export function parseClientJobKey(clientJobKey: string): { taskId: string; attempt: number } | null {
  const match = /^task:([^:]+):attempt:(\d+)$/.exec(clientJobKey.trim());
  if (!match) return null;
  const attempt = Number(match[2]);
  if (!Number.isSafeInteger(attempt) || attempt < 0) return null;
  return { taskId: match[1]!, attempt };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasValidJobIdentityFields(value: unknown): value is {
  job_id: string;
  client_job_key: string;
  task_id: string;
  attempt: number;
  status: string;
} {
  return (
    isObjectRecord(value)
    && typeof value.job_id === "string"
    && value.job_id.trim().length > 0
    && typeof value.client_job_key === "string"
    && value.client_job_key.trim().length > 0
    && typeof value.task_id === "string"
    && value.task_id.trim().length > 0
    && typeof value.attempt === "number"
    && Number.isSafeInteger(value.attempt)
    && value.attempt >= 0
    && typeof value.status === "string"
  );
}

function matchesExpectedJobIdentity(
  response: { job_id: string; client_job_key: string; task_id: string; attempt: number },
  expected: { jobId?: string; clientJobKey: string; taskId?: string; attempt?: number },
): boolean {
  if (expected.jobId !== undefined && response.job_id !== expected.jobId) return false;
  if (response.client_job_key !== expected.clientJobKey) return false;
  if (expected.taskId !== undefined && response.task_id !== expected.taskId) return false;
  if (expected.attempt !== undefined && response.attempt !== expected.attempt) return false;
  return true;
}

function parseApiError(value: unknown): ApiErrorResponse | null {
  if (!isObjectRecord(value)) return null;
  if (typeof value.code === "string" && typeof value.message === "string" && typeof value.retryable === "boolean") {
    return { code: value.code, message: value.message, retryable: value.retryable };
  }
  if (isObjectRecord(value.error)) {
    return parseApiError(value.error);
  }
  return null;
}

function isAbortLikeError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

async function readLimitedResponseText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const tooLarge = () => new SolverHttpError({
    message: "Solver backend response exceeded the response size limit.",
    status: 502,
    code: "INVALID_RESPONSE",
    retryable: false,
  });
  if (Number(response.headers.get("content-length")) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw tooLarge();
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw tooLarge();
    return text;
  }

  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    if (signal.aborted) cancel();
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        cancel();
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class SolverHttpClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultTimeoutMs: number;
  private readonly jobPollIntervalMs: number;

  constructor(options: SolverHttpClientOptions = {}) {
    const resolved = options.baseUrl?.trim().replace(/\/+$/, "") || resolveSolverBackendUrl();
    if (!resolved) {
      throw new SolverHttpError({
        message: "INFRA_SOLVER_URL is not configured.",
        status: 503,
        code: "BACKEND_UNCONFIGURED",
        retryable: true,
      });
    }
    this.baseUrl = resolved;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.jobPollIntervalMs = options.jobPollIntervalMs ?? 250;
  }

  private async requestJsonWithHeaders<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: {
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
      maxBytes?: number;
    } = {},
  ): Promise<{ data: T; identity: SolverResponseIdentity }> {
    const timeoutMs = Math.max(1, options.timeoutMs ?? this.defaultTimeoutMs);
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) {
        controller.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException(`Solver HTTP request timed out after ${timeoutMs}ms`, "TimeoutError"));
    }, timeoutMs);

    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        ...options.headers,
      };
      let bodyText: string | undefined;
      if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyText = JSON.stringify(options.body);
      }
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: bodyText,
        signal: controller.signal,
      });

      const rawText = options.maxBytes === undefined
        ? await response.text()
        : await readLimitedResponseText(response, options.maxBytes, controller.signal);
      if (options.signal?.aborted) {
        throw new SolverHttpError({
          message: "Solver backend request was aborted.",
          status: 499,
          code: "ABORTED",
          retryable: false,
        });
      }
      if (timedOut) {
        throw new SolverHttpError({
          message: `Solver backend request timed out after ${timeoutMs}ms.`,
          status: 504,
          code: "TIMEOUT",
          retryable: true,
        });
      }

      let parsed: unknown = null;
      if (rawText.trim().length > 0) {
        try {
          parsed = JSON.parse(rawText) as unknown;
        } catch (cause) {
          throw new SolverHttpError({
            message: `Solver backend returned non-JSON response (${response.status}).`,
            status: response.ok ? 502 : response.status,
            code: "INVALID_RESPONSE",
            retryable: response.status >= 500 || response.status === 429,
            cause,
          });
        }
      }

      if (!response.ok) {
        const apiError = parseApiError(parsed);
        throw new SolverHttpError({
          message: apiError?.message ?? `Solver backend HTTP ${response.status}`,
          status: response.status,
          code: apiError?.code ?? `HTTP_${response.status}`,
          retryable: apiError?.retryable ?? (response.status === 408 || response.status === 429 || response.status >= 500),
        });
      }
      if (parsed === null) {
        throw new SolverHttpError({
          message: "Solver backend returned an empty JSON response.",
          status: 502,
          code: "INVALID_RESPONSE",
          retryable: true,
        });
      }
      return {
        data: parsed as T,
        identity: readSolverResponseIdentity(response.headers),
      };
    } catch (error) {
      if (options.signal?.aborted) {
        if (error instanceof SolverHttpError && error.code === "ABORTED") throw error;
        throw new SolverHttpError({
          message: "Solver backend request was aborted.",
          status: 499,
          code: "ABORTED",
          retryable: false,
          cause: error,
        });
      }
      if (error instanceof SolverHttpError) throw error;
      if (timedOut) {
        throw new SolverHttpError({
          message: `Solver backend request timed out after ${timeoutMs}ms.`,
          status: 504,
          code: "TIMEOUT",
          retryable: true,
          cause: error,
        });
      }
      if (isAbortLikeError(error)) {
        throw new SolverHttpError({
          message: "Solver backend request was aborted.",
          status: 499,
          code: "ABORTED",
          retryable: false,
          cause: error,
        });
      }
      throw new SolverHttpError({
        message: error instanceof Error ? `Solver backend unavailable: ${error.message}` : "Solver backend unavailable.",
        status: 503,
        code: "BACKEND_UNAVAILABLE",
        retryable: true,
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: {
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
      maxBytes?: number;
    } = {},
  ): Promise<T> {
    const { data } = await this.requestJsonWithHeaders<T>(method, path, options);
    return data;
  }

  async healthz(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HealthResponse> {
    const data = await this.requestJson<HealthResponse>("GET", "/healthz", {
      timeoutMs: options?.timeoutMs ?? 5_000,
      signal: options?.signal,
    });
    if (
      !isObjectRecord(data)
      || typeof data.ok !== "boolean"
      || typeof data.data_fingerprint !== "string"
      || typeof data.http_api_version !== "string"
    ) {
      throw new SolverHttpError({
        message: "Solver backend /healthz response is invalid.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }
    return data;
  }

  async capabilities(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<CapabilitiesResponse> {
    const data = await this.requestJson<CapabilitiesResponse>("GET", "/v1/capabilities", {
      timeoutMs: options?.timeoutMs ?? 5_000,
      signal: options?.signal,
    });
    if (
      !isObjectRecord(data)
      || data.http_api_version !== SOLVER_HTTP_API_VERSION
      || data.contract_version !== SOLVER_HTTP_CONTRACT_VERSION
      || data.schedule_model !== SOLVER_SCHEDULE_MODEL
      || typeof data.solver_executable_sha256 !== "string"
      || typeof data.data_fingerprint !== "string"
      || !Array.isArray(data.features)
      || !isObjectRecord(data.lanes)
    ) {
      throw new SolverHttpError({
        message: "Solver backend /v1/capabilities response is invalid or incompatible.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }
    return data;
  }

  async solve(
    request: SolveRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ response: SolveResponse; elapsedMs: number; identity: SolverResponseIdentity }> {
    const startedAt = performance.now();
    const { data: response, identity } = await this.requestJsonWithHeaders<SolveResponse>("POST", "/v1/solve", {
      body: {
        ...request,
        contract_version: request.contract_version ?? SOLVER_HTTP_CONTRACT_VERSION,
      },
      timeoutMs: options?.timeoutMs ?? 180_000,
      signal: options?.signal,
    });
    if (!isObjectRecord(response)) {
      throw new SolverHttpError({
        message: "Solver backend /v1/solve response must be a JSON object.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }
    return {
      response,
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      identity,
    };
  }

  async submitJob(
    request: JobSubmitRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<JobSubmitResponse> {
    const data = await this.requestJson<JobSubmitResponse>("POST", "/v1/jobs", {
      body: {
        client_job_key: request.client_job_key,
        request: {
          ...request.request,
          contract_version: request.request.contract_version ?? SOLVER_HTTP_CONTRACT_VERSION,
        },
      },
      timeoutMs: options?.timeoutMs ?? 15_000,
      signal: options?.signal,
    });
    if (!hasValidJobIdentityFields(data)) {
      throw new SolverHttpError({
        message: "Solver backend POST /v1/jobs response is missing job identity fields.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }
    return data;
  }

  private async getJobWithIdentity(
    jobId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ data: JobStatusResponse; identity: SolverResponseIdentity }> {
    const { data, identity } = await this.requestJsonWithHeaders<JobStatusResponse>(
      "GET",
      `/v1/jobs/${encodeURIComponent(jobId)}`,
      {
        timeoutMs: options?.timeoutMs ?? 10_000,
        signal: options?.signal,
      },
    );
    if (!hasValidJobIdentityFields(data)) {
      throw new SolverHttpError({
        message: "Solver backend GET /v1/jobs response is missing job identity fields.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }
    return { data, identity };
  }

  async getJob(
    jobId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<JobStatusResponse> {
    const { data } = await this.getJobWithIdentity(jobId, options);
    return data;
  }

  /** Resolve only the receipt. Replaying a POST to find a job could start a
   * new solve or send the operator pool again after consent was revoked. */
  async getJobByKey(
    clientJobKey: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<JobSubmitResponse | null> {
    const parsed = parseClientJobKey(clientJobKey);
    if (!parsed || /\s/.test(clientJobKey) || Buffer.byteLength(parsed.taskId) > 128
      || clientJobKey !== `task:${parsed.taskId}:attempt:${parsed.attempt}`) {
      throw new SolverHttpError({ message: "Invalid solver job key.", status: 400, code: "INVALID_JOB_KEY", retryable: false });
    }
    let receipt: JobSubmitResponse;
    try {
      receipt = await this.requestJson<JobSubmitResponse>("GET", "/v1/jobs?client_job_key=" + encodeURIComponent(clientJobKey), {
        ...options, maxBytes: 16_384, headers: { "Cache-Control": "no-store" },
      });
    } catch (error) {
      // Old solvers return 405. A routing/proxy error is not proof of absence.
      if (error instanceof SolverHttpError && error.status === 404 && error.code === "JOB_NOT_FOUND") return null;
      if (error instanceof SolverHttpError && error.status === 405) {
        throw new SolverHttpError({ message: "Solver does not support job receipt lookup.",
          status: 405, code: "JOB_LOOKUP_UNAVAILABLE", retryable: false, cause: error });
      }
      throw error;
    }
    if (!hasValidJobIdentityFields(receipt) || receipt.job_id !== receipt.job_id.trim()
      || !isCrossProcessUniqueJobId(receipt.job_id)
      || !["queued", "running", "failed", "succeeded", "cancelled"].includes(receipt.status)) {
      throw new SolverHttpError({ message: "Invalid solver job receipt.", status: 502, code: "INVALID_RESPONSE", retryable: false });
    }
    if (!matchesExpectedJobIdentity(receipt, { clientJobKey, ...parsed })) {
      throw new SolverHttpError({ message: "Solver receipt identity mismatch.", status: 409, code: "JOB_IDENTITY_MISMATCH", retryable: false });
    }
    return receipt;
  }

  async cancelJob(
    jobId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal; expectedIdentity?: ExpectedJobIdentity; confirm?: boolean },
  ): Promise<JobStatusResponse | null> {
    const expectedIdentity = options?.expectedIdentity;
    const expectedClientJobKey = expectedIdentity?.clientJobKey?.trim();
    // Never issue an unconditional DELETE without expected identity or against a legacy non-unique job_id.
    if (!expectedIdentity || !expectedClientJobKey || !isCrossProcessUniqueJobId(jobId)) {
      return null;
    }

    let current: JobStatusResponse;
    try {
      current = await this.getJob(jobId, {
        timeoutMs: Math.min(2_000, options?.timeoutMs ?? 5_000),
        signal: options?.signal,
      });
    } catch (error) {
      if (error instanceof SolverHttpError && (error.status === 404 || error.code === "JOB_NOT_FOUND")) {
        return null;
      }
      if (error instanceof SolverHttpError && (error.status === 409 || error.code === "JOB_IDENTITY_MISMATCH")) {
        throw new SolverHttpError({
          message: error.message,
          status: 409,
          code: "JOB_IDENTITY_MISMATCH",
          retryable: false,
          cause: error,
        });
      }
      throw error;
    }
    if (!matchesExpectedJobIdentity(current, { jobId, ...expectedIdentity, clientJobKey: expectedClientJobKey })) {
      return null;
    }
    if (current.status === "succeeded" || current.status === "failed" || current.status === "cancelled") {
      return current;
    }

    let deleted: JobStatusResponse | null;
    try {
      deleted = await this.requestJson<JobStatusResponse | null>("DELETE", `/v1/jobs/${encodeURIComponent(jobId)}`, {
        headers: {
          "x-expected-client-job-key": expectedClientJobKey,
        },
        timeoutMs: options?.timeoutMs ?? 5_000,
        signal: options?.signal,
      });
    } catch (error) {
      if (error instanceof SolverHttpError && (error.status === 404 || error.code === "JOB_NOT_FOUND")) {
        return null;
      }
      if (error instanceof SolverHttpError && (error.status === 409 || error.code === "JOB_IDENTITY_MISMATCH")) {
        throw new SolverHttpError({
          message: error.message,
          status: 409,
          code: "JOB_IDENTITY_MISMATCH",
          retryable: false,
          cause: error,
        });
      }
      throw error;
    }
    if (!hasValidJobIdentityFields(deleted)) {
      throw new SolverHttpError({
        message: "Solver backend DELETE /v1/jobs response is missing job identity fields.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: false,
      });
    }
    const expected = { jobId, ...expectedIdentity, clientJobKey: expectedClientJobKey };
    // The solver acknowledges a cancellation before its running computation
    // stops. Confirm with bounded reads only, never repeat DELETE in this call.
    const delays = options?.confirm ? [50, 150, 400] : [];
    for (let i = 0; ; i++) {
      if (!matchesExpectedJobIdentity(deleted, expected)) {
        throw new SolverHttpError({
          message: "Solver cancellation receipt identity mismatch.",
          status: 409, code: "JOB_IDENTITY_MISMATCH", retryable: false,
        });
      }
      if (i >= delays.length || (deleted.status !== "queued" && deleted.status !== "running")) return deleted;
      await sleepWithAbort(delays[i], options?.signal);
      deleted = await this.getJob(jobId, { timeoutMs: Math.min(options?.timeoutMs ?? 1_000, 1_000), signal: options?.signal });
    }
  }

  private async submitForWait(
    input: JobWaitOptions & { request: SolveRequest },
    deadline: number,
    totalTimeoutMs: number,
    expectedTaskId?: string,
    expectedAttempt?: number,
  ): Promise<JobSubmitResponse> {
    const withCancellation = input.withCancellation ?? (async cancel => cancel());
    const reconcileAndCancelByKey = () => withCancellation(async () => {
      try {
        const reconciled = await this.getJobByKey(input.clientJobKey, { timeoutMs: 2_000 });
        if (!reconciled || !matchesExpectedJobIdentity(reconciled, {
          clientJobKey: input.clientJobKey,
          taskId: expectedTaskId,
          attempt: expectedAttempt,
        })) {
          return;
        }
        if (reconciled.status === "queued" || reconciled.status === "running") {
          await this.cancelJob(reconciled.job_id, {
            timeoutMs: 2_000,
            expectedIdentity: {
              clientJobKey: input.clientJobKey,
              taskId: reconciled.task_id,
              attempt: reconciled.attempt,
            },
          }).catch(() => undefined);
        }
      } catch {
        // Best-effort reconciliation when submit timed out/aborted mid-flight.
      }
    }).catch(() => undefined);

    let submitted: JobSubmitResponse | null = null;
    for (let submitAttempt = 0; submitAttempt < 2; submitAttempt += 1) {
      // Check immediately before each transmission. A retry can beat the next
      // lease heartbeat if the previous HTTP response was lost.
      if (!input.signal?.aborted) await input.beforeSubmit?.();
      const remainingBeforeSubmit = Math.floor(deadline - performance.now());
      if (input.signal?.aborted) {
        if (submitAttempt > 0) await reconcileAndCancelByKey();
        throw new SolverHttpError({
          message: "Solver job aborted.",
          status: 499,
          code: "ABORTED",
          retryable: false,
        });
      }
      if (remainingBeforeSubmit <= 0) {
        if (submitAttempt > 0) await reconcileAndCancelByKey();
        throw new SolverHttpError({
          message: `Solver job timed out after ${totalTimeoutMs}ms.`,
          status: 504,
          code: "TIMEOUT",
          retryable: true,
        });
      }
      try {
        submitted = await this.submitJob(
          { client_job_key: input.clientJobKey, request: input.request },
          // A leased task may be revoked just after the remote service accepts
          // the POST. Keep its bounded receipt so cancellation needs no replay
          // of private input. The ownership callback runs before any polling.
          { timeoutMs: Math.min(this.defaultTimeoutMs, 15_000, remainingBeforeSubmit),
            signal: input.withCancellation ? undefined : input.signal },
        );
        break;
      } catch (error) {
        const isTimeoutOrTransient = error instanceof SolverHttpError
          && (error.code === "TIMEOUT" || error.code === "BACKEND_UNAVAILABLE");
        const isAborted = input.signal?.aborted || (error instanceof SolverHttpError && error.code === "ABORTED");
        if (isAborted) {
          await reconcileAndCancelByKey();
          throw error;
        }
        if (isTimeoutOrTransient && submitAttempt === 0 && Math.floor(deadline - performance.now()) > 0) {
          continue;
        }
        if (error instanceof SolverHttpError && (error.code === "TIMEOUT" || error.code === "BACKEND_UNAVAILABLE")) {
          await reconcileAndCancelByKey();
        }
        throw error;
      }
    }

    if (!submitted) {
      throw new SolverHttpError({
        message: "Solver job submission did not return a job handle.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }

    if (!matchesExpectedJobIdentity(submitted, {
      clientJobKey: input.clientJobKey,
      taskId: expectedTaskId,
      attempt: expectedAttempt,
    })) {
      throw new SolverHttpError({
        message: `Solver job submission identity mismatch for ${input.clientJobKey}.`,
        status: 502,
        code: "JOB_IDENTITY_MISMATCH",
        retryable: false,
      });
    }

    return submitted;
  }

  async runJobAndWait(input: JobWaitOptions & JobSource): Promise<{ job: JobStatusResponse; response: SolveResponse; elapsedMs: number; identity: SolverResponseIdentity }> {
    const totalTimeoutMs = Math.max(1, input.timeoutMs ?? 180_000);
    const pollIntervalMs = Math.max(10, input.pollIntervalMs ?? this.jobPollIntervalMs);
    const deadline = performance.now() + totalTimeoutMs;
    const parsedKey = parseClientJobKey(input.clientJobKey);
    const expectedTaskId = input.expectedTaskId ?? parsedKey?.taskId;
    const expectedAttempt = input.expectedAttempt ?? parsedKey?.attempt;

    const withCancellation = async (cancel: () => Promise<void>, jobId?: string) => {
      if (input.withCancellation) await input.withCancellation(cancel, jobId);
      else await cancel();
    };

    // A saved receipt is authoritative. Replaying the request after the solver
    // evicts its deduplication key could start a second job with private input.
    let submitted: JobSubmitResponse | undefined;
    let lockedIdentity: Required<ExpectedJobIdentity> & { jobId: string };
    if (input.resumeJobId !== undefined) {
      if (typeof input.resumeJobId !== "string" || !isCrossProcessUniqueJobId(input.resumeJobId)
        || !parsedKey || parsedKey.taskId !== expectedTaskId || parsedKey.attempt !== expectedAttempt) {
        throw new SolverHttpError({
          message: "Invalid saved solver job identity.",
          status: 409,
          code: "JOB_IDENTITY_MISMATCH",
          retryable: false,
        });
      }
      lockedIdentity = { jobId: input.resumeJobId, clientJobKey: input.clientJobKey, ...parsedKey };
    } else {
      submitted = await this.submitForWait(input, deadline, totalTimeoutMs, expectedTaskId, expectedAttempt);
      lockedIdentity = {
        jobId: submitted.job_id,
        clientJobKey: input.clientJobKey,
        taskId: submitted.task_id,
        attempt: submitted.attempt,
      };
    }
    let identityMismatch = false;
    const cancelOnExit = async () => {
      if (identityMismatch) return;
      try {
        await withCancellation(async () => {
          await this.cancelJob(lockedIdentity.jobId, {
            expectedIdentity: lockedIdentity,
          });
        }, lockedIdentity.jobId);
      } catch (error) {
        if (error instanceof SolverHttpError && (error.status === 409 || error.code === "JOB_IDENTITY_MISMATCH")) {
          identityMismatch = true;
          input.onIdentityMismatch?.(lockedIdentity.jobId);
        }
      }
    };

    try {
      if (submitted) await input.onSubmitted?.(submitted);
    } catch (error) {
      await cancelOnExit();
      throw error;
    }

    let consecutivePollErrors = 0;
    for (;;) {
      if (input.signal?.aborted) {
        await cancelOnExit();
        throw new SolverHttpError({
          message: "Solver job aborted.",
          status: 499,
          code: "ABORTED",
          retryable: false,
        });
      }
      const remainingMs = Math.floor(deadline - performance.now());
      if (remainingMs <= 0) {
        await cancelOnExit();
        throw new SolverHttpError({
          message: `Solver job timed out after ${totalTimeoutMs}ms.`,
          status: 504,
          code: "TIMEOUT",
          retryable: true,
        });
      }

      let status: JobStatusResponse;
      let statusIdentity: SolverResponseIdentity;
      try {
        const fetched = await this.getJobWithIdentity(lockedIdentity.jobId, {
          timeoutMs: Math.min(10_000, remainingMs),
          signal: input.signal,
        });
        status = fetched.data;
        statusIdentity = fetched.identity;
        consecutivePollErrors = 0;
      } catch (error) {
        if (error instanceof SolverHttpError && (error.status === 409 || error.code === "JOB_IDENTITY_MISMATCH")) {
          identityMismatch = true;
          input.onIdentityMismatch?.(lockedIdentity.jobId);
          throw error;
        }
        if (error instanceof SolverHttpError && (error.status === 404 || error.code === "JOB_NOT_FOUND")) {
          throw error;
        }
        if (input.signal?.aborted || (error instanceof SolverHttpError && error.code === "ABORTED")) {
          await cancelOnExit();
          throw error;
        }
        const isTransientPollError = error instanceof SolverHttpError
          && (error.code === "BACKEND_UNAVAILABLE" || error.code === "TIMEOUT" || error.status === 502 || error.status === 503);
        if (isTransientPollError && consecutivePollErrors < 3 && Math.floor(deadline - performance.now()) > 0) {
          consecutivePollErrors += 1;
          const retrySleepMs = Math.min(pollIntervalMs, Math.max(0, Math.floor(deadline - performance.now())));
          if (retrySleepMs > 0) {
            try {
              await sleepWithAbort(retrySleepMs, input.signal);
            } catch (abortError) {
              await cancelOnExit();
              throw new SolverHttpError({
                message: "Solver job aborted.",
                status: 499,
                code: "ABORTED",
                retryable: false,
                cause: abortError,
              });
            }
          }
          continue;
        }
        await cancelOnExit();
        throw error;
      }

      if (!matchesExpectedJobIdentity(status, lockedIdentity)) {
        identityMismatch = true;
        input.onIdentityMismatch?.(lockedIdentity.jobId);
        throw new SolverHttpError({
          message: `Solver job poll identity mismatch for ${lockedIdentity.clientJobKey}.`,
          status: 502,
          code: "JOB_IDENTITY_MISMATCH",
          retryable: false,
        });
      }

      if (status.status === "succeeded") {
        if (!isObjectRecord(status.result)) {
          throw new SolverHttpError({
            message: "Solver job succeeded without a result payload.",
            status: 502,
            code: "INVALID_RESPONSE",
            retryable: true,
          });
        }
        return {
          job: status,
          response: status.result,
          elapsedMs: typeof status.elapsed_ms === "number" && Number.isFinite(status.elapsed_ms)
            ? Math.max(0, Math.round(status.elapsed_ms))
            : Math.max(0, Math.round(totalTimeoutMs - (deadline - performance.now()))),
          identity: statusIdentity,
        };
      }
      if (status.status === "failed" || status.status === "cancelled") {
        throw new SolverHttpError({
          message: status.error?.message ?? `Solver job ${status.status}.`,
          status: status.status === "cancelled" ? 499 : 502,
          code: status.error?.code ?? (status.status === "cancelled" ? "JOB_CANCELLED" : "JOB_FAILED"),
          retryable: status.error?.retryable ?? true,
        });
      }

      const sleepMs = Math.min(pollIntervalMs, Math.max(0, Math.floor(deadline - performance.now())));
      if (sleepMs > 0) {
        try {
          await sleepWithAbort(sleepMs, input.signal);
        } catch (error) {
          await cancelOnExit();
          throw new SolverHttpError({
            message: "Solver job aborted.",
            status: 499,
            code: "ABORTED",
            retryable: false,
            cause: error,
          });
        }
      }
    }
  }

  async evaluateManual(
    request: ManualEvaluateRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ManualEvaluateResponse> {
    const data = await this.requestJson<ManualEvaluateResponse>("POST", "/v1/manual/evaluate", {
      body: {
        ...request,
        contract_version: request.contract_version ?? SOLVER_HTTP_CONTRACT_VERSION,
      },
      timeoutMs: options?.timeoutMs ?? 30_000,
      signal: options?.signal,
    });
    if (!isObjectRecord(data)) {
      throw new SolverHttpError({
        message: "Solver backend /v1/manual/evaluate response must be a JSON object.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }
    return data;
  }

  async simulateMood(
    request: MoodSimulateRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal; preferV2?: boolean },
  ): Promise<MoodSimulateResponse | MoodSimulateV2Response> {
    const endpoint = options?.preferV2 ? "/v1/mood/simulate-v2" : "/v1/mood/simulate";
    const data = await this.requestJson<MoodSimulateResponse | MoodSimulateV2Response>("POST", endpoint, {
      body: {
        ...request,
        contract_version: request.contract_version ?? SOLVER_HTTP_CONTRACT_VERSION,
      },
      timeoutMs: options?.timeoutMs ?? 30_000,
      signal: options?.signal,
      maxBytes: 128 * 1024 * 1024,
    });
    if (!isObjectRecord(data)) {
      throw new SolverHttpError({
        message: `Solver backend ${endpoint} response must be a JSON object.`,
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }
    return data;
  }

  async simulateMoodV2(
    request: MoodSimulateRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<MoodSimulateV2Response> {
    return await this.simulateMood(request, { ...options, preferV2: true }) as MoodSimulateV2Response;
  }

  async importSchedule(
    request: ScheduleImportRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScheduleImportResponse> {
    const data = await this.requestJson<ScheduleImportResponse>("POST", "/v1/schedule/import", {
      body: {
        ...request,
        contract_version: request.contract_version ?? SOLVER_HTTP_CONTRACT_VERSION,
      },
      timeoutMs: options?.timeoutMs ?? 30_000,
      signal: options?.signal,
    });
    if (!isObjectRecord(data)) {
      throw new SolverHttpError({
        message: "Solver backend /v1/schedule/import response must be a JSON object.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }
    return data;
  }

  async exportSchedule(
    request: ScheduleExportRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ScheduleExportResponse> {
    const data = await this.requestJson<ScheduleExportResponse>("POST", "/v1/schedule/export", {
      body: {
        ...request,
        contract_version: request.contract_version ?? SOLVER_HTTP_CONTRACT_VERSION,
      },
      timeoutMs: options?.timeoutMs ?? 30_000,
      signal: options?.signal,
    });
    if (!isObjectRecord(data)) {
      throw new SolverHttpError({
        message: "Solver backend /v1/schedule/export response must be a JSON object.",
        status: 502,
        code: "INVALID_RESPONSE",
        retryable: true,
      });
    }
    return data;
  }
}

export function createSolverHttpClient(options?: SolverHttpClientOptions): SolverHttpClient {
  return new SolverHttpClient(options);
}
