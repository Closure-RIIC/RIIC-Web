import type {
  ApiErrorResponse,
  CapabilitiesResponse,
  HealthResponse,
  JobStatusResponse,
  JobSubmitRequest,
  JobSubmitResponse,
  ManualEvaluateRequest,
  ManualEvaluateResponse,
  MoodSimulateRequest,
  MoodSimulateResponse,
  SolveRequest,
  SolveResponse,
} from "@riic/contracts/solver-http";
import { resolveSolverBackendUrl } from "./runtime-data.ts";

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

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: {
      body?: unknown;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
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
      const headers: Record<string, string> = { Accept: "application/json" };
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

      const rawText = await response.text();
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
      return parsed as T;
    } catch (error) {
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
      if (isAbortLikeError(error) || options.signal?.aborted) {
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

  async healthz(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HealthResponse> {
    const data = await this.requestJson<HealthResponse>("GET", "/healthz", {
      timeoutMs: options?.timeoutMs ?? 5_000,
      signal: options?.signal,
    });
    if (!isObjectRecord(data) || typeof data.ok !== "boolean" || typeof data.data_fingerprint !== "string") {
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
      || typeof data.protocol_version !== "number"
      || typeof data.solver_executable_sha256 !== "string"
      || typeof data.data_fingerprint !== "string"
      || !Array.isArray(data.supported_plan_schema_versions)
    ) {
      throw new SolverHttpError({
        message: "Solver backend /v1/capabilities response is invalid.",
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
  ): Promise<{ response: SolveResponse; elapsedMs: number }> {
    const startedAt = performance.now();
    const response = await this.requestJson<SolveResponse>("POST", "/v1/solve", {
      body: request,
      timeoutMs: options?.timeoutMs ?? 180_000,
      signal: options?.signal,
    });
    return {
      response,
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }

  async submitJob(
    request: JobSubmitRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<JobSubmitResponse> {
    return this.requestJson<JobSubmitResponse>("POST", "/v1/jobs", {
      body: request,
      timeoutMs: options?.timeoutMs ?? 15_000,
      signal: options?.signal,
    });
  }

  async getJob(
    jobId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<JobStatusResponse> {
    return this.requestJson<JobStatusResponse>("GET", `/v1/jobs/${encodeURIComponent(jobId)}`, {
      timeoutMs: options?.timeoutMs ?? 10_000,
      signal: options?.signal,
    });
  }

  async cancelJob(
    jobId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<JobStatusResponse | null> {
    return this.requestJson<JobStatusResponse | null>("DELETE", `/v1/jobs/${encodeURIComponent(jobId)}`, {
      timeoutMs: options?.timeoutMs ?? 5_000,
      signal: options?.signal,
    });
  }

  async runJobAndWait(input: {
    clientJobKey: string;
    request: SolveRequest;
    timeoutMs?: number;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    onSubmitted?: (job: JobSubmitResponse) => void | Promise<void>;
  }): Promise<{ job: JobStatusResponse; response: SolveResponse; elapsedMs: number }> {
    const totalTimeoutMs = Math.max(1, input.timeoutMs ?? 180_000);
    const pollIntervalMs = Math.max(10, input.pollIntervalMs ?? this.jobPollIntervalMs);
    const deadline = performance.now() + totalTimeoutMs;
    const submitted = await this.submitJob(
      { client_job_key: input.clientJobKey, request: input.request },
      { timeoutMs: Math.min(15_000, totalTimeoutMs), signal: input.signal },
    );
    await input.onSubmitted?.(submitted);

    const cancelOnExit = async () => {
      await this.cancelJob(submitted.job_id).catch(() => undefined);
    };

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
      try {
        status = await this.getJob(submitted.job_id, {
          timeoutMs: Math.min(10_000, remainingMs),
          signal: input.signal,
        });
      } catch (error) {
        if (input.signal?.aborted || (error instanceof SolverHttpError && (error.code === "ABORTED" || error.code === "TIMEOUT"))) {
          await cancelOnExit();
        }
        throw error;
      }

      if (status.status === "succeeded") {
        if (!status.result) {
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
    return this.requestJson<ManualEvaluateResponse>("POST", "/v1/manual/evaluate", {
      body: request,
      timeoutMs: options?.timeoutMs ?? 30_000,
      signal: options?.signal,
    });
  }

  async simulateMood(
    request: MoodSimulateRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<MoodSimulateResponse> {
    return this.requestJson<MoodSimulateResponse>("POST", "/v1/mood/simulate", {
      body: request,
      timeoutMs: options?.timeoutMs ?? 30_000,
      signal: options?.signal,
    });
  }
}

export function createSolverHttpClient(options?: SolverHttpClientOptions): SolverHttpClient {
  return new SolverHttpClient(options);
}
