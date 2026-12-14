// Send an ephemeral workflow event in addition to the existing SDK tool card.
// Only the persisted task id can authorize a later decision.
export function suspendedTask(output: unknown): Record<string, unknown> | undefined {
  if (!output || typeof output !== "object") return;
  const task = output as Record<string, unknown>;
  if (task.confirmationRequired !== true || typeof task.taskId !== "string" || typeof task.expiresAt !== "string") return;
  const fields = { taskRunId: task.taskId, expiresAt: task.expiresAt };
  if (task.proposal && typeof task.proposal === "object") {
    const proposal = task.proposal as Record<string, unknown>;
    const editableFields = ["layoutPreset", "rotation", "scene", "boxSource", "manufactureRecipes", "tradeOrders", "fiammettaEnable"];
    const config = Object.fromEntries(editableFields.map(field => [field, proposal[field]]));
    return { ...fields, workflowKind: "schedule_confirm", reason: "confirm_solve_defaults",
      estimatedPoints: proposal.points, summary: [config.layoutPreset, config.boxSource, config.rotation, config.scene].join(" · "),
      proposedConfig: config, editableFields };
  }
  if (typeof task.question === "string" && Array.isArray(task.options)) {
    return { ...fields, workflowKind: "deep_planning_loop", reason: "choose_plan", summary: task.question,
      requiresLocalGoal: task.requiresLocalGoal === true,
      proposedConfig: { options: task.options, basis: task.basis }, editableFields: ["option"] };
  }
}
