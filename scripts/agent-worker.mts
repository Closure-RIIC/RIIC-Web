import { loadEnvConfig } from "./load-env.mjs";

async function main() {
  loadEnvConfig(process.cwd());
  const { maintainAgentGateway, recordGatewayMaintenanceFailure } = await import("../apps/arknights/src/server/agent/gateway-maintenance.ts");
  const { getDatabasePool } = await import("@riic/platform-server/db");
  const { recoverAgentRuns } = await import("../apps/arknights/src/server/billing/agent-accounting.ts");
  const { advanceMonthlyPasses } = await import("../apps/arknights/src/server/billing/monthly.ts");
  const { reconcileAfdianPayments, reconcileAlipayPayments, expirePendingAfdianOrders } = await import("../apps/arknights/src/server/billing/reconciliation.ts");
  let stopped = false;
  process.once("SIGTERM", () => { stopped = true; });
  process.once("SIGINT", () => { stopped = true; });

  async function run(event: string, task: () => Promise<unknown>) {
    try {
      const result = await task();
      if (typeof result === "number" ? result : result && Object.values(result).some(Boolean)) {
        console.log(JSON.stringify({ event, result }));
      }
      return true;
    } catch (error) {
      // Never dump SDK responses, request URLs or database error details.
      console.error(JSON.stringify({ event: event + "_failed", type: error instanceof Error ? error.name : "unknown" }));
      return false;
    }
  }
  // Each task has its own clock. A slow gateway import or channel outage cannot
  // delay the next payment sweep. A given task never overlaps itself.
  async function repeat(task: () => Promise<unknown>) {
    while (!stopped) {
      const cycle = Date.now();
      await task();
      while (!stopped && Date.now() < cycle + 30_000) await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
  await Promise.all([
    repeat(async () => {
      if (!await run("agent_maintenance", maintainAgentGateway)) {
        await run("agent_maintenance_record", recordGatewayMaintenanceFailure);
        await run("agent_run_recovery", recoverAgentRuns);
      }
    }),
    repeat(() => run("afdian_reconciliation", reconcileAfdianPayments)),
    repeat(() => run("alipay_reconciliation", reconcileAlipayPayments)),
    repeat(() => run("afdian_expired", expirePendingAfdianOrders)),
    repeat(() => run("monthly_passes", advanceMonthlyPasses)),
  ]);
  await getDatabasePool().end();
}
void main().catch(() => { console.error("Agent worker failed to start"); process.exitCode = 1; });
