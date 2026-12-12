export type PosterResourceErrorKind = "http" | "network" | "timeout" | "invalid-json";

const DEFAULT_POSTER_FETCH_TIMEOUT_MS = 12_000;
const DEFAULT_POSTER_RETRY_DELAY_MS = 150;
const MAX_SERVER_ERROR_MESSAGE_LENGTH = 400;

export class PosterResourceError extends Error {
  readonly kind: PosterResourceErrorKind;
  readonly status?: number;
  readonly serverMessage?: string;

  constructor(
    kind: PosterResourceErrorKind,
    message: string,
    options?: { status?: number; serverMessage?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "PosterResourceError";
    this.kind = kind;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.serverMessage !== undefined) this.serverMessage = options.serverMessage;
  }
}

export type PosterFetchInit = RequestInit & {
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
};

export function isPosterAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError")
    || (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError")
  );
}

function createAbortError(cause?: unknown): Error {
  if (isPosterAbortError(cause)) return cause as Error;
  const error = typeof DOMException !== "undefined"
    ? new DOMException("Poster request aborted", "AbortError")
    : Object.assign(new Error("Poster request aborted"), { name: "AbortError" });
  if (cause !== undefined) {
    try {
      Object.defineProperty(error, "cause", { value: cause, configurable: true });
    } catch {
      // Ignore if host DOMException is non-extensible.
    }
  }
  return error;
}

function waitWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sanitizeServerMessage(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = Array.from(raw.replace(/\r\n?/g, "\n"))
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code === 9 || code === 10 || (code >= 32 && code !== 127);
    })
    .join("")
    .trim();
  if (!normalized) return undefined;
  return normalized.length > MAX_SERVER_ERROR_MESSAGE_LENGTH
    ? `${normalized.slice(0, MAX_SERVER_ERROR_MESSAGE_LENGTH)}…`
    : normalized;
}

async function raceWithAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {});
    try {
      onAbort?.();
    } catch {
      // Preserve abort rejection.
    }
    throw signal.reason ?? createAbortError();
  }
  let onSignalAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onSignalAbort = () => {
      // Reject before invoking onAbort so canceling a stream cannot settle `work` first.
      reject(signal.reason ?? createAbortError());
      try {
        onAbort?.();
      } catch {
        // Preserve abort rejection.
      }
    };
    signal.addEventListener("abort", onSignalAbort, { once: true });
  });
  work.catch(() => {});
  try {
    const result = await Promise.race([abortPromise, work]);
    if (signal.aborted) {
      throw signal.reason ?? createAbortError();
    }
    return result;
  } finally {
    if (onSignalAbort) signal.removeEventListener("abort", onSignalAbort);
  }
}

async function readResponseTextWithAbort(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw signal.reason ?? createAbortError();
  }
  if (!response.body) {
    const text = await raceWithAbort(response.text(), signal);
    if (signal.aborted) throw signal.reason ?? createAbortError();
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  const cancelReader = () => {
    void reader.cancel().catch(() => {});
  };
  try {
    for (;;) {
      if (signal.aborted) {
        cancelReader();
        throw signal.reason ?? createAbortError();
      }
      const { done, value } = await raceWithAbort(reader.read(), signal, cancelReader);
      if (signal.aborted) {
        cancelReader();
        throw signal.reason ?? createAbortError();
      }
      if (done) break;
      if (value) chunks.push(decoder.decode(value, { stream: true }));
    }
    if (signal.aborted) {
      cancelReader();
      throw signal.reason ?? createAbortError();
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if stream was already canceled or closed.
    }
  }
}

async function readServerErrorMessage(
  response: Response,
  attemptSignal: AbortSignal,
  outerSignal?: AbortSignal | null,
): Promise<string | undefined> {
  try {
    const text = await readResponseTextWithAbort(response, attemptSignal);
    if (outerSignal?.aborted) throw createAbortError(outerSignal.reason);
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      return sanitizeServerMessage((parsed as { error?: unknown }).error);
    }
    return undefined;
  } catch {
    if (outerSignal?.aborted) {
      throw createAbortError(outerSignal.reason);
    }
    return undefined;
  }
}

