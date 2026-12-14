import { workspaceMasterKeys } from "@riic/platform-server/business-config";
import { decryptPlanTaskPayload, encryptPlanTaskPayload, type PlanTaskEnvelope } from "@riic/platform-server/workspace-crypto";

export type SchedulePayload = { encryptedSchedule: 1; envelope: PlanTaskEnvelope };

// Task encryption is independent of the user's optional cloud-history consent.
// Use the existing versioned workspace keyring and owner-bound envelope.
export function sealSchedulePayload(userId: string, id: string, value: unknown): SchedulePayload {
  const { activeVersion, keys } = workspaceMasterKeys();
  return { encryptedSchedule: 1, envelope: encryptPlanTaskPayload({
    userId, taskId: `agent-schedule:${id}`, plaintext: JSON.stringify(value), activeVersion,
    masterKey: keys.get(activeVersion)!,
  }) };
}

export function openSchedulePayload<T>(userId: string, id: string, value: unknown): T {
  if (value && typeof value === "object" && "encryptedSchedule" in value) {
    const payload = value as SchedulePayload;
    if (payload.encryptedSchedule !== 1) throw new Error("Unsupported schedule payload");
    return JSON.parse(decryptPlanTaskPayload({ userId, taskId: `agent-schedule:${id}`,
      envelope: payload.envelope, keys: workspaceMasterKeys().keys })) as T;
  }
  // Previously created tasks and artifacts remain readable during migration.
  return value as T;
}
