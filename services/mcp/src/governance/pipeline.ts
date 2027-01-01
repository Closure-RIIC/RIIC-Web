import { randomUUID } from "node:crypto";
import { RiicUpstreamError, type RiicCallContext } from "../adapters/riic-web-types.ts";
import { GovernanceAuthError, maskApiKeyPrefix, validateApiKeyOrThrow } from "./auth.ts";
import { CircuitOpenError, UpstreamCircuitBreaker } from "./circuit-breaker.ts";
import type { StructuredLogger } from "./logger.ts";
import type { GovernanceMetrics } from "./metrics.ts";

export interface CallerIdentity {
  transport: "stdio" | "http";
  apiKey: string | null | undefined;
  clientIp?: string | null;
}

export interface GovernanceExecutionContext extends RiicCallContext {
  transport: "stdio" | "http";
  idempotencyKey: string;
}

export interface GovernanceOutcomeMeta {
  chargedPoints?: number;
  usageId?: string | null;
}

/**
 * Unified governance middleware wrapping every MCP operation:
 * pre-auth check -> circuit breaker -> metrics & structured audit logging.
 */
export class GovernancePipeline {
  readonly logger: StructuredLogger;
  readonly metrics: GovernanceMetrics;
  readonly circuitBreaker: UpstreamCircuitBreaker;

  constructor(options: {
    logger: StructuredLogger;
    metrics: GovernanceMetrics;
    circuitBreaker: UpstreamCircuitBreaker;
  }) {
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.circuitBreaker = options.circuitBreaker;
  }

  async execute<T>(input: {
    caller: CallerIdentity;
    operation: "list_tools" | "call_tool" | "read_resource";
    target: string;
    run: (ctx: GovernanceExecutionContext) => Promise<{ value: T; meta?: GovernanceOutcomeMeta }>;
  }): Promise<T> {
    const requestId = randomUUID();
    const idempotencyKey = `mcp_${requestId.replace(/-/g, "")}`;
    const startedAt = performance.now();
    const keyPrefix = maskApiKeyPrefix(input.caller.apiKey);

    this.metrics.enter();
    try {
      const apiKey = validateApiKeyOrThrow(input.caller.apiKey);
      this.circuitBreaker.assertCanProceed();

      const ctx: GovernanceExecutionContext = {
        apiKey,
        requestId,
        clientIp: input.caller.clientIp ?? null,
        transport: input.caller.transport,
        idempotencyKey,
      };

      const { value, meta } = await input.run(ctx);
      this.circuitBreaker.recordSuccess();

      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      this.metrics.leave(`${input.operation}:${input.target}`, durationMs, false);
      this.logger.info("mcp_request", {
        requestId,
        transport: input.caller.transport,
        operation: input.operation,
        target: input.target,
        keyPrefix,
        durationMs,
        status: "ok",
        ...(meta?.chargedPoints !== undefined ? { chargedPoints: meta.chargedPoints } : {}),
        ...(meta?.usageId ? { usageId: meta.usageId } : {}),
      });
      return value;
    } catch (error) {
      if (error instanceof RiicUpstreamError) {
        if (error.isTransientUpstreamOutage()) {
          this.circuitBreaker.recordUpstreamOutage();
        } else {
          // Reachable upstream returning 4xx / domain error proves network connectivity is healthy.
          this.circuitBreaker.recordSuccess();
        }
      }

      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      this.metrics.leave(`${input.operation}:${input.target}`, durationMs, true);

      const errorCode = error instanceof RiicUpstreamError
        ? error.code
        : error instanceof GovernanceAuthError || error instanceof CircuitOpenError
          ? error.code
          : "RIIC_MCP_INTERNAL_ERROR";
      const httpStatus = error instanceof RiicUpstreamError
        ? error.status
        : error instanceof GovernanceAuthError
          ? error.status
          : undefined;

      this.logger.warn("mcp_request_failed", {
        requestId,
        transport: input.caller.transport,
        operation: input.operation,
        target: input.target,
        keyPrefix,
        durationMs,
        status: "error",
        errorCode,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
}
