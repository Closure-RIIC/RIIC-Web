export type SklandForceRebindBlockedReason = "cooldown" | "source_account_restricted" | "binding_changed";

export type SklandBindingConflictDetails =
  | {
      kind: "skland_binding_conflict";
      canForceRebind: true;
      rebindToken: string;
      expiresAt: number;
    }
  | {
      kind: "skland_binding_conflict";
      canForceRebind: false;
      blockedReason?: SklandForceRebindBlockedReason;
      retryAfterSeconds?: number;
    };

export function parseSklandBindingConflictDetails(value: unknown): SklandBindingConflictDetails | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.kind !== "skland_binding_conflict" || typeof raw.canForceRebind !== "boolean") return undefined;
  if (raw.canForceRebind) {
    if (
      typeof raw.rebindToken !== "string"
      || raw.rebindToken.length === 0
      || raw.rebindToken.length > 1024
      || typeof raw.expiresAt !== "number"
      || !Number.isFinite(raw.expiresAt)
      || raw.expiresAt <= 0
    ) {
      return undefined;
    }
    return {
      kind: "skland_binding_conflict",
      canForceRebind: true,
      rebindToken: raw.rebindToken,
      expiresAt: raw.expiresAt,
    };
  }
  const details: Extract<SklandBindingConflictDetails, { canForceRebind: false }> = {
    kind: "skland_binding_conflict",
    canForceRebind: false,
  };
  if (
    raw.blockedReason === "cooldown"
    || raw.blockedReason === "source_account_restricted"
    || raw.blockedReason === "binding_changed"
  ) {
    details.blockedReason = raw.blockedReason;
  }
  if (typeof raw.retryAfterSeconds === "number" && Number.isFinite(raw.retryAfterSeconds) && raw.retryAfterSeconds > 0) {
    details.retryAfterSeconds = Math.ceil(raw.retryAfterSeconds);
  }
  return details;
}

export interface ApiProblem {
  code?: string;
  message: string;
  retryable: boolean;
  details?: SklandBindingConflictDetails;
}

export function apiProblem(value: unknown): ApiProblem {
  const error = value && typeof value === "object" && "error" in value ? value.error : null;
  if (!error || typeof error !== "object") return { message: "Service is unavailable", retryable: false };
  const details = "details" in error ? parseSklandBindingConflictDetails(error.details) : undefined;
  return {
    message: "message" in error && typeof error.message === "string" ? error.message : "Service is unavailable",
    retryable: "retryable" in error && error.retryable === true,
    ...("code" in error && typeof error.code === "string" ? { code: error.code } : {}),
    ...(details ? { details } : {}),
  };
}

export type GameId = "arknights" | "endfield";
export interface DataIdentity { userId: string; game: GameId; accountId: string; serverId: string; roleId: string; version: number }
export function dataIdentityKey(identity: DataIdentity): string {
  return JSON.stringify([identity.userId, identity.game, identity.accountId, identity.serverId, identity.roleId, identity.version]);
}
