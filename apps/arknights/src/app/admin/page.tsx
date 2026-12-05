import { adminPageClass, AdminPageHeader } from "./admin-page";

import { AdminSolverMetrics } from "./users/solver-metrics-client";
import { SolverVersion } from "./solver-version";
import { DiagnosticsPanel } from "./diagnostics-panel";


export default function AdminPage({ plannerReady, solverHealth }: { plannerReady: boolean; solverHealth: import("@riic/arknights-domain/types").SolverHttpHealth | null }) {

  return (
    <main id="admin-content" className={adminPageClass}>
      <AdminPageHeader title="overview" description="overviewHint" />
      <AdminSolverMetrics />

      <SolverVersion
        plannerReady={plannerReady}
        solverHealth={solverHealth}
      />
      <DiagnosticsPanel />
    </main>
  );
}
