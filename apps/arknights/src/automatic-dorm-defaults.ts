import type { PublicPlanData } from "@riic/arknights-domain/types";

export function withDefaultDormAutofill(result: PublicPlanData): PublicPlanData {
  const next = structuredClone(result);
  for (const shift of next.schedule.shifts) {
    for (const room of shift.rooms) {
      if (room.facility !== "dormitory") continue;
      room.autofill = true;
      // MAA candidates and automatic filling are mutually exclusive.
      delete room.candidates;
    }
  }
  return next;
}
