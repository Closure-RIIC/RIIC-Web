import { loadEnvConfig } from "./load-env.mjs";
async function main() {
  loadEnvConfig(process.cwd());
  const { maintainAgentGateway, recordGatewayMaintenanceFailure } = await import("../apps/arknights/src/server/agent/gateway-maintenance.ts");
  const { getDatabasePool } = await import("@riic/platform-server/db");
  const { recoverScheduleTasks } = await import("../apps/arknights/src/server/agent/schedule-runner.ts");
  const { pruneKnowledgeIndexes } = await import("../apps/arknights/src/server/agent/hybrid-search.ts");
  const { recoverAgentRuns } = await import("../apps/arknights/src/server/billing/agent-accounting.ts");
  const { reconcileAfdianPayments } = await import("../apps/arknights/src/server/billing/reconciliation.ts");
  let stopped = false;
  process.once("SIGTERM", () => { stopped = true; }); process.once("SIGINT", () => { stopped = true; });
  let recovery: Promise<void> | undefined;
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
    recovery ??= recoverScheduleTasks().then(() => {}, () => {
      console.error(JSON.stringify({ event: "agent_schedule_recovery_failed" }));
    }).finally(() => { recovery = undefined; });
    try { const result = await maintainAgentGateway(); if (result.imported || result.recovered) console.log(JSON.stringify({event:"agent_maintenance",...result})); }
    catch { console.error(JSON.stringify({event:"agent_maintenance_failed"})); await recordGatewayMaintenanceFailure().catch(()=>{}); await recoverAgentRuns().catch(()=>{}); }
    if (!stopped) {
      try { const result = await reconcileAfdianPayments(); if (result.checked) console.log(JSON.stringify({ event: "afdian_reconciliation", ...result })); }
      catch { console.error(JSON.stringify({ event: "afdian_reconciliation_failed" })); }
    }
    for (let i=0;i<30&&!stopped;i++) await new Promise(resolve=>setTimeout(resolve,1000));
  }
  await recovery;
  await getDatabasePool().end();
}
void main().catch(()=>{console.error("Agent worker failed to start");process.exitCode=1;});
