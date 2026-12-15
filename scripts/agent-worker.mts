import { loadEnvConfig } from "./load-env.mjs";
async function main() {
  loadEnvConfig(process.cwd());
  const { maintainAgentGateway, recordGatewayMaintenanceFailure } = await import("../apps/arknights/src/server/agent/gateway-maintenance.ts");
  const { agentGatewayEnabled } = await import("../apps/arknights/src/server/agent/gateway-config.ts");
  const { getDatabasePool } = await import("@riic/platform-server/db");
  const { SolverHttpError } = await import("@riic/platform-server/solver-http-client");
  const { recoverScheduleTasks } = await import("../apps/arknights/src/server/agent/schedule-runner.ts");
  const { pruneKnowledgeIndexes } = await import("../apps/arknights/src/server/agent/hybrid-search.ts");
  const { recoverAgentRuns } = await import("../apps/arknights/src/server/billing/agent-accounting.ts");
  const { reconcileAfdianPayments } = await import("../apps/arknights/src/server/billing/reconciliation.ts");
  let stopped = false;
  process.once("SIGTERM", () => { stopped = true; }); process.once("SIGINT", () => { stopped = true; });
  let recovery: Promise<void> | undefined;
  let cancellation: Promise<void> | undefined;
  let gateway: Promise<void> | undefined;
  let nextPrune = 0;
  while (!stopped) {
    if (Date.now() >= nextPrune) {
      nextPrune = Date.now() + 3_600_000;
      await pruneKnowledgeIndexes(getDatabasePool()).catch(() =>
        console.error(JSON.stringify({ event: "agent_knowledge_prune_failed" })));
      await getDatabasePool().query("DELETE FROM app.agent_planning_session WHERE expires_at <= now()")
        .catch(() => console.error(JSON.stringify({ event: "agent_planning_prune_failed" })));
    }
    // Do not block model usage or payment reconciliation while the solver runs.
    cancellation ??= recoverScheduleTasks("cancel").catch(error => {
      // Never print request payloads or upstream error text when consent was withdrawn.
      console.error(JSON.stringify({ event: "agent_schedule_cancellation_failed",
        ...(error instanceof SolverHttpError && { status: error.status,
          ...(error.code === "JOB_LOOKUP_UNAVAILABLE" && { code: error.code }) }) }));
    }).finally(() => { cancellation = undefined; });
    recovery ??= recoverScheduleTasks("solve").catch(() => {
      console.error(JSON.stringify({ event: "agent_schedule_recovery_failed" }));
    }).finally(() => { recovery = undefined; });
    // A direct-only installation has no gateway. A slow usage endpoint must
    // not delay local settlement, cancellation, or the next scheduling poll.
    if (agentGatewayEnabled()) {
      gateway ??= maintainAgentGateway().then(({ imported }) => {
        if (imported) console.log(JSON.stringify({ event: "agent_maintenance", imported }));
      }).catch(async () => {
        console.error(JSON.stringify({ event: "agent_maintenance_failed" }));
        await recordGatewayMaintenanceFailure().catch(() => {});
      }).finally(() => { gateway = undefined; });
    }
    try {
      const recovered = await recoverAgentRuns();
      if (recovered) console.log(JSON.stringify({ event: "agent_maintenance", recovered }));
    } catch { console.error(JSON.stringify({ event: "agent_settlement_recovery_failed" })); }
    if (!stopped) {
      try { const result = await reconcileAfdianPayments(); if (result.checked) console.log(JSON.stringify({ event: "afdian_reconciliation", ...result })); }
      catch { console.error(JSON.stringify({ event: "afdian_reconciliation_failed" })); }
    }
    for (let i=0;i<30&&!stopped;i++) await new Promise(resolve=>setTimeout(resolve,1000));
  }
  await Promise.all([recovery, cancellation, gateway]);
  await getDatabasePool().end();
}
void main().catch(()=>{console.error("Agent worker failed to start");process.exitCode=1;});
