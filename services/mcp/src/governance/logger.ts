import type { LogLevel } from "../config/env.ts";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const FULL_API_KEY_REGEX = /riic_api_[0-9a-f]{64}/gi;

function scrubText(value: string): string {
  return value.replace(FULL_API_KEY_REGEX, (match) => `${match.slice(0, 17)}...[REDACTED]`);
}

function scrubValue(value: unknown): unknown {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const lowerKey = k.toLowerCase();
      if (
        typeof v !== "boolean"
        && (lowerKey.includes("secret") || lowerKey === "apikey" || lowerKey === "authorization")
      ) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubValue(v);
      }
    }
    return out;
  }
  return value;
}

export interface LogSink {
  write(line: string): void;
}

/**
 * Structured JSON logger with automatic secret scrubbing.
 * In stdio transport, always writes to stderr to keep stdout clean for JSON-RPC frames.
 */
export class StructuredLogger {
  private readonly minWeight: number;
  private readonly sink: LogSink;
  private readonly baseFields: Record<string, unknown>;

  constructor(options: {
    level: LogLevel;
    sink?: LogSink;
    baseFields?: Record<string, unknown>;
  }) {
    this.minWeight = LEVEL_WEIGHT[options.level];
    this.sink = options.sink ?? { write: (line) => { process.stderr.write(`${line}\n`); } };
    this.baseFields = options.baseFields ?? {};
  }

  log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
    if (LEVEL_WEIGHT[level] < this.minWeight) return;
    const record = scrubValue({
      ts: new Date().toISOString(),
      level,
      event,
      ...this.baseFields,
      ...fields,
    });
    this.sink.write(JSON.stringify(record));
  }

  debug(event: string, fields?: Record<string, unknown>): void { this.log("debug", event, fields); }
  info(event: string, fields?: Record<string, unknown>): void { this.log("info", event, fields); }
  warn(event: string, fields?: Record<string, unknown>): void { this.log("warn", event, fields); }
  error(event: string, fields?: Record<string, unknown>): void { this.log("error", event, fields); }
}
