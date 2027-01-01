import "@tanstack/react-start/server-only";

import { PublicApiError } from "@riic/platform-server/api-contract";

const DEFAULT_MAX_MCP_DB_CONCURRENT = 4;
const DEFAULT_MAX_MCP_DB_QUEUE = 96;
const DEFAULT_MCP_DB_QUEUE_TIMEOUT_MS = 1_500;

type Waiter = {
  priority: boolean;
  resolve: () => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type McpDbGateState = {
  active: number;
  queue: Waiter[];
};

const dbGateGlobal = globalThis as typeof globalThis & { __aicMcpDbGate?: McpDbGateState };

function getDbGateState(): McpDbGateState {
  if (!dbGateGlobal.__aicMcpDbGate || !Array.isArray(dbGateGlobal.__aicMcpDbGate.queue)) {
    dbGateGlobal.__aicMcpDbGate = { active: 0, queue: [] };
  }
  return dbGateGlobal.__aicMcpDbGate;
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export function resolveMcpDbGateConfig(overrides: {
  maxConcurrent?: number;
  maxQueue?: number;
  queueTimeoutMs?: number;
} = {}): {
  maxConcurrent: number;
  maxQueue: number;
  queueTimeoutMs: number;
} {
  return {
    maxConcurrent: overrides.maxConcurrent
      ?? parseBoundedInt(process.env.MCP_MAX_DB_CONCURRENT, DEFAULT_MAX_MCP_DB_CONCURRENT, 1, 8),
    maxQueue: overrides.maxQueue
      ?? parseBoundedInt(process.env.MCP_MAX_DB_QUEUE, DEFAULT_MAX_MCP_DB_QUEUE, 1, 512),
    queueTimeoutMs: overrides.queueTimeoutMs
      ?? parseBoundedInt(process.env.MCP_DB_QUEUE_TIMEOUT_MS, DEFAULT_MCP_DB_QUEUE_TIMEOUT_MS, 50, 10_000),
  };
}

function releaseSlot(): void {
  const state = getDbGateState();
  const next = state.queue.shift();
  if (next) {
    if (next.timer !== undefined) clearTimeout(next.timer);
    // Transfer active slot directly to next waiter so active count stays invariant.
    next.resolve();
    return;
  }
  state.active = Math.max(0, state.active - 1);
}

async function acquireSlot(options: {
  priority: boolean;
  maxConcurrent?: number;
  maxQueue?: number;
  queueTimeoutMs?: number;
}): Promise<() => void> {
  const cfg = resolveMcpDbGateConfig(options);
  const state = getDbGateState();

  if (state.active < cfg.maxConcurrent) {
    state.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseSlot();
    };
  }

  if (!options.priority) {
    const normalQueued = state.queue.reduce((acc, item) => acc + (item.priority ? 0 : 1), 0);
    if (normalQueued >= cfg.maxQueue) {
      throw new PublicApiError("AIC-RATE-6001", {
        message: "开放 API 数据库通道繁忙，请稍后重试。",
        retryAfter: 1,
      });
    }
  }

  await new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      priority: options.priority,
      resolve,
      reject,
    };
    if (!options.priority) {
      waiter.timer = setTimeout(() => {
        const idx = state.queue.indexOf(waiter);
        if (idx >= 0) {
          state.queue.splice(idx, 1);
          reject(new PublicApiError("AIC-RATE-6001", {
            message: "开放 API 数据库等待超时，请稍后重试。",
            retryAfter: 1,
          }));
        }
      }, cfg.queueTimeoutMs);
      waiter.timer.unref?.();
    }
    if (options.priority) {
      // Insert priority settlement/refund writes ahead of normal queued traffic.
      let insertAt = 0;
      while (insertAt < state.queue.length && state.queue[insertAt]?.priority) {
        insertAt += 1;
      }
      state.queue.splice(insertAt, 0, waiter);
    } else {
      state.queue.push(waiter);
    }
  });

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseSlot();
  };
}

/**
 * Dedicated DB concurrency budget for Open API / MCP (/api/v1/*).
 * Caps simultaneous PostgreSQL connections used by Open API to <= 4 (out of the shared 10-connection pool),
 * keeping >= 6 connections permanently available for main-site billing, auth, and admin emergency kill-switch,
 * while queuing normal bursts smoothly instead of imposing a hidden request-level cap.
 */
export async function withMcpDbBudget<T>(
  fn: () => Promise<T>,
  options: { maxConcurrent?: number; maxQueue?: number; queueTimeoutMs?: number } = {},
): Promise<T> {
  const release = await acquireSlot({ priority: false, ...options });
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Priority DB budget for post-execution settlement/refund writes (completeMcpToolCharge / refundFailedAgentTool).
 * Shares the same concurrency cap to protect the pool, but never rejects on queue full so settlements aren't dropped.
 */
export async function withMcpDbPriorityBudget<T>(
  fn: () => Promise<T>,
  options: { maxConcurrent?: number } = {},
): Promise<T> {
  const release = await acquireSlot({ priority: true, maxConcurrent: options.maxConcurrent });
  try {
    return await fn();
  } finally {
    release();
  }
}

export function getMcpDbGateSnapshot(): { active: number; queued: number } {
  const state = getDbGateState();
  return { active: state.active, queued: state.queue.length };
}

export function resetMcpDbGateState(): void {
  const state = getDbGateState();
  for (const waiter of state.queue) {
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
  }
  state.queue.length = 0;
  state.active = 0;
}
