export type CircuitState = "closed" | "open" | "half_open";

export class CircuitOpenError extends Error {
  readonly code = "RIIC_MCP_CIRCUIT_OPEN";
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super(`上游 RIIC-Web 暂时不可达，网关保护熔断已开启，请在约 ${retryAfterSeconds} 秒后重试。`);
    this.name = "CircuitOpenError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Lightweight protective circuit breaker for upstream connectivity outages only.
 * Never trips on 4xx auth, validation, billing, or rate-limit errors.
 */
export class UpstreamCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private state: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAtMs = 0;

  constructor(options: {
    failureThreshold?: number;
    cooldownMs?: number;
    now?: () => number;
  } = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.cooldownMs = options.cooldownMs ?? 15_000;
    this.now = options.now ?? (() => Date.now());
  }

  getState(): CircuitState {
    if (this.state === "open" && this.now() - this.openedAtMs >= this.cooldownMs) {
      return "half_open";
    }
    return this.state;
  }

  assertCanProceed(): void {
    const current = this.getState();
    if (current === "open") {
      const remainingMs = Math.max(1_000, this.cooldownMs - (this.now() - this.openedAtMs));
      throw new CircuitOpenError(Math.ceil(remainingMs / 1000));
    }
    if (current === "half_open") {
      this.state = "half_open";
    }
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = "closed";
  }

  recordUpstreamOutage(): void {
    this.consecutiveFailures += 1;
    if (this.state === "half_open" || this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.openedAtMs = this.now();
    }
  }
}
