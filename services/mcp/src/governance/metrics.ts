export interface OperationMetricSnapshot {
  calls: number;
  errors: number;
  avgDurationMs: number;
  maxDurationMs: number;
}

export interface GovernanceMetricsSnapshot {
  startedAt: string;
  uptimeSeconds: number;
  inFlight: number;
  totalCalls: number;
  totalErrors: number;
  byTarget: Record<string, OperationMetricSnapshot>;
}

type Counter = {
  calls: number;
  errors: number;
  totalDurationMs: number;
  maxDurationMs: number;
};

const DEFAULT_MAX_TARGETS = 64;
const OVERFLOW_TARGET = "_other";

export class GovernanceMetrics {
  private readonly startedAtMs = Date.now();
  private readonly maxTargets: number;
  private inFlight = 0;
  private totalCalls = 0;
  private totalErrors = 0;
  private readonly byTarget = new Map<string, Counter>();

  constructor(options: { maxTargets?: number } = {}) {
    this.maxTargets = Math.max(1, options.maxTargets ?? DEFAULT_MAX_TARGETS);
  }

  enter(): void {
    this.inFlight += 1;
  }

  leave(target: string, durationMs: number, failed: boolean): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.totalCalls += 1;
    if (failed) this.totalErrors += 1;

    const bucketKey = this.byTarget.has(target)
      ? target
      : (this.byTarget.size < this.maxTargets ? target : OVERFLOW_TARGET);

    let counter = this.byTarget.get(bucketKey);
    if (!counter) {
      counter = { calls: 0, errors: 0, totalDurationMs: 0, maxDurationMs: 0 };
      this.byTarget.set(bucketKey, counter);
    }
    counter.calls += 1;
    if (failed) counter.errors += 1;
    counter.totalDurationMs += durationMs;
    if (durationMs > counter.maxDurationMs) counter.maxDurationMs = durationMs;
  }

  uptimeSeconds(): number {
    return Math.floor((Date.now() - this.startedAtMs) / 1000);
  }

  snapshot(): GovernanceMetricsSnapshot {
    const byTarget: Record<string, OperationMetricSnapshot> = {};
    for (const [target, counter] of this.byTarget.entries()) {
      byTarget[target] = {
        calls: counter.calls,
        errors: counter.errors,
        avgDurationMs: counter.calls > 0 ? Math.round(counter.totalDurationMs / counter.calls) : 0,
        maxDurationMs: Math.round(counter.maxDurationMs),
      };
    }
    return {
      startedAt: new Date(this.startedAtMs).toISOString(),
      uptimeSeconds: Math.floor((Date.now() - this.startedAtMs) / 1000),
      inFlight: this.inFlight,
      totalCalls: this.totalCalls,
      totalErrors: this.totalErrors,
      byTarget,
    };
  }
}
