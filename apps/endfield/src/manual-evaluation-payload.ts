import type { Assignment, Workspace } from "@riic/endfield-solver/model.mjs";
import type { SolverRequest } from "./solver-activity";

/**
 * Build the worker request for manual schedule evaluation.
 * Draft slots may contain empty string placeholders ("") for unassigned positions;
 * strip them before sending to evaluateManual without mutating the caller's draft.
 */
export function buildManualEvaluationPayload(workspace: Workspace, assignments: readonly Assignment[]): SolverRequest {
  return {
    input: workspace,
    assignments: assignments.map(room => ({
      ...room,
      a: room.a.filter(Boolean),
      b: room.b.filter(Boolean),
    })),
  };
}
