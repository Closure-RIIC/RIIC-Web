export function planCacheRetryDelayMs(attempt: number, random = Math.random): number {
  return Math.round(Math.min(2_000, 500 * 2 ** Math.min(attempt, 2)) * (0.9 + random() * 0.2));
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Read an existing lease without contending for its row lock on every poll.
// Callers retain their existing bounded execution slots and failure fallback.
export async function waitForPlanCache<T>(options: {
  read: () => Promise<{ hit: T | null; leased: boolean }>;
  acquire: () => Promise<T | null>;
  timeoutMs: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}): Promise<T | null> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + options.timeoutMs;
  let attempt = 0;
  for (;;) {
    if (options.signal?.aborted) return null;
    const state = await options.read();
    if (state.hit) return state.hit;
    if (options.signal?.aborted) return null;
    if (now() >= deadline) return null;
    if (!state.leased) {
      const lease = await options.acquire();
      if (lease) return lease;
      if (options.signal?.aborted) return null;
    }
    const remaining = deadline - now();
    if (remaining <= 0 || options.signal?.aborted) return null;
    await sleep(Math.min(remaining, planCacheRetryDelayMs(attempt++, options.random)), options.signal);
  }
}