/** Bound optional resource work without allowing a late result to continue export. */
export async function withPosterTimeout<T>(
  work: Promise<T>,
  ms: number,
  onTimeout?: () => void,
): Promise<T> {
  const timeoutMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const guardedWork = work.finally(() => {
    settled = true;
  });
  // Suppress unhandled rejection if `work` rejects after the timeout wins the race.
  guardedWork.catch(() => {});
  try {
    return await Promise.race([
      guardedWork,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            onTimeout?.();
          } catch {
            // Preserve the timeout rejection even if cleanup throws.
          }
          reject(new PosterResourceError("timeout", `Poster resource timeout after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Only idempotent reads (GET/HEAD) are retried: POST may have succeeded even when its response was lost. */
export async function fetchPosterPayload(url: string, init: PosterFetchInit = {}): Promise<unknown> {
  const {
    timeoutMs: rawTimeoutMs,
    maxAttempts: rawMaxAttempts,
    retryDelayMs: rawRetryDelayMs,
    signal: outerSignal,
    ...requestInit
  } = init;

  if (outerSignal?.aborted) throw createAbortError(outerSignal.reason);

  const method = (requestInit.method ?? "GET").trim().toUpperCase();
  const isIdempotent = method === "GET" || method === "HEAD";
  const attempts = isIdempotent
    ? Math.max(1, Number.isFinite(rawMaxAttempts) ? Math.trunc(rawMaxAttempts!) : 2)
    : 1;
  const timeoutMs = Number.isFinite(rawTimeoutMs) && rawTimeoutMs! >= 0
    ? rawTimeoutMs!
    : DEFAULT_POSTER_FETCH_TIMEOUT_MS;
  const retryDelayMs = Number.isFinite(rawRetryDelayMs) && rawRetryDelayMs! >= 0
    ? rawRetryDelayMs!
    : DEFAULT_POSTER_RETRY_DELAY_MS;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (outerSignal?.aborted) throw createAbortError(outerSignal.reason);

    const attemptController = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => {
      attemptController.abort(createAbortError(outerSignal?.reason));
    };
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      attemptController.abort(new PosterResourceError("timeout", `Poster request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    let shouldRetry = false;
    try {
      const response = await raceWithAbort(
        fetch(url, { ...requestInit, signal: attemptController.signal }),
        attemptController.signal,
      );
      if (outerSignal?.aborted) {
        void response.body?.cancel().catch(() => {});
        throw createAbortError(outerSignal.reason);
      }
      if (timedOut || attemptController.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        throw new PosterResourceError("timeout", `Poster request timed out after ${timeoutMs}ms`);
      }

      if (!response.ok) {
        if (response.status >= 500 && attempt + 1 < attempts) {
          void response.body?.cancel().catch(() => {});
          shouldRetry = true;
        } else {
          const serverMessage = await readServerErrorMessage(response, attemptController.signal, outerSignal);
          throw new PosterResourceError(
            "http",
            serverMessage ? `Poster HTTP ${response.status}: ${serverMessage}` : `Poster HTTP ${response.status}`,
            { status: response.status, serverMessage },
          );
        }
      } else if (method === "HEAD" || response.status === 204 || response.status === 205) {
        void response.body?.cancel().catch(() => {});
        if (outerSignal?.aborted) throw createAbortError(outerSignal.reason);
        if (timedOut || attemptController.signal.aborted) {
          throw new PosterResourceError("timeout", `Poster request timed out after ${timeoutMs}ms`);
        }
        return null;
      } else {
        try {
          const text = await readResponseTextWithAbort(response, attemptController.signal);
          if (outerSignal?.aborted) throw createAbortError(outerSignal.reason);
          if (timedOut || attemptController.signal.aborted) {
            throw new PosterResourceError("timeout", `Poster request timed out after ${timeoutMs}ms`);
          }
          return JSON.parse(text) as unknown;
        } catch (error) {
          if (outerSignal?.aborted) throw createAbortError(outerSignal.reason);
          if (timedOut) {
            throw new PosterResourceError("timeout", `Poster request timed out after ${timeoutMs}ms`, { cause: error });
          }
          if (error instanceof SyntaxError) {
            throw new PosterResourceError("invalid-json", "Poster response is not valid JSON", {
              status: response.status,
              cause: error,
            });
          }
          throw new PosterResourceError(
            "network",
            error instanceof Error ? error.message : "Poster response body failed",
            { cause: error },
          );
        }
      }
    } catch (error) {
      if (outerSignal?.aborted) throw createAbortError(outerSignal.reason);

      let structured: PosterResourceError;
      if (error instanceof PosterResourceError) {
        structured = error;
      } else if (timedOut) {
        structured = new PosterResourceError("timeout", `Poster request timed out after ${timeoutMs}ms`, { cause: error });
      } else {
        structured = new PosterResourceError(
          "network",
          error instanceof Error ? error.message : "Poster request failed",
          { cause: error },
        );
      }

      if ((structured.kind === "network" || structured.kind === "timeout") && attempt + 1 < attempts) {
        shouldRetry = true;
      } else {
        throw structured;
      }
    } finally {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    }

    if (shouldRetry) {
      await waitWithSignal(retryDelayMs, outerSignal);
    }
  }

  throw new PosterResourceError("network", "Poster request failed");
}

export interface PosterExportHostElement {
  setAttribute(name: string, value: string): void;
  remove(): void;
}

export interface PosterExportHostDocument<T extends PosterExportHostElement = HTMLDivElement> {
  createElement(tagName: "div"): T;
  body: { appendChild(node: NoInfer<T>): unknown } | null;
}

/**
 * Create a dedicated offscreen container owned by a single html2canvas export so
 * timeout/abort/error cleanup removes only this export's iframe and never touches
 * concurrent exports on the same page.
 */
export function createPosterExportHost<T extends PosterExportHostElement = HTMLDivElement>(
  doc: PosterExportHostDocument<T>,
): { container: T; cleanup: () => void } {
  const container = doc.createElement("div");
  container.setAttribute("data-html2canvas-ignore", "true");
  container.setAttribute("data-poster-export-host", "true");
  container.setAttribute("aria-hidden", "true");
  container.setAttribute(
    "style",
    "position:fixed;left:-10000px;top:0;width:0;height:0;overflow:hidden;pointer-events:none;",
  );
  doc.body?.appendChild(container);
  let removed = false;
  return {
    container,
    cleanup: () => {
      if (removed) return;
      removed = true;
      container.remove();
    },
  };
}

/**
 * Run a bounded html2canvas render inside a dedicated iframeContainer host,
 * removing only that host immediately on abort/timeout and unconditionally in finally.
 */
export async function runInPosterExportHost<TResult, TElement extends PosterExportHostElement = HTMLDivElement>(options: {
  doc: PosterExportHostDocument<TElement>;
  signal: AbortSignal;
  timeoutMs: number;
  onTimeout?: () => void;
  render: (container: TElement) => Promise<TResult>;
}): Promise<TResult> {
  const { doc, signal, timeoutMs, onTimeout, render } = options;
  if (signal.aborted) throw createAbortError(signal.reason);
  const host = createPosterExportHost(doc);
  try {
    return await withPosterTimeout(
      raceWithAbort(
        Promise.resolve().then(() => render(host.container)),
        signal,
        () => {
          host.cleanup();
        },
      ),
      timeoutMs,
      () => {
        host.cleanup();
        onTimeout?.();
      },
    );
  } catch (error) {
    if (error instanceof PosterResourceError) throw error;
    if (signal.aborted) {
      throw isPosterAbortError(error) ? error : createAbortError(signal.reason);
    }
    throw error;
  } finally {
    host.cleanup();
  }
}
