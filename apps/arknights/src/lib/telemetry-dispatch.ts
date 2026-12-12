import type { TelemetryInput } from "@riic/arknights-domain/telemetry-contract";

type TelemetryModule = typeof import("./telemetry");

let loaded: TelemetryModule | null = null;
let loading: Promise<TelemetryModule> | null = null;
const pending: Array<{ input: TelemetryInput; flush: boolean }> = [];

/** Keep telemetry implementation out of the initial application bundle. */
export function trackTelemetry(input: TelemetryInput, flush = false): void {
  if (loaded) {
    loaded.track(input);
    if (flush) loaded.flushTelemetry();
    return;
  }
  pending.push({ input, flush });
  if (!loading) {
    loading = import("./telemetry")
      .then((mod) => {
        loaded = mod;
        let shouldFlush = false;
        while (pending.length) {
          const next = pending.shift()!;
          mod.track(next.input);
          if (next.flush) shouldFlush = true;
        }
        if (shouldFlush) mod.flushTelemetry();
        return mod;
      })
      .catch((error) => {
        loading = null;
        pending.length = 0;
        throw error;
      });
    void loading.catch(() => undefined);
  }
}
