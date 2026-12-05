"use client";

import type { ReactNode } from "react";

import { PlanResultSummary } from "@/components/PlanResultSummary";
import { createManualProductionPresentation } from "@/production-summary-adapters";
import type { ManualPlanResult } from "@/manual-plan-result";

type ManualProductionSummaryProps = {
  result: ManualPlanResult | null;
  activeShift: number;
  controlsSlot?: ReactNode;
};

export function ManualProductionSummary({ result, activeShift, controlsSlot }: ManualProductionSummaryProps) {
  const presentation = createManualProductionPresentation(result);
  return <PlanResultSummary
    layout={result?.layout ?? { template: "—", drone_cap: 0, scenario: {}, rooms: [] }}
    schedule={result?.schedule}
    activeShift={activeShift}
    comparison={null}
    durationMs={result?.elapsedMs ?? 0}
    productionPresentation={presentation}
    mode="manual"
    animateEntrance={false}
    controlsSlot={controlsSlot}
  />;
}
